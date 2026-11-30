import fs from "node:fs/promises";
import path from "node:path";
import { PassThrough } from "node:stream";
import { expectDefined } from "@openclaw/normalization-core";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import * as exec from "../process/exec.js";
import { createCommandResult } from "../test-utils/npm-spec-install-test-helpers.js";
import { mockProcessPlatform } from "../test-utils/vitest-spies.js";
import {
  LAUNCH_AGENT_ENV_FILE_HEADER,
  buildLaunchAgentEnvironmentWrapper,
} from "./launchd-env-wrapper.js";
import { installLaunchAgent } from "./launchd-install.js";
import {
  captureTestLaunchAgentDefinition,
  createTestLaunchAgentPlist,
} from "./launchd-install.test-support.js";
import { decodeLaunchAgentPlistFixture } from "./launchd-plist.test-support.js";
import {
  resolveLaunchAgentEnvironmentReadOptions,
  resolveLaunchAgentEnvWrapperPath,
  resolveLaunchAgentPlistPath,
} from "./launchd-service-files.js";
import * as serviceStage from "./service-stage.js";
import {
  assertGatewayServiceUpdateCurrent,
  withGatewayServiceUpdateAuthority,
} from "./service-update-authority.js";

const native = vi.hoisted(() => ({
  command: vi.fn<typeof import("../process/exec.js").runCommandWithTimeout>(),
  ownership: vi.fn<typeof import("./launchd-system.js").assertNoSystemLaunchDaemonOwnership>(),
}));
vi.mock("../process/exec.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../process/exec.js")>()),
  runCommandWithTimeout: native.command,
}));
// mock-isolation: Exercise ownership revocation without reading host LaunchDaemons.
vi.mock("./launchd-system.js", () => ({ assertNoSystemLaunchDaemonOwnership: native.ownership }));
vi.mock("./launchd-current-service.js", () => ({
  isCurrentProcessInsideLaunchdService: async () => false,
}));

const temporary = useAutoCleanupTempDirTracker(afterEach);
const checkCurrent = async () => {
  assertGatewayServiceUpdateCurrent();
};
const rejectTask = async () => {
  throw new Error("Unexpected task publication");
};
const definitionTransaction = {
  assertCurrent: assertGatewayServiceUpdateCurrent,
  beforeWrite: checkCurrent,
  filePrepared: checkCurrent,
  fileWritten: checkCurrent,
  taskPrepared: rejectTask,
  taskWritten: rejectTask,
};

beforeEach(() => {
  native.command.mockReset();
  native.ownership.mockReset().mockResolvedValue(undefined);
});
afterEach(() => vi.restoreAllMocks());

it.each([
  ["foreign during Doctor", "is booted out"],
  ["captured job reloaded", "is booted out"],
  ["changed digest", "definition does not match"],
  ["inline plist digest only", "definition does not match"],
  ["inline environment edited", "definition does not match"],
  ["inline environment edited during staged read", "changed after capture"],
  ["inline wrapper created", "definition does not match"],
  ["inline environment unchanged", ""],
  ["inline wrapper unchanged", ""],
  ["inline wrapper created during publication check", "changed after capture"],
  ["wrapped unchanged", ""],
  ["wrapped environment edited", "definition does not match"],
  ["wrapped wrapper edited", "definition does not match"],
  ["wrapped plist digest only", "definition does not match"],
  ["ambiguous absence", "is booted out"],
  ["foreign before publication", "refusing replacement"],
  ["foreign after publication", "refusing replacement"],
  ["bootstrap collision", "launchctl bootstrap failed"],
  ["already loaded", "launchctl bootstrap failed"],
  ["bootstrap failure while absent", "launchctl bootstrap failed"],
  ["still absent", ""],
])("installs only into the captured, empty GUI slot: %s", async (scenario, error) => {
  mockProcessPlatform("darwin");
  const home = temporary.make("launchd-stopped-install-");
  const label = "ai.openclaw.stopped-install";
  const env = {
    HOME: home,
    OPENCLAW_STATE_DIR: path.join(home, "state"),
    OPENCLAW_LAUNCHD_LABEL: label,
  };
  const plist = resolveLaunchAgentPlistPath(env);
  const oldArgs = ["/app/runtime/service/bun", "/old/openclaw.mjs", "gateway"];
  const wrapped = scenario.startsWith("wrapped ");
  const { expectedEnvironmentFilePath: exports, expectedEnvironmentWrapperPath: wrapper } =
    resolveLaunchAgentEnvironmentReadOptions(env, label);
  const exported = (value: string) => `${LAUNCH_AGENT_ENV_FILE_HEADER}\nexport SAMPLE='${value}'\n`;
  const originalWrapper = buildLaunchAgentEnvironmentWrapper();
  if (wrapped) {
    oldArgs.unshift("/bin/sh", wrapper, exports);
  }
  await fs.mkdir(path.dirname(exports), { recursive: true, mode: 0o700 });
  const hadEnvironment = wrapped || scenario.startsWith("inline environment");
  const hadWrapper = wrapped || scenario === "inline wrapper unchanged";
  if (hadEnvironment) {
    await fs.writeFile(exports, exported("A"), { mode: 0o600 });
  }
  if (hadWrapper) {
    await fs.writeFile(wrapper, originalWrapper, { mode: 0o700 });
  }
  const oldPlist = createTestLaunchAgentPlist({ label, programArguments: oldArgs });
  await fs.mkdir(path.dirname(plist), { recursive: true });
  await fs.writeFile(plist, oldPlist);
  const { plistDigest, replacementDigest } = await captureTestLaunchAgentDefinition(
    plist,
    hadEnvironment ? exports : undefined,
    hadWrapper ? wrapper : undefined,
  );
  const digest = scenario.endsWith("plist digest only") ? plistDigest : replacementDigest;
  const plannedEnvironment =
    wrapped || scenario.startsWith("inline ") ? { SAMPLE: "A" } : undefined;
  const editedWrapper = `${originalWrapper}# operator edit\n`;
  if (scenario.endsWith("environment edited")) {
    await fs.writeFile(exports, exported("B"));
  }
  if (scenario === "inline environment edited during staged read") {
    const readState = serviceStage.readServiceFileState;
    vi.spyOn(serviceStage, "readServiceFileState").mockImplementation(async (file) => {
      const state = await readState(file);
      if (path.basename(file).includes(`${path.basename(exports)}.openclaw`)) {
        await fs.writeFile(exports, exported("B"));
      }
      return state;
    });
  }
  if (scenario === "wrapped wrapper edited" || scenario === "inline wrapper created") {
    await fs.writeFile(wrapper, editedWrapper);
  }
  vi.spyOn(exec, "runExec").mockImplementation(async (file, args, options) => {
    if (file !== "/usr/bin/plutil" || typeof options !== "object" || !options.input) {
      throw new Error(`Unexpected fixture subprocess: ${file}`);
    }
    return decodeLaunchAgentPlistFixture(options.input, args[1]);
  });
  const mutations: string[] = [];
  let foreign = scenario === "foreign during Doctor";
  let prints = 0;
  native.command.mockImplementation(async ([binary, action, target]) => {
    if (action === "print") {
      if (++prints === 2 && scenario === "inline wrapper created during publication check") {
        await fs.writeFile(wrapper, editedWrapper);
      }
      if (
        scenario === "foreign after publication" &&
        (await fs.readFile(plist, "utf8")) !== oldPlist
      ) {
        foreign = true;
      }
      if (foreign || scenario === "captured job reloaded") {
        const args = foreign ? ["/operator/job"] : oldArgs;
        return createCommandResult({
          stdout: `${target} = {\n\tstate = waiting\n\tpath = ${plist}\n\tprogram = ${args[0]}\n\targuments = {\n${args.map((arg) => `\t\t${arg}`).join("\n")}\n\t}\n}\n`,
        });
      }
      if (scenario === "foreign before publication") {
        foreign = true;
      }
      return createCommandResult({
        code: scenario === "ambiguous absence" ? 1 : 113,
        stderr: `Could not find service "${label}" in domain for user ${target?.split("/").slice(0, 2).join(": ")}`,
      });
    }
    mutations.push(`${binary} ${action}`);
    const collision = scenario === "bootstrap collision";
    if (collision || scenario === "already loaded") {
      foreign = true;
      return collision
        ? createCommandResult({ code: 37, stderr: "Operation already in progress" })
        : createCommandResult({ code: 130, stderr: "already exists in domain" });
    }
    return createCommandResult({ code: scenario === "bootstrap failure while absent" ? 5 : 0 });
  });
  const install = installLaunchAgent({
    env,
    stdout: new PassThrough(),
    programArguments: ["/app/runtime/service/bun", "/new/openclaw.mjs", "gateway"],
    environment: plannedEnvironment,
    replaceStoppedLaunchdDefinition: scenario === "changed digest" ? "0".repeat(64) : digest,
  });
  const success = error === "";
  if (success) {
    await expect(install).resolves.toEqual({ plistPath: plist });
  } else {
    await expect(install).rejects.toThrow(error);
  }
  const boot = scenario.startsWith("bootstrap") || scenario === "already loaded" || success;
  expect(mutations).toEqual(boot ? ["/bin/launchctl bootstrap"] : []);
  if (
    success ||
    ["foreign after publication", "bootstrap collision", "already loaded"].includes(scenario)
  ) {
    expect(await fs.readFile(plist, "utf8")).toContain("/new/openclaw.mjs");
  } else {
    expect(await fs.readFile(plist, "utf8")).toBe(oldPlist);
  }
  if (hadEnvironment && !success) {
    expect(await fs.readFile(exports, "utf8")).toBe(
      exported(scenario.includes("environment edited") ? "B" : "A"),
    );
  } else if (!hadEnvironment && !success) {
    await expect(fs.stat(exports)).rejects.toMatchObject({ code: "ENOENT" });
  }
  if (!success && (hadWrapper || scenario.startsWith("inline wrapper created"))) {
    expect(await fs.readFile(wrapper, "utf8")).toBe(
      scenario === "wrapped wrapper edited" || scenario.startsWith("inline wrapper created")
        ? editedWrapper
        : originalWrapper,
    );
  }
});

const activation = ["bootout", "enable", "bootstrap"];
const recovery = ["bootout", "enable", "bootstrap"];
it.each<[string, boolean, string | null | undefined, string[], number]>([
  ["snapshot-read", false, "unchanged", [], 0],
  ["before-write", false, "unchanged", [], 0],
  ["before-publication", false, "unchanged", [], 0],
  ["environment-published", false, "restored", [], 0],
  ["plist-published", false, "restored", [], 0],
  ["publication-error", false, null, [], 0],
  ["bootout", false, "restored", recovery, 1],
  ["bootstrap", false, "restored", [...activation, ...recovery], 2],
  ["plist-published", true, undefined, [], 0],
  ["bootstrap", true, undefined, activation, 0],
  ["competing-writer", false, "recovery-pending", [], 0],
])("retains %s (transaction=%s)", async (boundary, transaction, outcome, actions, restores) => {
  mockProcessPlatform("darwin");
  const root = temporary.make("launchd-install-authority-");
  const env = {
    HOME: root,
    OPENCLAW_STATE_DIR: path.join(root, "state"),
    OPENCLAW_LAUNCHD_LABEL: "ai.openclaw.install-authority",
  };
  const label = env.OPENCLAW_LAUNCHD_LABEL;
  const plist = resolveLaunchAgentPlistPath(env);
  const { expectedEnvironmentFilePath: environment } = resolveLaunchAgentEnvironmentReadOptions(
    env,
    label,
  );
  const wrapper = resolveLaunchAgentEnvWrapperPath(env, label);
  const previousPlist = "previous plist\n";
  const originals = [
    [plist, previousPlist, 0o644],
    [environment, "export OPERATOR='original'\n", 0o600],
    [wrapper, "#!/bin/sh\nexec old-gateway\n", 0o700],
  ] as const;
  for (const [file, contents, mode] of originals) {
    await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
    await fs.writeFile(file, contents, { mode });
    await fs.chmod(file, mode);
  }
  const args = {
    env,
    stdout: new PassThrough(),
    programArguments: [process.execPath, "/candidate/openclaw/dist/index.js", "gateway"],
    environment: { OPENCLAW_GATEWAY_PORT: "19871" },
  };
  let current = true;
  let loaded = true;
  const activations: string[] = [];
  const bootstrapDefinitions: string[] = [];
  native.command.mockImplementation(async ([binary, nativeAction, target]) => {
    const action = expectDefined(nativeAction, "Expected a native launchctl action");
    expect(binary).toBe("/bin/launchctl");
    if (action === "bootout" || action === "unload") {
      loaded = false;
    }
    if (action === "bootstrap") {
      loaded = true;
      bootstrapDefinitions.push(await fs.readFile(plist, "utf8"));
    }
    if (action !== "print") {
      activations.push(action);
    }
    if (action === boundary || (boundary === "snapshot-read" && action === "print")) {
      current = false;
    }
    return createCommandResult({
      code: action === "print" && !loaded ? 1 : 0,
      stdout: action === "print" && loaded ? `${target} = {\n\tstate = waiting\n}` : "",
      stderr: action === "print" && !loaded ? "Could not find service" : "",
    });
  });
  if (boundary === "before-write") {
    native.ownership.mockImplementationOnce(async () => {
      current = false;
    });
  }
  const write = fs.writeFile;
  vi.spyOn(fs, "writeFile").mockImplementation(async (...parameters) => {
    await write(...parameters);
    if (boundary === "before-publication") {
      current = false;
    }
  });
  const rename = fs.rename;
  const publications: string[] = [];
  let failedPublication = false;
  vi.spyOn(fs, "rename").mockImplementation(async (from, to) => {
    await rename(from, to);
    publications.push(String(to));
    if (boundary === "publication-error" && to === plist && !failedPublication) {
      failedPublication = true;
      throw new Error("publication confirmation failed after rename");
    }
    if (
      (boundary === "environment-published" && to === environment) ||
      (["plist-published", "competing-writer"].includes(boundary) && to === plist)
    ) {
      if (boundary === "competing-writer") {
        await fs.writeFile(environment, "external replacement\n");
      }
      current = false;
    }
  });

  const result = withGatewayServiceUpdateAuthority(
    () => {
      if (!current) {
        throw new Error("Maintenance custody released");
      }
    },
    () => installLaunchAgent({ ...args, ...(transaction ? { definitionTransaction } : {}) }),
    { updateOwned: false, assertRecoveryCurrent: () => {} },
  );
  if (boundary === "publication-error") {
    await expect(result).rejects.toThrow("publication confirmation failed after rename");
  } else {
    await expect(result).rejects.toMatchObject({ code: "service-authority-revoked", outcome });
  }
  expect({ activations, loaded }).toEqual({ activations: actions, loaded: true });
  if (transaction || boundary === "competing-writer") {
    expect(await fs.readFile(plist, "utf8")).toContain("/candidate/openclaw/dist/index.js");
    if (!transaction) {
      expect(await fs.readFile(environment, "utf8")).toBe("external replacement\n");
      expect(native.command.mock.calls.every(([argv]) => argv[1] === "print")).toBe(true);
    }
    return;
  }
  for (const [file, contents, mode] of originals) {
    expect(await fs.readFile(file, "utf8")).toBe(contents);
    expect((await fs.stat(file)).mode & 0o777).toBe(mode);
  }
  if (boundary.startsWith("before-") || boundary === "snapshot-read") {
    expect(publications).toEqual([]);
  }
  if (restores) {
    expect(bootstrapDefinitions.at(-1)).toBe(previousPlist);
    expect(bootstrapDefinitions).toHaveLength(restores);
  }
  for (const directory of new Set(originals.map(([file]) => path.dirname(file)))) {
    expect((await fs.readdir(directory)).some((file) => file.endsWith(".tmp"))).toBe(false);
  }
});
