import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { SERVICE_AUDIT_CODES } from "../daemon/service-audit.js";
import { withEnvAsync } from "../test-utils/env.js";
import { expectPartialCall } from "../test-utils/expect-partial-call.js";
import {
  makeDoctorIo,
  makeDoctorPrompts,
  pinSnapshotMock,
} from "./doctor-gateway-runtime.test-utils.js";
import { maybeRepairGatewayServiceConfig } from "./doctor-gateway-services.js";
import { fsMocks, mocks } from "./doctor-gateway-services.native.test-support.js";

await vi.hoisted(() => import("./doctor-gateway-services.native.test-support.js"));
const tempDirs = useAutoCleanupTempDirTracker(afterEach);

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
  {
    id: "preview profile declined",
    approved: false,
    container: false,
    env: { OPENCLAW_PROFILE: "preview-proof", OPENCLAW_CONTAINER_HINT: undefined },
    command: "`openclaw --profile preview-proof gateway install --force`",
  },
  {
    id: "preview profile approved",
    approved: true,
    container: false,
    env: { OPENCLAW_PROFILE: "preview-proof", OPENCLAW_CONTAINER_HINT: undefined },
    command: "`openclaw --profile preview-proof gateway install --force`",
  },
  {
    id: "dev profile",
    approved: true,
    container: false,
    env: { OPENCLAW_PROFILE: "dev", OPENCLAW_CONTAINER_HINT: undefined },
    command: "`openclaw --profile dev gateway install --force`",
  },
  {
    id: "container hint declined",
    approved: false,
    container: true,
    env: { OPENCLAW_PROFILE: undefined, OPENCLAW_CONTAINER_HINT: "oc-box" },
    command: "`openclaw --container oc-box gateway install --force`",
  },
])(
  "previews unresolved runtime and source findings before consent ($id)",
  async ({ approved, container, env, command }) => {
    const root = tempDirs.make("openclaw-doctor-preview-");
    for (const directory of [".git", "src", "extensions", "dist"]) {
      await fs.mkdir(path.join(root, directory));
    }
    await fs.writeFile(path.join(root, "package.json"), JSON.stringify({ name: "openclaw" }));
    const entrypoint = path.join(root, "dist", "index.js");
    await fs.writeFile(entrypoint, "export {};\n");
    const node = "/home/test/.nvm/versions/node/v24.16.0/bin/node";
    const serviceCommand = {
      programArguments: [node, entrypoint, "gateway", "--port", "18789"],
      environment: { PATH: "/old/bin" },
    };
    const plan = { ...serviceCommand, environment: { PATH: "/usr/bin:/bin" } };
    mocks.readCommand.mockResolvedValue(serviceCommand);
    mocks.buildGatewayInstallPlan.mockResolvedValue(plan);
    mocks.auditGatewayServiceConfig.mockResolvedValue({
      ok: false,
      issues: [
        {
          code: approved ? "gateway-runtime-node" : "gateway-runtime-node-version-manager",
          message: approved ? "unsupported Node capability" : "version-managed Node",
          level: "recommended",
        },
        ...(container
          ? [
              {
                code: SERVICE_AUDIT_CODES.gatewayEntrypointMismatch,
                message: "entrypoint mismatch",
                level: "recommended" as const,
              },
            ]
          : []),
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
      expect(preview).toContain(command);
      if (container) {
        expect(
          mocks.note.mock.calls.some(
            ([text, title]) => title === "Gateway service config" && text.includes(command),
          ),
        ).toBe(false);
      } else {
        expect(mocks.note).toHaveBeenCalledWith(
          expect.stringContaining(command),
          "Gateway service config",
        );
      }
      expect(message).not.toContain("recommended defaults");
      return approved;
    });
    const onFinding = vi.fn();
    await withEnvAsync({ OPENCLAW_GATEWAY_TOKEN: undefined, ...env }, async () => {
      await maybeRepairGatewayServiceConfig({ gateway: {} }, "local", makeDoctorIo(), prompter, {
        writeConfig: mocks.writeConfig,
        onFinding,
      });
    });
    expect(prompter.confirmRuntimeRepair).toHaveBeenCalledOnce();
    expect(mocks.install).toHaveBeenCalledTimes(Number(approved));
    if (container) {
      expect(mocks.note).toHaveBeenCalledWith(
        expect.stringContaining(command),
        "Gateway service config",
      );
    }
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
        expect.objectContaining({ programArguments: serviceCommand.programArguments }),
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
