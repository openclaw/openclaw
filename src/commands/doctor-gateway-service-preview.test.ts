import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import * as cliProfile from "../cli/profile.js";
import { withEnvAsync } from "../test-utils/env.js";
import { expectPartialCall } from "../test-utils/expect-partial-call.js";
import {
  makeDoctorIo,
  makeDoctorPrompts,
  pinSnapshotMock,
} from "./doctor-gateway-runtime.test-utils.js";
import { maybeRepairGatewayServiceConfig } from "./doctor-gateway-services.js";
import { fsMocks, mocks } from "./doctor-gateway-services.native.test-support.js";
import {
  noteDeclinedGatewayServiceRepair,
  reportGatewayServiceFailure,
} from "./doctor-service-audit.js";

await vi.hoisted(() => import("./doctor-gateway-services.native.test-support.js"));
const tempDirs = useAutoCleanupTempDirTracker(afterEach);

afterEach(() => {
  vi.restoreAllMocks();
});

beforeEach(() => {
  vi.clearAllMocks();
  pinSnapshotMock.mockReturnValue({ revision: "empty", stored: false });
  fsMocks.realpath.mockImplementation(async (value: string) => value);
  mocks.readRuntime.mockResolvedValue({ status: "unknown" });
  mocks.resolveNodeRuntimeInfo.mockResolvedValue({ status: "supported" });
  mocks.resolveGatewayAuthTokenForService.mockResolvedValue({});
  mocks.needsNodeRuntimeMigration.mockReturnValue(true);
  mocks.resolveSystemNodeInfo.mockResolvedValue(null);
});

it.each([
  ["work", undefined, "openclaw --profile work"],
  ["default", "ignored", "openclaw --profile default"],
  ["dev", undefined, "openclaw --profile dev"],
  [undefined, "sample", "openclaw --container sample"],
] as const)(
  "keeps service recovery on %s with container hint %s",
  async (selected, container, cli) => {
    vi.spyOn(cliProfile, "getSelectedCliProfile").mockReturnValue(selected);
    await withEnvAsync(
      { OPENCLAW_PROFILE: "work", OPENCLAW_CONTAINER_HINT: container },
      async () => {
        const onFinding = vi.fn();
        reportGatewayServiceFailure("Service repair blocked", makeDoctorIo(), onFinding);
        for (const command of ["gateway status --deep", "doctor --fix"]) {
          expectPartialCall(onFinding, { fixHint: expect.stringContaining(`${cli} ${command}`) });
        }
        noteDeclinedGatewayServiceRepair(true, null);
        for (const command of ["doctor --fix", "gateway install --force"]) {
          expect(mocks.note).toHaveBeenCalledWith(
            expect.stringContaining(`${cli} ${command}`),
            "Gateway service config",
          );
        }
        expect(mocks.install).not.toHaveBeenCalled();
      },
    );
  },
);

it("keeps a one-command profile on service advice after the environment is restored", async () => {
  vi.spyOn(cliProfile, "getSelectedCliProfile").mockReturnValue(undefined);
  const onFinding = vi.fn();
  await withEnvAsync({ OPENCLAW_PROFILE: "work", OPENCLAW_CONTAINER_HINT: undefined }, async () => {
    reportGatewayServiceFailure("Service repair blocked", makeDoctorIo(), onFinding);
    noteDeclinedGatewayServiceRepair(true, null);
  });
  const replay = (command: string) =>
    process.platform === "win32"
      ? `cmd.exe /d /c "set OPENCLAW_PROFILE=work&&openclaw ${command}"`
      : `env OPENCLAW_PROFILE=work openclaw ${command}`;
  for (const command of ["gateway status --deep", "doctor --fix"]) {
    expectPartialCall(onFinding, { fixHint: expect.stringContaining(replay(command)) });
  }
  for (const command of ["doctor --fix", "gateway install --force"]) {
    expect(mocks.note).toHaveBeenCalledWith(
      expect.stringContaining(replay(command)),
      "Gateway service config",
    );
  }
  expect(mocks.install).not.toHaveBeenCalled();
});

it.each([undefined, "invalid profile"])(
  "omits an unset or invalid profile (%s)",
  async (profile) => {
    vi.spyOn(cliProfile, "getSelectedCliProfile").mockReturnValue(undefined);
    await withEnvAsync(
      { OPENCLAW_PROFILE: profile, OPENCLAW_CONTAINER_HINT: undefined },
      async () => {
        noteDeclinedGatewayServiceRepair(false, null);
        expect(mocks.note).toHaveBeenCalledWith(
          expect.stringContaining("`openclaw gateway install --force`"),
          "Gateway service config",
        );
      },
    );
  },
);

it.each([false, true])(
  "previews unresolved runtime and source findings before consent (approved=%s)",
  async (approved) => {
    vi.spyOn(cliProfile, "getSelectedCliProfile").mockReturnValue("preview-proof");
    const root = tempDirs.make("openclaw-doctor-preview-");
    for (const directory of [".git", "src", "extensions", "dist"]) {
      await fs.mkdir(path.join(root, directory));
    }
    await fs.writeFile(path.join(root, "package.json"), JSON.stringify({ name: "openclaw" }));
    const entrypoint = path.join(root, "dist", "index.js");
    await fs.writeFile(entrypoint, "export {};\n");
    const node = "/home/test/.nvm/versions/node/v24.16.0/bin/node";
    const command = {
      programArguments: [node, entrypoint, "gateway", "--port", "18789"],
      environment: { PATH: "/old/bin" },
    };
    const plan = { ...command, environment: { PATH: "/usr/bin:/bin" } };
    mocks.readCommand.mockResolvedValue(command);
    mocks.buildGatewayInstallPlan.mockResolvedValue(plan);
    mocks.auditGatewayServiceConfig.mockResolvedValue({
      ok: false,
      issues: [
        {
          code: approved ? "gateway-runtime-node" : "gateway-runtime-node-version-manager",
          message: approved ? "unsupported Node capability" : "version-managed Node",
          level: "recommended",
        },
      ],
      definitionDrift: [
        {
          kind: "outdated",
          key: "ExitTimeOut",
          current: 20,
          expected: 330,
          message: "old shutdown budget",
        },
      ],
    });
    const prompter = makeDoctorPrompts();
    prompter.confirmRuntimeRepair.mockImplementation(async ({ message }) => {
      const preview = mocks.note.mock.calls.find(
        ([, title]) => title === "Gateway service repair preview",
      )?.[0];
      expect(preview).toContain(`Runtime: ${node} -> ${node}`);
      expect(preview).toContain(`Entrypoint: ${entrypoint} -> ${entrypoint}`);
      expect(preview).toContain("PATH: /old/bin -> /usr/bin:/bin");
      expect(preview).toContain("Shutdown budget (ExitTimeOut): 20 -> 330");
      expect(preview).toContain("No supported system Node is available");
      expect(preview).toContain("retains a source-checkout entrypoint");
      expect(preview).toContain("`openclaw --profile preview-proof gateway install --force`");
      expect(mocks.note).toHaveBeenCalledWith(
        expect.stringContaining("`openclaw --profile preview-proof gateway install --force`"),
        "Gateway service config",
      );
      expect(message).not.toContain("recommended defaults");
      return approved;
    });
    const onFinding = vi.fn();
    await withEnvAsync(
      {
        OPENCLAW_GATEWAY_TOKEN: undefined,
        OPENCLAW_PROFILE: "preview-proof",
        OPENCLAW_CONTAINER_HINT: undefined,
      },
      async () => {
        await maybeRepairGatewayServiceConfig({ gateway: {} }, "local", makeDoctorIo(), prompter, {
          writeConfig: mocks.writeConfig,
          onFinding,
        });
      },
    );
    expect(prompter.confirmRuntimeRepair).toHaveBeenCalledOnce();
    expect(mocks.install).toHaveBeenCalledTimes(Number(approved));
    if (approved) {
      expectPartialCall(onFinding, {
        severity: "error",
        category: "fix-now",
        message: expect.stringContaining("No supported system Node"),
        fixHint: expect.stringContaining("Install system Node"),
      });
      expectPartialCall(onFinding, {
        category: "recommended",
        message: "This repair retains a source-checkout entrypoint.",
        fixHint: expect.stringContaining("gateway install --force"),
      });
      expect(mocks.install).toHaveBeenCalledWith(
        expect.objectContaining({ programArguments: command.programArguments }),
      );
    } else {
      expect(onFinding).not.toHaveBeenCalled();
      expect(
        mocks.note.mock.calls.some(
          ([, title]) => title === "Gateway service findings still unresolved",
        ),
      ).toBe(false);
    }
  },
);

it("previews a supported system runtime instead of claiming the runtime warning will remain", async () => {
  vi.spyOn(cliProfile, "getSelectedCliProfile").mockReturnValue("preview-proof");
  const command = {
    programArguments: ["/home/test/.nvm/bin/node", "/synthetic/openclaw/dist/index.js", "gateway"],
    environment: {},
  };
  mocks.readCommand.mockResolvedValue(command);
  mocks.buildGatewayInstallPlan.mockImplementation(async ({ runtimePath }) => ({
    ...command,
    programArguments: [
      runtimePath ?? command.programArguments[0],
      ...command.programArguments.slice(1),
    ],
  }));
  mocks.auditGatewayServiceConfig.mockResolvedValue({
    ok: false,
    issues: [{ code: "runtime", message: "runtime migration", level: "recommended" }],
  });
  mocks.resolveSystemNodeInfo.mockResolvedValue({
    path: "/usr/bin/node",
    status: "supported",
    version: "24.16.0",
  });
  const prompter = makeDoctorPrompts();
  prompter.confirmRuntimeRepair.mockResolvedValue(false);
  await withEnvAsync(
    { OPENCLAW_PROFILE: "preview-proof", OPENCLAW_CONTAINER_HINT: undefined },
    async () => {
      await maybeRepairGatewayServiceConfig({ gateway: {} }, "local", makeDoctorIo(), prompter, {
        writeConfig: mocks.writeConfig,
      });
    },
  );
  expect(mocks.note).toHaveBeenCalledWith(
    expect.stringContaining("`openclaw --profile preview-proof gateway install --force`"),
    "Gateway service config",
  );
  const preview = mocks.note.mock.calls.find(
    ([, title]) => title === "Gateway service repair preview",
  )?.[0];
  expect(preview).toContain("Runtime: /home/test/.nvm/bin/node -> /usr/bin/node");
  expect(preview).toContain("PATH: not set -> not set");
  expect(preview).not.toContain("No supported system Node");
  expect(mocks.install).not.toHaveBeenCalled();
});
