import fs from "node:fs/promises";
import path from "node:path";
import { beforeEach, expect, it, vi } from "vitest";
import {
  buildExternalRunFailureReply,
  buildKnownAgentRunFailureReplyPayload,
} from "../../auto-reply/reply/agent-runner-failure-reply.js";
import * as localStateOwner from "../../cli/local-state-owner.js";
import { sandboxRecreateCommand } from "../../commands/sandbox.js";
import { setRuntimeConfigSnapshot } from "../../config/runtime-snapshot.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { createAbortError } from "../../infra/abort-signal.js";
import * as fsSafe from "../../infra/fs-safe.js";
import { classifyGatewayStorageFailure } from "../../infra/sqlite-error-diagnostics.js";
import { SqliteWorkerError } from "../../infra/sqlite-worker-error.js";
import * as releaseTrial from "../../infra/update-release-trial-migration.js";
import { createEnteredGate } from "../entered-gate.test-support.js";
import * as workspaceDefaults from "../workspace-default.js";
import { SHARED_SANDBOX_CONFIG_HASH_PREFIX } from "./config-hash.js";
import { resolveSandboxWorkspaceAdmissionConfig } from "./config.js";
import { execContainer } from "./container-engine.js";
import { ensureSandboxWorkspaceForSession, resolveSandboxContext } from "./context.js";
import { quiesceLocalWorkspace } from "./local-workspace-quiescence.js";
import { removeSandboxBrowserContainer, removeSandboxContainer } from "./manage.js";
import { createSandboxPersistentExecStore } from "./persistent-exec-store.js";
import {
  formatSandboxProvisioningMessage,
  SandboxWorkspaceRecoveryError,
} from "./provisioning-error.js";
import * as prune from "./prune.js";
import {
  prepareSandboxRegistryClose,
  prepareSandboxWorkspaceAdmission,
} from "./registry-lifecycle.js";
import {
  readBrowserRegistry,
  readRegistryEntry,
  removeBrowserRegistryEntry,
  updateBrowserRegistry,
  updateRegistry,
} from "./registry.js";
import {
  expectSandboxWorkspaceRecovery,
  useSandboxRegistryState,
} from "./registry.test-support.js";
import { resolveSandboxWorkspaceLayoutPaths } from "./shared.js";

vi.mock("./container-engine.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./container-engine.js")>()),
  execContainer: vi.fn(),
}));
// mock-isolation: Keep skill library bootstrap and its filesystem workers outside runtime retirement.
vi.mock("../../skills/loading/workspace-skill-sync.runtime.js", () => ({
  syncWorkspaceSkills: async () => [],
}));
// mock-isolation: Keep remote node registry state and host probing outside runtime retirement.
vi.mock("../../skills/runtime/remote.js", () => ({ getRemoteSkillEligibility: () => undefined }));
// mock-isolation: Workspace preparation does not need host approval storage.
vi.mock("../exec-defaults.js", () => ({
  resolveNodeExecEligibilityAsync: () => ({ canExec: false }),
}));

const state = useSandboxRegistryState("sandbox-shared-retirement-");
const id = "a".repeat(64);
const name = "old-shared";
const target = {
  key: "docker:original",
  globalArgs: ["--host", "unix:///tmp/shared-test.sock"] satisfies [string, string],
};
let config: OpenClawConfig;
let root: string;
let workspaceDir: string;
let running: boolean;
let paused: boolean;
let autoRemove: boolean;
let restart: string;
let listed: boolean;
let hash: string;

const result = (stdout = "") => ({ stdout, stderr: "", code: 0 });
const legacy = () => ({
  containerName: name,
  backendId: "docker",
  backendTarget: target,
  sessionKey: "shared",
  workspaceDir: root,
  image: "image",
  configHash: "legacy-config",
  createdAtMs: 1,
  lastUsedAtMs: 1,
});
const prepare = (sessionKey = "agent:main:private") =>
  ensureSandboxWorkspaceForSession({ config, sessionKey, workspaceDir });
const administratorMessage = (error: unknown) => {
  if (!(error instanceof SandboxWorkspaceRecoveryError)) {
    throw new Error("Expected a sandbox workspace recovery error");
  }
  return formatSandboxProvisioningMessage(error.administratorError);
};

beforeEach(async () => {
  root = path.join(state.root, "sandboxes");
  workspaceDir = path.join(state.root, "agent");
  await fs.mkdir(root);
  await fs.mkdir(workspaceDir);
  vi.stubEnv("DOCKER_HOST", target.globalArgs[1]);
  vi.stubEnv("DOCKER_CONTEXT", "");
  config = {
    agents: {
      defaults: {
        skipBootstrap: true,
        sandbox: {
          mode: "all",
          backend: "docker",
          scope: "session",
          workspaceAccess: "none",
          workspaceRoot: root,
          docker: { containerPrefix: "old-" },
          browser: { containerPrefix: "old-browser-" },
        },
      },
    },
  };
  setRuntimeConfigSnapshot(config);
  running = true;
  paused = false;
  autoRemove = false;
  restart = "always";
  listed = true;
  hash = "legacy-config";
  vi.mocked(execContainer)
    .mockReset()
    .mockImplementation(async (engine, args, options) => {
      options?.assertCurrent?.();
      if (args[0] === "info") {
        return result("original");
      }
      if (args[0] === "ps") {
        if (args.includes("label=openclaw.sessionKey=shared")) {
          expect(args).toContain("label=openclaw.sandbox=1");
          return result(listed ? `${id}\t${name}\t${hash}\n` : "");
        }
        return result();
      }
      if (args[0] === "inspect") {
        if (!listed) {
          return { stdout: "", stderr: `No such container: ${args.at(-1)}`, code: 1 };
        }
        expect(args.at(-1)).toBe(id);
        if (args[2]?.includes("RestartPolicy")) {
          return result(
            JSON.stringify({
              Name: `/${name}`,
              AutoRemove: autoRemove,
              RestartPolicy: { Name: restart },
            }),
          );
        }
        const State = { Running: running, Paused: paused, Pid: running ? 42 : 0 };
        return result(
          JSON.stringify(
            args[2] === "{{json .State}}"
              ? State
              : {
                  Id: id,
                  State,
                  Labels: { "openclaw.sessionKey": "shared", "openclaw.configHash": hash },
                  Mounts: [{ Type: "bind", Source: root, Destination: "/workspace", RW: true }],
                },
          ),
        );
      }
      expect(engine.globalArgs).toEqual(target.globalArgs);
      if (args[0] === "update") {
        expect(args).toEqual(["update", "--restart=no", id]);
        restart = "no";
      } else if (args[0] === "unpause") {
        expect(args).toEqual(["unpause", id]);
        paused = false;
      } else if (args[0] === "stop") {
        expect(args).toEqual(["stop", id]);
        running = false;
      } else {
        throw new Error(`Unexpected engine operation ${args.join(" ")}`);
      }
      return result();
    });
});

it("stops an owned previous shared runtime before preparing private work, and reuses that fact", async () => {
  config.timeouts = { "sandbox.engine-command": 5_000 };
  setRuntimeConfigSnapshot(config);
  using timeout = vi.spyOn(AbortSignal, "timeout");
  await updateRegistry(legacy());
  await fs.writeFile(path.join(root, "shared-old.txt"), "old shared file");
  paused = true;
  const first = await prepare();
  expect(first?.workspaceDir).toMatch(/workspace-[a-f0-9]{32}$/u);
  expect({ running, paused, restart }).toEqual({ running: false, paused: false, restart: "no" });
  expect(timeout).toHaveBeenCalledWith(5_000);
  expect(timeout).not.toHaveBeenCalledWith(30_000);
  expect(await readRegistryEntry(name)).toMatchObject(legacy());
  expect(await fs.readFile(path.join(root, "shared-old.txt"), "utf8")).toBe("old shared file");
  vi.mocked(execContainer).mockClear();
  config.agents!.defaults!.sandbox!.scope = "shared";
  const shared = await prepare("agent:main:shared");
  expect(shared?.workspaceDir).toBe(path.join(root, "shared-a4d26868"));
  await expect(fs.stat(path.join(shared!.workspaceDir, "shared-old.txt"))).rejects.toMatchObject({
    code: "ENOENT",
  });
  await prepare("agent:main:another");
  expect(vi.mocked(execContainer).mock.calls.map(([, args]) => args)).toEqual([]);
});

it("keeps an implicit shared container user from changing and admits operator recovery", async () => {
  listed = false;
  const sandbox = config.agents!.defaults!.sandbox!;
  sandbox.scope = "shared";
  let field: "uid" | "gid" = "uid";
  const stat = fs.stat.bind(fs);
  using owner = vi.spyOn(fs, "stat").mockImplementation(async (...args) => {
    const stats = await stat(...args);
    if (args[0] === root && stats) {
      const ownerId = stats[field];
      if (typeof ownerId === "number") {
        Reflect.set(stats, field, ownerId + 1);
      }
    }
    return stats;
  });
  await expectSandboxWorkspaceRecovery(prepare(), /would change the container user/u);
  field = "gid";
  await expectSandboxWorkspaceRecovery(prepare(), /would change the container user/u);
  sandbox.scope = "session";
  await expect(prepare()).resolves.toBeDefined();
  sandbox.scope = "shared";
  sandbox.docker = { user: "1000:1000" };
  await expect(prepare()).resolves.toBeDefined();
  sandbox.docker = undefined;
  owner.mockRestore();
  await expect(prepare()).resolves.toBeDefined();
});

it("holds shared and private workspaces when a configured root is inside the shared workspace", async () => {
  listed = false;
  config.agents!.defaults!.sandbox!.scope = "shared";
  const shared = path.join(root, "shared-a4d26868");
  await expect(prepare()).resolves.toMatchObject({ workspaceDir: shared });
  const nested = path.join(shared, "nested-private");
  const separate = path.join(state.root, "separate");
  config.agents!.entries = {
    main: {},
    private: { sandbox: { scope: "session", workspaceRoot: nested } },
    other: { sandbox: { scope: "session", workspaceRoot: separate } },
  };
  setRuntimeConfigSnapshot(config);
  await expectSandboxWorkspaceRecovery(prepare(), /overlaps a sandbox workspace root/u);
  await expectSandboxWorkspaceRecovery(
    prepare("agent:private:private"),
    /reserved shared workspace directory/u,
  );
  await expect(prepare("agent:other:private")).resolves.toBeDefined();
  await expect(fs.stat(nested)).rejects.toMatchObject({ code: "ENOENT" });
  await fs.mkdir(nested);
  const marker = "private-marker";
  await fs.writeFile(path.join(nested, marker), "private");
  const alias = path.join(state.root, "private-alias");
  await fs.symlink(nested, alias, "dir");
  config.agents!.entries!.private!.sandbox!.workspaceRoot = alias;
  setRuntimeConfigSnapshot(config);
  await expectSandboxWorkspaceRecovery(prepare(), /overlaps a sandbox workspace root/u);
  await expectSandboxWorkspaceRecovery(
    prepare("agent:private:private"),
    /reserved shared workspace directory/u,
  );
  const recovered = path.join(state.root, "private-recovered");
  await fs.rename(nested, recovered);
  config.agents!.entries!.private!.sandbox!.workspaceRoot = recovered;
  setRuntimeConfigSnapshot(config);
  await expect(prepare()).resolves.toMatchObject({ workspaceDir: shared });
  await expect(prepare("agent:private:private")).resolves.toBeDefined();
  await expect(fs.readFile(path.join(recovered, marker), "utf8")).resolves.toBe("private");
  const unavailable = path.join(state.root, "unavailable");
  const checkout = path.join(unavailable, "deep", "checkout");
  await fs.mkdir(checkout, { recursive: true });
  config.agents!.entries!.private!.workspace = checkout;
  setRuntimeConfigSnapshot(config);
  await fs.chmod(unavailable, 0);
  try {
    await expect(prepare()).resolves.toMatchObject({ workspaceDir: shared });
  } finally {
    await fs.chmod(unavailable, 0o700);
  }
});

it.each(["agent", "sandbox", "default", "implicit", "environment"] as const)(
  "keeps the Gateway's protected %s workspace in scope for independently configured shared runs",
  async (protectedKind) => {
    listed = false;
    config.agents!.defaults!.sandbox!.scope = "shared";
    const shared = path.join(root, "shared-a4d26868");
    const protectedDir = path.join(shared, "private");
    await fs.mkdir(protectedDir, { recursive: true });
    await fs.writeFile(path.join(protectedDir, "marker"), "private");
    config.agents!.ownership = "explicit";
    config.agents!.entries = {
      main: { workspace: workspaceDir },
      private:
        protectedKind === "agent"
          ? { workspace: protectedDir }
          : protectedKind === "sandbox"
            ? { sandbox: { scope: "session", workspaceRoot: protectedDir } }
            : { workspace: path.join(state.root, "other") },
    };
    if (protectedKind === "default") {
      config.agents!.defaults!.workspace = protectedDir;
    } else if (protectedKind === "implicit") {
      vi.spyOn(workspaceDefaults, "DEFAULT_AGENT_WORKSPACE_DIR", "get").mockReturnValue(
        protectedDir,
      );
    } else if (protectedKind === "environment") {
      vi.stubEnv("OPENCLAW_WORKSPACE_DIR", protectedDir);
    }
    setRuntimeConfigSnapshot(config);
    const detail = /overlaps (?:an agent workspace|a sandbox workspace root)/u;
    const gateway = prepareSandboxRegistryClose();
    try {
      await expectSandboxWorkspaceRecovery(prepare(), detail);
      const alternate = structuredClone(config);
      delete alternate.agents!.entries!.private;
      if (protectedKind !== "agent" && protectedKind !== "sandbox") {
        alternate.agents!.defaults!.workspace = workspaceDir;
      }
      const params = { config: alternate, sessionKey: "agent:main:private", workspaceDir };
      await expectSandboxWorkspaceRecovery(ensureSandboxWorkspaceForSession(params), detail);
      await expectSandboxWorkspaceRecovery(resolveSandboxContext(params), detail);
      expect(await fs.readFile(path.join(protectedDir, "marker"), "utf8")).toBe("private");
      const callerProtected = structuredClone(config);
      const restored = path.join(state.root, "restored");
      await fs.rename(protectedDir, restored);
      if (protectedKind !== "agent" && protectedKind !== "sandbox") {
        config.agents!.defaults!.workspace = restored;
      } else {
        config.agents!.entries!.private =
          protectedKind === "agent"
            ? { workspace: restored }
            : { sandbox: { scope: "session", workspaceRoot: restored } };
      }
      setRuntimeConfigSnapshot(config);
      await expectSandboxWorkspaceRecovery(
        ensureSandboxWorkspaceForSession({ ...params, config: callerProtected }),
        detail,
      );
      await expect(ensureSandboxWorkspaceForSession(params)).resolves.toBeDefined();
    } finally {
      await gateway.drain();
    }
  },
);

it("reserves the shared directory and its filesystem aliases in configured and resolved roots", async () => {
  listed = false;
  const shared = path.join(root, "shared-a4d26868");
  const nested = path.join(shared, "nested-private");
  const outside = path.join(state.root, "outside");
  const alias = path.join(state.root, "alias");
  await fs.mkdir(nested, { recursive: true });
  await fs.mkdir(outside);
  await fs.symlink(nested, alias, "dir");
  await fs.symlink(outside, path.join(shared, "outside"), "dir");
  const marker = path.join(nested, "private-marker");
  await fs.writeFile(marker, "private");
  const sandbox = config.agents!.defaults!.sandbox!;
  for (const workspaceRoot of [
    alias,
    path.join(shared, "outside"),
    path.join(outside, "shared-a4d26868", "not-created"),
  ]) {
    sandbox.workspaceRoot = workspaceRoot;
    await expectSandboxWorkspaceRecovery(prepare(), /reserved shared workspace directory/u);
  }
  for (const [parent, spelling] of [
    [root, "SHARED-A4D26868"],
    [root, "\u017Fhared-a4d26868"],
    [outside, "s\u200Dhared-a4d26868"],
  ] as const) {
    const candidate = path.join(parent, spelling);
    await fs.mkdir(candidate, { recursive: true });
    await fs.writeFile(path.join(candidate, "spelling-probe"), spelling);
    const sameEntry =
      (await fs
        .readFile(path.join(parent, "shared-a4d26868", "spelling-probe"), "utf8")
        .catch(() => undefined)) === spelling;
    sandbox.workspaceRoot = candidate;
    if (sameEntry) {
      await expectSandboxWorkspaceRecovery(prepare(), /reserved shared workspace directory/u);
      if (parent === root) {
        sandbox.workspaceRoot = path.join(candidate, "outside");
        await expectSandboxWorkspaceRecovery(prepare(), /reserved shared workspace directory/u);
      }
    } else {
      const prepared = await prepare();
      expect(path.dirname(prepared!.workspaceDir)).toBe(candidate);
      await expect(fs.readFile(path.join(candidate, "spelling-probe"), "utf8")).resolves.toBe(
        spelling,
      );
      if (parent === root) {
        config.agents!.entries = {
          main: {},
          shared: { sandbox: { scope: "shared", workspaceRoot: parent } },
        };
        setRuntimeConfigSnapshot(config);
        await expect(prepare("agent:shared:shared")).resolves.toMatchObject({
          workspaceDir: shared,
        });
        delete config.agents!.entries;
        setRuntimeConfigSnapshot(config);
      }
    }
  }
  const linkParent = path.join(state.root, "links");
  const alternateLink = path.join(linkParent, "SHARED-A4D26868");
  await fs.mkdir(linkParent);
  await fs.symlink(outside, path.join(linkParent, "shared-a4d26868"), "dir");
  const sameLink = await fs.readlink(alternateLink).then(
    () => true,
    () => false,
  );
  sandbox.workspaceRoot = alternateLink;
  if (sameLink) {
    await expectSandboxWorkspaceRecovery(prepare(), /reserved shared workspace directory/u);
  } else {
    await fs.symlink(outside, alternateLink, "dir");
    await expect(prepare()).resolves.toBeDefined();
  }
  await expect(fs.readFile(marker, "utf8")).resolves.toBe("private");
  sandbox.workspaceRoot = outside;
  await expect(prepare()).resolves.toBeDefined();
  await fs.mkdir(path.join(outside, "shared-case-probe"));
  const sharedCaseAlias = await fs.access(path.join(outside, "\u017Fhared-case-probe")).then(
    () => true,
    () => false,
  );
  sandbox.scope = "shared";
  config.agents!.entries = {
    main: {},
    private: {
      sandbox: {
        scope: "session",
        workspaceRoot: path.join(outside, "\u017Fhared-a4d26868", "nested"),
      },
    },
  };
  setRuntimeConfigSnapshot(config);
  if (sharedCaseAlias) {
    await expectSandboxWorkspaceRecovery(prepare(), /overlaps a sandbox workspace root/u);
    await expectSandboxWorkspaceRecovery(prepare(), /overlaps a sandbox workspace root/u);
    await expectSandboxWorkspaceRecovery(
      prepare("agent:private:private"),
      /reserved shared workspace directory/u,
    );
    await fs.rm(path.join(outside, "shared-a4d26868"), { recursive: true, force: true });
    config.agents!.entries!.private!.sandbox!.workspaceRoot = path.join(state.root, "separate");
    config.agents!.entries!.private!.workspace = path.join(
      outside,
      "\u017Fhared-a4d26868",
      "checkout",
    );
    setRuntimeConfigSnapshot(config);
    await expectSandboxWorkspaceRecovery(prepare(), /overlaps an agent workspace/u);
    await expectSandboxWorkspaceRecovery(prepare(), /overlaps an agent workspace/u);
  } else {
    await expect(prepare()).resolves.toBeDefined();
    await expect(prepare("agent:private:private")).resolves.toBeDefined();
  }
});

it.runIf(process.platform === "darwin")(
  "holds shared workspaces across macOS firmlinks",
  async ({ skip }) => {
    listed = false;
    const ordinary = await fs.realpath(root);
    const dataVolume = `/System/Volumes/Data${ordinary}`;
    const ordinaryStat = await fs.stat(ordinary, { bigint: true });
    const dataStat = await fs.stat(dataVolume, { bigint: true }).catch(() => undefined);
    if (dataStat?.dev !== ordinaryStat.dev || dataStat.ino !== ordinaryStat.ino) {
      skip("The temporary directory has no macOS Data-volume firmlink");
    }
    const shared = path.join(ordinary, "shared-a4d26868");
    const nested = path.join(shared, "private");
    await fs.mkdir(nested, { recursive: true });
    await fs.writeFile(path.join(nested, "marker"), "private");
    config.agents!.defaults!.sandbox!.scope = "shared";
    config.agents!.defaults!.sandbox!.workspaceRoot = dataVolume;
    config.agents!.entries = {
      main: {},
      private: { sandbox: { scope: "session", workspaceRoot: nested } },
    };
    setRuntimeConfigSnapshot(config);
    await expectSandboxWorkspaceRecovery(prepare(), /overlaps a sandbox workspace root/u);
    await expect(fs.readFile(path.join(nested, "marker"), "utf8")).resolves.toBe("private");
  },
);

it("keeps a shared directory creation failure out of verbose group replies", async () => {
  listed = false;
  config.agents!.defaults!.sandbox!.scope = "shared";
  const open = fsSafe.root;
  const diagnostic = `EACCES: permission denied, mkdir '${root}/shared-a4d26868'`;
  using denied = vi.spyOn(fsSafe, "root").mockImplementation(async (directory, defaults) => {
    const selected = await open(directory, defaults);
    return directory === root
      ? {
          ...selected,
          mkdir: async () => {
            throw Object.assign(new Error(diagnostic), { code: "EACCES" });
          },
        }
      : selected;
  });
  const error = await expectSandboxWorkspaceRecovery(
    resolveSandboxContext({ config, sessionKey: "agent:main:shared", workspaceDir }),
    /EACCES: permission denied, mkdir/u,
  );
  const reply = buildKnownAgentRunFailureReplyPayload({
    err: error,
    sessionCtx: { Provider: "discord", Surface: "discord", ChatType: "group" },
    resolvedVerboseLevel: "full",
  });
  expect(reply?.text).toBe(
    "This sandbox workspace needs attention. Ask a Gateway administrator to check Files or the Gateway log for recovery details.",
  );
  denied.mockRestore();
  await expect(prepare("agent:main:shared")).resolves.toBeDefined();
});

it.each(["readRegistry", "readBrowserRegistry", "trial"] as const)(
  "keeps a %s admission failure out of verbose group replies",
  async (stage) => {
    const error =
      stage === "readBrowserRegistry"
        ? new SqliteWorkerError("private admission path", "outcome-unknown")
        : new Error("private admission path");
    if (stage === "trial") {
      vi.spyOn(releaseTrial, "pendingReleaseTrial").mockImplementationOnce(() => {
        throw error;
      });
    } else {
      vi.spyOn(await import("./registry.js"), stage).mockRejectedValueOnce(error);
    }
    const failure = await expectSandboxWorkspaceRecovery(
      resolveSandboxContext({ config, sessionKey: "agent:main:private", workspaceDir }),
      /private admission path/u,
    );
    expect(classifyGatewayStorageFailure(failure)).toBe(
      stage === "readBrowserRegistry" ? "session_actor_reconciliation" : undefined,
    );
    const reply = buildKnownAgentRunFailureReplyPayload({
      err: failure,
      sessionCtx: { Provider: "discord", Surface: "discord", ChatType: "group" },
      resolvedVerboseLevel: "full",
    });
    expect(reply?.text).toBeTruthy();
    expect(reply?.text).not.toContain("private admission path");
  },
);

it("keeps Gateway retirement running when the first waiting request is canceled", async () => {
  await updateRegistry(legacy());
  vi.spyOn(prune, "runSandboxPrune").mockResolvedValue(undefined);
  const inventory = createEnteredGate();
  const original = vi.mocked(execContainer).getMockImplementation()!;
  vi.mocked(execContainer).mockImplementation(async (engine, args, options) => {
    if (args[0] === "ps") {
      await inventory.hold();
    }
    return original(engine, args, options);
  });
  const gateway = prepareSandboxRegistryClose();
  const request = new AbortController();
  const first = prepareSandboxWorkspaceAdmission(
    resolveSandboxWorkspaceAdmissionConfig(config, "docker"),
    () => {},
    request.signal,
  );
  try {
    await inventory.waitForEntry(first, "the first request did not start inventory");
    const second = prepareSandboxWorkspaceAdmission(
      resolveSandboxWorkspaceAdmissionConfig(config, "docker"),
      () => {},
    );
    request.abort();
    await expect(first).rejects.toMatchObject({ name: "AbortError" });
    inventory.release();
    await expect(second).resolves.toBe(true);
    expect(
      vi
        .mocked(execContainer)
        .mock.calls.map(([, args]) => args[0])
        .filter((op) => op === "ps"),
    ).toHaveLength(1);
    expect(running).toBe(false);
  } finally {
    inventory.release();
    await gateway.drain();
  }
});

it("keeps concurrent SDK admissions with the same prefixes and different engines", async () => {
  listed = false;
  const alternate = structuredClone(config);
  alternate.agents!.defaults!.sandbox!.docker!.containerPrefix = "alternate-";
  alternate.agents!.entries = {
    main: {},
    other: { sandbox: { backend: "podman" } },
  };
  const inventory = createEnteredGate();
  const original = vi.mocked(execContainer).getMockImplementation()!;
  vi.mocked(execContainer).mockImplementation(async (engine, args, options) => {
    if (engine.id === "podman") {
      return result(args[0] === "info" ? "false\tfalse\t\t5.0.0" : "");
    }
    if (args[0] === "ps") {
      await inventory.hold();
    }
    return original(engine, args, options);
  });
  vi.spyOn(prune, "runSandboxPrune").mockResolvedValue(undefined);
  const gateway = prepareSandboxRegistryClose();
  const prepareAgent = (agent: string) =>
    ensureSandboxWorkspaceForSession({
      config: alternate,
      sessionKey: `agent:${agent}:private`,
      workspaceDir,
    });
  const first = prepareAgent("main");
  try {
    await inventory.waitForEntry(first, "Docker inventory did not start");
    const second = prepareSandboxWorkspaceAdmission(
      resolveSandboxWorkspaceAdmissionConfig(alternate, "podman"),
      () => {},
    );
    const outcomes = Promise.allSettled([first, second]);
    inventory.release();
    expect(await outcomes).toMatchObject([{ status: "fulfilled" }, { status: "fulfilled" }]);
    await prepareAgent("other");
    await prepareAgent("main");
    expect(
      vi
        .mocked(execContainer)
        .mock.calls.filter(([, args]) => args[0] === "ps")
        .map(([engine]) => engine.id),
    ).toEqual(["docker", "podman"]);
  } finally {
    inventory.release();
    await gateway.drain();
  }
});

it("isolates a failure from prefixes outside a waiting SDK admission", async () => {
  listed = false;
  config.agents!.entries = { main: {}, other: { sandbox: { backend: "podman" } } };
  setRuntimeConfigSnapshot(config);
  const alternate = structuredClone(config);
  const sandbox = alternate.agents!.defaults!.sandbox!;
  sandbox.backend = "podman";
  sandbox.scope = "shared";
  sandbox.docker!.containerPrefix = "alternate-";
  alternate.agents!.entries!.main!.sandbox = { backend: "docker", scope: "session" };
  const inventory = createEnteredGate();
  const original = vi.mocked(execContainer).getMockImplementation()!;
  vi.mocked(execContainer).mockImplementation(async (engine, args, options) => {
    if (engine.id === "podman") {
      if (args[0] === "ps") {
        await inventory.hold();
        return result(`${id}\told-podman-shared\tlegacy-config\n`);
      }
      return result(args[0] === "info" ? "false\tfalse\t\t5.0.0" : "");
    }
    return original(engine, args, options);
  });
  vi.spyOn(prune, "runSandboxPrune").mockResolvedValue(undefined);
  const gateway = prepareSandboxRegistryClose();
  const first = ensureSandboxWorkspaceForSession({
    config: alternate,
    sessionKey: "agent:other:private",
    workspaceDir,
  });
  try {
    await inventory.waitForEntry(first, "Podman inventory did not start");
    const second = prepareSandboxWorkspaceAdmission(
      resolveSandboxWorkspaceAdmissionConfig(alternate, "docker"),
      () => {},
    );
    const outcomes = Promise.allSettled([first, second]);
    inventory.release();
    expect(await outcomes).toMatchObject([{ status: "rejected" }, { status: "fulfilled" }]);
    await expectSandboxWorkspaceRecovery(first, /old-podman-shared.*no matching registry owner/u);
    await expect(
      ensureSandboxWorkspaceForSession({
        config: alternate,
        sessionKey: "agent:main:private",
        workspaceDir,
      }),
    ).resolves.toBeDefined();
  } finally {
    inventory.release();
    await gateway.drain();
  }
});

it.each(["docker", "podman"] as const)(
  "does not contact a former %s target with only private or current shared runtimes",
  async (backend) => {
    listed = false;
    const previous = {
      key: backend === "docker" ? "docker:previous" : "socket:previous",
      globalArgs: [backend === "docker" ? "--host" : "--url", "unix:///tmp/previous.sock"],
    };
    await updateRegistry({
      ...legacy(),
      backendId: backend,
      backendTarget: previous,
      sessionKey: "agent:main:previous",
    });
    await updateRegistry({
      ...legacy(),
      containerName: "current-shared",
      backendId: backend,
      backendTarget: previous,
      configHash: `${SHARED_SANDBOX_CONFIG_HASH_PREFIX}current`,
    });
    const original = vi.mocked(execContainer).getMockImplementation()!;
    vi.mocked(execContainer).mockImplementation(async (engine, args, options) => {
      if (engine.globalArgs?.[1] === previous.globalArgs[1]) {
        throw new Error("former engine unavailable");
      }
      return original(engine, args, options);
    });
    await expect(prepare()).resolves.toBeDefined();
    expect(
      vi
        .mocked(execContainer)
        .mock.calls.some(([engine]) => engine.globalArgs?.[1] === previous.globalArgs[1]),
    ).toBe(false);
  },
);

it("keeps an unavailable private-only engine out of another sandbox's admission", async () => {
  listed = false;
  config.agents!.entries = {
    main: {},
    workflow: { sandbox: { backend: "podman", scope: "session" } },
  };
  setRuntimeConfigSnapshot(config);
  const original = vi.mocked(execContainer).getMockImplementation()!;
  vi.mocked(execContainer).mockImplementation(async (engine, args, options) => {
    if (engine.id === "podman") {
      throw new Error("Podman unavailable");
    }
    return original(engine, args, options);
  });
  await prune.runSandboxPrune(() => {}, {});
  expect(vi.mocked(execContainer).mock.calls.some(([, args]) => args[0] === "ps")).toBe(false);
  await expect(prepare()).resolves.toBeDefined();
  expect(vi.mocked(execContainer).mock.calls.some(([engine]) => engine.id === "podman")).toBe(
    false,
  );
  await expectSandboxWorkspaceRecovery(prepare("agent:workflow:private"), /Podman unavailable/u);
  config.agents!.entries.workflow!.sandbox!.scope = "shared";
  setRuntimeConfigSnapshot(config);
  await expectSandboxWorkspaceRecovery(prepare(), /Podman unavailable/u);
});

it.each(["docker", "podman"] as const)(
  "checks the sole configured %s engine once during Gateway maintenance",
  async (backend) => {
    listed = false;
    config.agents!.defaults!.sandbox!.backend = backend;
    setRuntimeConfigSnapshot(config);
    const original = vi.mocked(execContainer).getMockImplementation()!;
    vi.mocked(execContainer).mockImplementation(async (engine, args, options) => {
      if (engine.id === "podman" && args[0] === "info") {
        return result("false\tfalse\t\t5.0.0");
      }
      return original(engine, args, options);
    });
    const maintenance = vi.spyOn(prune, "runSandboxPrune");
    const gateway = prepareSandboxRegistryClose();
    try {
      await vi.waitFor(() => expect(maintenance).toHaveBeenCalledOnce());
      await maintenance.mock.results[0]?.value;
      const calls = () =>
        vi
          .mocked(execContainer)
          .mock.calls.filter(
            ([engine, args]) =>
              engine.id === backend &&
              (args[0] === "info" || args.includes("label=openclaw.sessionKey=shared")),
          )
          .map(([, args]) => args[0]);
      const startup = calls();
      expect(backend === "docker" ? [["info", "ps"]] : [["ps"], ["info", "ps"]]).toContainEqual(
        startup,
      );
      await expect(prepare()).resolves.toBeDefined();
      expect(calls()).toEqual(startup);
    } finally {
      await gateway.drain();
    }
  },
);

it.each([
  { previous: false, failure: "engine" },
  { previous: true, failure: "engine" },
  { previous: false, failure: "abort" },
  { previous: true, failure: "abort" },
  { previous: false, failure: "guard" },
  { previous: true, failure: "guard" },
])(
  "isolates an unavailable engine with previous=$previous and first request failure=$failure",
  async ({ previous, failure }) => {
    listed = false;
    if (previous) {
      await updateRegistry({
        ...legacy(),
        backendId: "podman",
        backendTarget: {
          key: "socket:previous",
          globalArgs: ["--url", "unix:///tmp/previous.sock"],
        },
      });
    }
    const inventory = createEnteredGate();
    const original = vi.mocked(execContainer).getMockImplementation()!;
    vi.mocked(execContainer).mockImplementation(async (engine, args, options) => {
      if (engine.id === "podman") {
        await inventory.hold();
        options?.assertCurrent?.();
        throw new Error("Podman unavailable");
      }
      return original(engine, args, options);
    });
    const selected = resolveSandboxWorkspaceAdmissionConfig(config);
    const request = new AbortController();
    const revoked = new Error("Request is no longer current");
    let current = true;
    const first = prepareSandboxWorkspaceAdmission(
      { ...selected, engines: ["podman"] },
      () => {
        if (!current) {
          throw revoked;
        }
      },
      request.signal,
    );
    try {
      await inventory.waitForEntry(first, "Podman inventory did not start");
      const healthy = prepareSandboxWorkspaceAdmission(
        { ...selected, engines: ["docker"] },
        () => {},
      );
      const outcomes = Promise.allSettled([first, healthy]);
      if (failure === "abort") {
        request.abort();
      } else if (failure === "guard") {
        current = false;
      }
      inventory.release();
      const [podman, docker] = await outcomes;
      expect(podman.status).toBe("rejected");
      if (failure === "abort") {
        expect(podman).toMatchObject({ reason: { name: "AbortError" } });
      } else if (failure === "guard") {
        expect(podman).toMatchObject({ reason: revoked });
      }
      if (previous) {
        expect(docker.status).toBe("rejected");
      } else {
        expect(docker).toEqual({ status: "fulfilled", value: true });
      }
    } finally {
      inventory.release();
    }
  },
);

it("ignores an independent Gateway, and rechecks when either owned prefix changes", async () => {
  const inventory = "independent-shared";
  const original = vi.mocked(execContainer).getMockImplementation()!;
  vi.mocked(execContainer).mockImplementation(async (engine, args, options) => {
    if (args[0] === "ps" && args.includes("label=openclaw.sessionKey=shared")) {
      return result(`${id}\t${inventory}\tlegacy-config\n`);
    }
    return original(engine, args, options);
  });
  await expect(prepare()).resolves.toBeDefined();
  const alternate = structuredClone(config);
  const prepareAlternate = () =>
    ensureSandboxWorkspaceForSession({
      config: alternate,
      sessionKey: "agent:main:private",
      workspaceDir,
    });
  alternate.agents!.defaults!.sandbox!.browser = { containerPrefix: "unrelated-" };
  await expect(prepareAlternate()).resolves.toBeDefined();
  alternate.agents!.defaults!.sandbox!.browser = { containerPrefix: "independent-" };
  await expectSandboxWorkspaceRecovery(
    prepareAlternate(),
    /independent-shared.*no matching registry owner/u,
  );
  const sandbox = config.agents!.defaults!.sandbox!;
  sandbox.browser = { containerPrefix: "independent-" };
  await expectSandboxWorkspaceRecovery(
    prepare(),
    /independent-shared.*no matching registry owner/u,
  );
  const error: unknown = await resolveSandboxContext({
    config,
    sessionKey: "agent:main:private",
    workspaceDir,
  }).catch((failure: unknown) => failure);
  expect(error).toBeInstanceOf(Error);
  const notice =
    "This sandbox workspace needs attention. Ask a Gateway administrator to check Files or the Gateway log for recovery details.";
  for (const reply of [
    buildExternalRunFailureReply({ message: String(error), error }, { includeDetails: true }),
    buildKnownAgentRunFailureReplyPayload({
      err: error,
      sessionCtx: { Provider: "discord", Surface: "discord", ChatType: "group" },
      resolvedVerboseLevel: "full",
    }),
  ]) {
    expect(reply?.text).toBe(notice);
  }
  sandbox.browser = { containerPrefix: "old-browser-" };
  await expect(prepare()).resolves.toBeDefined();
  sandbox.docker = { containerPrefix: "independent-" };
  await expectSandboxWorkspaceRecovery(
    prepare(),
    /independent-shared.*no matching registry owner/u,
  );
  expect(running).toBe(true);
});

it.each(["prefix", "engine"] as const)(
  "keeps the Gateway's unregistered shared runtime in scope for SDK calls with a different %s",
  async (selection) => {
    const sharedBackend = selection === "engine" ? "podman" : "docker";
    config.agents!.ownership = "explicit";
    config.agents!.entries = {
      main: {},
      shared: { sandbox: { scope: "shared", backend: sharedBackend } },
    };
    setRuntimeConfigSnapshot(config);
    let listedOnPodman = selection === "engine";
    if (selection === "engine") {
      listed = false;
      const original = vi.mocked(execContainer).getMockImplementation()!;
      vi.mocked(execContainer).mockImplementation(async (engine, args, options) => {
        if (engine.id === "podman" && args[0] === "info") {
          return result("false\tfalse\t\t5.0.0");
        }
        if (engine.id === "podman" && args[0] === "ps") {
          return result(listedOnPodman ? `${id}\told-podman-shared\tlegacy-config\n` : "");
        }
        return original(engine, args, options);
      });
    }
    const detail = /old-(?:podman-)?shared.*no matching registry owner/u;
    const gateway = prepareSandboxRegistryClose();
    try {
      await expectSandboxWorkspaceRecovery(prepare(), detail);
      const alternate = structuredClone(config);
      if (selection === "engine") {
        alternate.agents!.entries!.shared!.sandbox!.backend = "docker";
      } else {
        alternate.agents!.defaults!.sandbox!.docker!.containerPrefix = "alternate-";
      }
      const attempted = resolveSandboxContext({
        config: alternate,
        sessionKey: "agent:main:private",
        workspaceDir,
      });
      const sandbox = await attempted.catch(() => undefined);
      sandbox?.[Symbol.dispose]?.();
      expect(await fs.readdir(root)).toEqual([]);
      await expectSandboxWorkspaceRecovery(attempted, detail);
      expect(running).toBe(true);
      if (selection === "prefix") {
        config.agents!.defaults!.sandbox!.mode = "off";
      } else {
        config.agents!.defaults!.sandbox!.backend = "podman";
        config.agents!.defaults!.sandbox!.scope = "shared";
        config.agents!.entries = {
          main: { sandbox: { backend: "docker", scope: "session" } },
          shared: { sandbox: { backend: "docker", scope: "session" } },
        };
      }
      setRuntimeConfigSnapshot(config);
      if (selection === "engine") {
        await expectSandboxWorkspaceRecovery(prepare(), detail);
      }
      await expectSandboxWorkspaceRecovery(
        ensureSandboxWorkspaceForSession({
          config: alternate,
          sessionKey: "agent:main:private",
          workspaceDir,
        }),
        detail,
      );
      listed = false;
      listedOnPodman = false;
      await expect(
        ensureSandboxWorkspaceForSession({
          config: alternate,
          sessionKey: "agent:main:private",
          workspaceDir,
        }),
      ).resolves.toBeDefined();
    } finally {
      await gateway.drain();
    }
  },
);

it("checks shared names only on the engines selected by each configuration", async () => {
  config.agents!.entries = { main: {}, shared: { sandbox: { scope: "shared" } } };
  setRuntimeConfigSnapshot(config);
  const alternate = structuredClone(config);
  const sandbox = alternate.agents!.defaults!.sandbox!;
  sandbox.backend = "podman";
  sandbox.docker!.containerPrefix = "alternate-";
  const params = { config: alternate, sessionKey: "agent:main:private", workspaceDir };
  let dockerRuntime = true;
  let podmanRuntime = true;
  let registered = false;
  const original = vi.mocked(execContainer).getMockImplementation()!;
  vi.mocked(execContainer).mockImplementation(async (engine, args, options) => {
    if (engine.id === "podman" && args[0] === "info") {
      return result("false\tfalse\t\t5.0.0");
    }
    if (args[0] === "ps" && args.includes("label=openclaw.sessionKey=shared")) {
      const independent = engine.id === "podman" ? "old-podman-shared" : "alternate-shared";
      const known =
        registered && engine.id === "docker" ? (await original(engine, args, options)).stdout : "";
      return result(
        known +
          ((engine.id === "podman" ? podmanRuntime : dockerRuntime)
            ? `${"b".repeat(64)}\t${independent}\tlegacy-config\n`
            : ""),
      );
    }
    return original(engine, args, options);
  });
  vi.spyOn(prune, "runSandboxPrune").mockResolvedValue(undefined);
  let gateway = prepareSandboxRegistryClose();
  try {
    await expect(ensureSandboxWorkspaceForSession(params)).resolves.toBeDefined();
    await gateway.drain();
    await updateRegistry(legacy());
    registered = true;
    gateway = prepareSandboxRegistryClose();
    await expect(ensureSandboxWorkspaceForSession(params)).resolves.toBeDefined();
    expect(running).toBe(false);
    alternate.agents!.entries!.docker = { sandbox: { scope: "shared", backend: "docker" } };
    await expectSandboxWorkspaceRecovery(
      ensureSandboxWorkspaceForSession(params),
      /alternate-shared.*no matching registry owner/u,
    );
    dockerRuntime = false;
    await expect(ensureSandboxWorkspaceForSession(params)).resolves.toBeDefined();
    config.agents!.entries!.podman = { sandbox: { scope: "session", backend: "podman" } };
    setRuntimeConfigSnapshot(config);
    await expectSandboxWorkspaceRecovery(
      ensureSandboxWorkspaceForSession(params),
      /old-podman-shared.*no matching registry owner/u,
    );
    podmanRuntime = false;
    await expect(ensureSandboxWorkspaceForSession(params)).resolves.toBeDefined();
  } finally {
    await gateway.drain();
  }
});

it("ignores the implicit Docker default when every Gateway agent selects Podman", async () => {
  const defaults = config.agents!.defaults!.sandbox!;
  delete defaults.backend;
  defaults.mode = "off";
  config.agents!.entries = {
    main: { sandbox: { mode: "all", backend: "podman", scope: "shared" } },
  };
  setRuntimeConfigSnapshot(config);
  const alternate = structuredClone(config);
  alternate.agents!.defaults!.sandbox!.mode = "all";
  alternate.agents!.defaults!.sandbox!.docker!.containerPrefix = "alternate-";
  alternate.agents!.entries!.main!.sandbox = { scope: "session" };
  const original = vi.mocked(execContainer).getMockImplementation()!;
  vi.mocked(execContainer).mockImplementation(async (engine, args, options) => {
    if (engine.id === "podman") {
      return result(args[0] === "info" ? "false\tfalse\t\t5.0.0" : "");
    }
    return original(engine, args, options);
  });
  await expect(
    ensureSandboxWorkspaceForSession({
      config: alternate,
      sessionKey: "agent:main:private",
      workspaceDir,
    }),
  ).resolves.toBeDefined();
  expect(running).toBe(true);
});

it("checks the configured Podman shared name, including its engine suffix", async () => {
  config.agents!.defaults!.sandbox!.backend = "podman";
  const original = vi.mocked(execContainer).getMockImplementation()!;
  vi.mocked(execContainer).mockImplementation(async (engine, args, options) => {
    if (engine.id === "podman" && args[0] === "info") {
      return result("false\tfalse\t\t5.0.0");
    }
    if (engine.id === "podman" && args[0] === "ps") {
      return result(
        `${"b".repeat(64)}\told-browser-shared\tlegacy\n` +
          (listed ? `${id}\told-podman-shared\tlegacy\n` : ""),
      );
    }
    return original(engine, args, options);
  });
  await expectSandboxWorkspaceRecovery(prepare(), /old-podman-shared.*no matching registry owner/u);
  listed = false;
  await expect(prepare()).resolves.toBeDefined();
});

it("checks its own stream orphans on the selected Docker daemon", async () => {
  config.timeouts = { "sandbox.engine-command": 60_000 };
  setRuntimeConfigSnapshot(config);
  using timeout = vi.spyOn(AbortSignal, "timeout");
  const previous = { key: "docker:previous", globalArgs: ["--host", "unix:///tmp/previous.sock"] };
  await updateRegistry({ ...legacy(), backendTarget: previous, sessionKey: "agent:main:private" });
  const scope = createSandboxPersistentExecStore().custodyScope;
  const privateId = "7".repeat(64);
  const otherOwnedId = "8".repeat(64);
  let failInspection = false;
  let failRefresh = false;
  let changeAfterInspection = false;
  let inspectedLast = false;
  let inventoryCount = 0;
  const original = vi.mocked(execContainer).getMockImplementation()!;
  vi.mocked(execContainer).mockImplementation(async (engine, args, options) => {
    if (engine.globalArgs?.[1] === previous.globalArgs[1]) {
      throw new Error("former engine unavailable");
    }
    if (args[0] === "info" && changeAfterInspection && inspectedLast) {
      return result("replacement-daemon");
    }
    if (args[0] === "ps" && args.includes("label=openclaw.sessionKey=shared")) {
      expect(args.join(" ")).toContain("openclaw.streamStore");
      if (failRefresh && ++inventoryCount > 1) {
        throw new Error("Docker inventory refresh unavailable");
      }
      return result(
        `${"c".repeat(64)}\tother-stream\tlegacy\t${"f".repeat(64)}\t${"d".repeat(64)}\n` +
          (failRefresh ? `${"9".repeat(64)}\told-browser-shared\tlegacy\n` : "") +
          (listed
            ? `${id}\towned-stream\tlegacy\t${scope}\t${"e".repeat(64)}\n` +
              `${otherOwnedId}\tsecond-owned-stream\tlegacy\t${scope}\t${"e".repeat(64)}\n`
            : ""),
      );
    }
    if (args[0] === "ps" && args.includes(`label=openclaw.streamStore=${scope}`)) {
      return result(`${privateId}\n${id}\n`);
    }
    if (args[0] === "inspect" && args.at(-1) === privateId) {
      throw new Error("unrelated private stream inspection failed");
    }
    if (
      args[0] === "inspect" &&
      args[2] === "{{json .}}" &&
      (args.at(-1) === id || args.at(-1) === otherOwnedId)
    ) {
      if (failInspection) {
        throw new Error("stream inspection unavailable");
      }
      inspectedLast = args.at(-1) === otherOwnedId;
      return { stdout: "", stderr: `No such container: ${args.at(-1)}`, code: 1 };
    }
    return original(engine, args, options);
  });
  await expectSandboxWorkspaceRecovery(
    prepare(),
    /owned-stream.*no matching registry owner.*Until recovery finishes, an older sandbox/su,
  );
  const calls = vi.mocked(execContainer).mock.calls;
  expect(calls.some(([, args]) => args[0] === "inspect" && args.at(-1) === id)).toBe(true);
  expect(calls.some(([, args]) => args.includes(privateId))).toBe(false);
  expect(calls.some(([, args]) => args.includes(`label=openclaw.streamStore=${scope}`))).toBe(
    false,
  );
  expect(timeout).not.toHaveBeenCalledWith(30_000);
  failRefresh = true;
  const failedRefresh = await expectSandboxWorkspaceRecovery(
    prepare(),
    /Could not check the selected Docker daemon/u,
  );
  const message = administratorMessage(failedRefresh);
  expect(message).toContain("Docker inventory refresh unavailable");
  expect(message).toContain(
    `old-browser-shared (${"9".repeat(64)}) has no matching registry owner`,
  );
  expect(message).toContain(`owned-stream (${id}) was found without a matching registry owner`);
  expect(message).toContain(
    `second-owned-stream (${otherOwnedId}) was found without a matching registry owner`,
  );
  expect(message.split("Until recovery finishes, an older sandbox")).toHaveLength(2);
  expect(message).not.toContain("other-stream");
  changeAfterInspection = true;
  inspectedLast = false;
  inventoryCount = 0;
  const changed = await expectSandboxWorkspaceRecovery(prepare(), /daemon changed/u);
  expect(administratorMessage(changed)).toContain(
    `old-browser-shared (${"9".repeat(64)}) was found without a matching registry owner`,
  );
  changeAfterInspection = false;
  failRefresh = false;
  await updateBrowserRegistry({ ...legacy(), containerName: "old-browser-shared", cdpPort: 0 });
  failInspection = true;
  await expectSandboxWorkspaceRecovery(
    prepare(),
    /stream inspection unavailable.*owned-stream.*no matching registry owner.*second-owned-stream.*no matching registry owner/su,
  );
  failRefresh = true;
  inventoryCount = 0;
  const failedCleanupAndRefresh = await expectSandboxWorkspaceRecovery(
    prepare(),
    /stream inspection unavailable.*Docker inventory refresh unavailable/su,
  );
  const uncertain = administratorMessage(failedCleanupAndRefresh);
  expect(uncertain).toContain(`owned-stream (${id}) was found without a matching registry owner`);
  expect(uncertain).not.toContain(`owned-stream (${id}) needs recovery`);
  failRefresh = false;
  await removeBrowserRegistryEntry("old-browser-shared");
  listed = false;
  await expect(prepare()).resolves.toBeDefined();
});

it("retains a stream of a registered parent after the database identity changes", async () => {
  config.agents!.defaults!.sandbox!.prune = { idleHours: 1, maxAgeDays: 0 };
  await updateRegistry(legacy());
  const original = vi.mocked(execContainer).getMockImplementation()!;
  let stream = true;
  vi.mocked(execContainer).mockImplementation(async (engine, args, options) => {
    if (args[0] === "rm" && args.at(-1) === name) {
      listed = false;
      return result();
    }
    const response = await original(engine, args, options);
    if (stream && args[0] === "ps" && args.includes("label=openclaw.sessionKey=shared")) {
      expect(args.join(" ")).toContain("openclaw.persistentExecParentId");
      response.stdout += `${"b".repeat(64)}\trestored-stream\tlegacy\t${"f".repeat(64)}\t${id}\n`;
    }
    return response;
  });
  await expectSandboxWorkspaceRecovery(prepare(), /restored-stream.*no matching registry owner/u);
  expect(running).toBe(false);
  await prune.runSandboxPrune(() => {}, {});
  expect(await readRegistryEntry(name)).toMatchObject(legacy());
  await expect(removeSandboxContainer(name)).rejects.toThrow(
    /restored-stream.*still depends on this registration/u,
  );
  await expectSandboxWorkspaceRecovery(prepare(), /restored-stream.*no matching registry owner/u);
  stream = false;
  await expect(prepare()).resolves.toBeDefined();
  await prune.runSandboxPrune(() => {}, {});
  expect(await readRegistryEntry(name)).toBeNull();
});

it.each([
  "present",
  "missing",
  "browser",
  "cleanup failure",
  "partial cleanup",
  "first cleanup failure",
  "first inspection failure",
  "foreign child",
  "daemon change",
  "other registered parent",
  "other registered parent via TCP",
  "workspace settlement",
] as const)(
  "retires previous shared stream orphans before releasing original Docker custody (%s)",
  async (scenario) => {
    const browser = scenario === "browser";
    const remote = scenario === "other registered parent via TCP";
    if (browser) {
      await updateBrowserRegistry({ ...legacy(), cdpPort: 0 });
    } else {
      await updateRegistry(remote ? { ...legacy(), backendTarget: undefined } : legacy());
    }
    const store = createSandboxPersistentExecStore();
    const scope = store.custodyScope;
    const childId = "b".repeat(64);
    const attempt = "00000000-0000-4000-8000-000000000001";
    const childName = `openclaw-stream-${attempt}`;
    const otherParent = "c".repeat(64);
    const otherChild = "d".repeat(64);
    const otherAttempt = "00000000-0000-4000-8000-000000000002";
    const otherName = "other-registered-shared";
    const other = scenario === "other registered parent" || remote;
    const firstBlocked =
      scenario === "first cleanup failure" || scenario === "first inspection failure";
    const daemonChange = scenario === "daemon change";
    const partial = scenario === "partial cleanup" || firstBlocked || daemonChange;
    if (other) {
      await updateRegistry({ ...legacy(), containerName: otherName });
      const reservation = await store.reserve(
        {
          ownerKey: "cron:fixture:other",
          sourceIdentity: "other",
          attemptId: otherAttempt,
          backendId: "docker",
          backendTarget: { kind: "docker", endpoint: target.globalArgs[1], daemonId: "original" },
          containerId: otherParent,
          containerName: otherName,
          containerStartedAt: "2026-01-01T00:00:00.000Z",
        },
        () => {},
      );
      expect(reservation.ok).toBe(true);
    }
    const alternate = "unix:///tmp/alternate-shared-test.sock";
    const tcp = "tcp://docker.test:2375";
    vi.stubEnv("DOCKER_HOST", remote ? tcp : browser ? target.globalArgs[1] : alternate);
    vi.spyOn(localStateOwner, "runWithLocalStateOwner").mockImplementation(async ({ runLocal }) =>
      runLocal({
        config,
        env: process.env,
        signal: new AbortController().signal,
        assertCurrent() {},
      }),
    );
    let childRunning = !remote;
    let secondRunning = partial;
    let refuseSecond = partial && !firstBlocked && !daemonChange;
    let refuseRemoval = scenario === "cleanup failure" || scenario === "first cleanup failure";
    let failInspection = scenario === "first inspection failure";
    let failRefresh = false;
    let foreignChild = scenario === "foreign child" || remote;
    let changeDaemon = daemonChange;
    let failAfterInventory = false;
    let inventorySeen = false;
    listed = scenario !== "missing";
    const removed: string[] = [];
    const original = vi.mocked(execContainer).getMockImplementation()!;
    vi.mocked(execContainer).mockImplementation(async (engine, args, options) => {
      options?.assertCurrent?.();
      const originalEngine =
        engine.globalArgs?.[1] === target.globalArgs[1] || engine.globalArgs?.[1] === tcp;
      if (args[0] === "info") {
        if (originalEngine && failAfterInventory && inventorySeen) {
          return result("replacement-daemon");
        }
        if (originalEngine && changeDaemon && removed.length) {
          changeDaemon = false;
          return result("replacement-daemon");
        }
        return result(originalEngine ? "original" : "alternate");
      }
      if (args[0] === "ps" && args.includes("label=openclaw.sessionKey=shared")) {
        if (!originalEngine) {
          return result();
        }
        inventorySeen = true;
        if (failRefresh && removed.length) {
          throw new Error("Docker inventory refresh unavailable");
        }
        const rows = [
          listed && `${id}\t${name}\t${hash}`,
          childRunning && `${childId}\t${childName}\tlegacy\t${scope}\t${id}`,
          other && `${otherParent}\t${otherName}\t${hash}`,
          (other || secondRunning) &&
            `${otherChild}\topenclaw-stream-${otherAttempt}\tlegacy\t${scope}\t${other ? otherParent : id}`,
          `${"e".repeat(64)}\tforeign-stream\tlegacy\t${"f".repeat(64)}\t${foreignChild ? id : "0".repeat(64)}`,
        ];
        return result(rows.filter(Boolean).join("\n"));
      }
      const inspected = args.at(-1);
      if (
        scenario === "workspace settlement" &&
        args[0] === "inspect" &&
        args[2] === "{{.Id}} {{.State.Running}} {{.State.Paused}}" &&
        inspected === name
      ) {
        return result(`${id} false false`);
      }
      if (args[0] === "inspect" && (inspected === childId || inspected === otherChild)) {
        if (failInspection && inspected === childId) {
          throw new Error("Stream inspection failed");
        }
        if (
          (inspected === childId && !childRunning) ||
          (inspected === otherChild && !other && !secondRunning)
        ) {
          return { code: 1, stdout: "", stderr: `No such container: ${inspected}` };
        }
        const selectedAttempt = inspected === childId ? attempt : otherAttempt;
        return result(
          JSON.stringify({
            Id: inspected,
            Name: `/openclaw-stream-${selectedAttempt}`,
            Config: {
              Labels: {
                "openclaw.persistentExecAttempt": selectedAttempt,
                "openclaw.persistentExecParentId":
                  inspected === childId || partial ? id : otherParent,
                "openclaw.streamStore": scope,
              },
            },
            State: { Status: "running", StartedAt: "2026-01-01T00:00:00.000Z", ExitCode: 0 },
          }),
        );
      }
      if (args[0] === "rm") {
        expect(originalEngine).toBe(true);
        removed.push(inspected!);
        if (inspected === id) {
          listed = false;
        } else if (inspected === childId) {
          childRunning = refuseRemoval;
        } else if (partial && inspected === otherChild) {
          secondRunning = refuseSecond;
        } else {
          throw new Error("Unexpected container removal");
        }
        return result();
      }
      return original(engine, args, options);
    });
    const run = async () => {
      const runtime = { log: vi.fn(), error: vi.fn(), exit: vi.fn() };
      if (scenario === "workspace settlement") {
        const custody = await quiesceLocalWorkspace({
          workspaceDir: root,
          retained: [],
          persist: () => {},
          assertCurrent: () => {},
        });
        await custody.retire();
        return runtime;
      }
      await sandboxRecreateCommand(
        {
          all: false,
          browser,
          force: true,
          runtime: name,
          ...(browser || remote ? { originalDockerDaemon: "original" } : {}),
        },
        runtime,
      );
      return runtime;
    };
    const failedNotice = async () => {
      const failed = await run();
      expect(failed.exit).toHaveBeenCalledWith(1);
      return failed.error.mock.calls.flat().join("\n");
    };
    if (remote) {
      const notice = await failedNotice();
      expect
        .soft(notice)
        .toContain(`foreign-stream (${"e".repeat(64)}) still depends on this registration`);
      expect.soft(notice).not.toContain(otherChild);
      expect(removed).toEqual([]);
      const entry = await readRegistryEntry(name);
      expect(entry).toMatchObject({ containerName: name });
      expect(entry?.runtimeState).toBeUndefined();
      foreignChild = false;
    }
    if (foreignChild) {
      failAfterInventory = true;
      const changed = await failedNotice();
      expect(removed).toEqual([]);
      expect(changed).toMatch(/daemon changed/u);
      expect
        .soft(changed)
        .toContain(`${childName} (${childId}) was found without a matching registry owner`);
      expect
        .soft(changed)
        .toContain(
          `foreign-stream (${"e".repeat(64)}) was found without a matching registry owner`,
        );
      failAfterInventory = false;
      failRefresh = true;
      const failure = await expectSandboxWorkspaceRecovery(
        prepare(),
        /Docker inventory refresh unavailable/u,
      );
      expect(removed).toEqual([childId]);
      expect
        .soft(administratorMessage(failure))
        .toContain(
          `foreign-stream (${"e".repeat(64)}) was found without a matching registry owner`,
        );
      for (const unavailable of [false, true]) {
        childRunning = true;
        failRefresh = unavailable;
        removed.length = 0;
        const notice = await failedNotice();
        expect(removed).toEqual([childId]);
        expect(notice).toContain("foreign-stream");
        if (unavailable) {
          expect(notice).toContain("Docker inventory refresh unavailable");
          expect(notice).toContain(childName);
        } else {
          expect(notice).toContain("still depends on this registration");
          expect(notice).not.toContain(childName);
        }
        const entry = await readRegistryEntry(name);
        expect(entry).toMatchObject(legacy());
        expect(entry?.runtimeState).toBeUndefined();
      }
      failRefresh = false;
      foreignChild = false;
      removed.length = 0;
    }
    if (daemonChange) {
      const failure = await expectSandboxWorkspaceRecovery(prepare(), /daemon changed/u);
      const expectRecheck = (notice: string) => {
        expect(removed).toEqual([childId]);
        for (const [streamName, streamId] of [
          [childName, childId],
          [`openclaw-stream-${otherAttempt}`, otherChild],
        ]) {
          expect(notice).toContain(
            `${streamName} (${streamId}) was found without a matching registry owner`,
          );
        }
        expect(secondRunning).toBe(true);
      };
      expectRecheck(administratorMessage(failure));
      childRunning = true;
      changeDaemon = true;
      removed.length = 0;
      const notice = await failedNotice();
      expect(notice).toMatch(/daemon changed/u);
      expectRecheck(notice);
      expect(await readRegistryEntry(name)).toMatchObject({ containerName: name });
      removed.length = 0;
    } else if (partial) {
      const secondName = `openclaw-stream-${otherAttempt}`;
      const blocked = firstBlocked
        ? { name: childName, id: childId }
        : { name: secondName, id: otherChild };
      const cleared = firstBlocked
        ? { name: secondName, id: otherChild }
        : { name: childName, id: childId };
      const attempted = failInspection ? [otherChild] : [childId, otherChild];
      const detail = failInspection
        ? /Stream inspection failed/u
        : /Original Docker stream container still exists/u;
      const failure = await expectSandboxWorkspaceRecovery(prepare(), detail);
      const message = administratorMessage(failure);
      expect(removed).toEqual(attempted);
      expect(message).toContain(`${blocked.name} (${blocked.id}) has no matching registry owner`);
      expect(message).not.toContain(cleared.name);
      expect(message).not.toContain(cleared.id);
      expect(childRunning).toBe(firstBlocked);
      expect(secondRunning).toBe(!firstBlocked);
      for (const unavailable of [false, true]) {
        childRunning = true;
        secondRunning = true;
        failRefresh = unavailable;
        removed.length = 0;
        const notice = await failedNotice();
        expect(notice).toMatch(detail);
        expect(removed).toEqual(attempted);
        if (unavailable) {
          expect(notice).toContain("Docker inventory refresh unavailable");
          for (const stream of [blocked, cleared]) {
            expect(notice).toContain(
              `${stream.name} (${stream.id}) was found without a matching registry owner`,
            );
          }
        } else {
          expect(notice).toContain(
            `${blocked.name} (${blocked.id}) still depends on this registration`,
          );
          expect(notice).not.toContain(cleared.name);
          expect(notice).not.toContain(cleared.id);
        }
        expect(await readRegistryEntry(name)).toMatchObject({ containerName: name });
      }
      failRefresh = false;
      failInspection = false;
      refuseRemoval = false;
      refuseSecond = false;
      removed.length = 0;
    }
    if (refuseRemoval) {
      expect(await failedNotice()).toContain(childName);
      expect(removed).toEqual([childId]);
      expect(await readRegistryEntry(name)).toMatchObject({ containerName: name });
      refuseRemoval = false;
      removed.length = 0;
    }
    const runtime = await run();
    expect(runtime.error.mock.calls).toEqual([]);
    expect(runtime.exit).not.toHaveBeenCalledWith(1);
    expect(removed).toEqual(
      scenario === "missing"
        ? [childId]
        : scenario === "foreign child" || remote
          ? [id]
          : [partial && !firstBlocked ? otherChild : childId, id],
    );
    expect(childRunning).toBe(false);
    if (browser) {
      expect((await readBrowserRegistry()).entries).toEqual([]);
    } else {
      expect(await readRegistryEntry(name)).toBeNull();
    }
    if (other) {
      expect(await readRegistryEntry(otherName)).toMatchObject({ containerName: otherName });
      expect(await store.list()).toHaveLength(1);
    } else {
      vi.stubEnv("DOCKER_HOST", alternate);
      await expect(prepare()).resolves.toBeDefined();
    }
  },
);

it.each([false, true])(
  "lists every known unpinned runtime through one recovery notice (other failure %s)",
  async (otherFailure) => {
    await updateRegistry({ ...legacy(), backendTarget: undefined });
    await updateBrowserRegistry({ ...legacy(), containerName: "old-browser-shared", cdpPort: 0 });
    if (otherFailure) {
      await updateRegistry({
        ...legacy(),
        containerName: "previous-podman",
        backendId: "podman",
        backendTarget: undefined,
      });
    }
    const detail =
      /Shared sandbox recovery is required\.\n\nUntil recovery finishes, an older sandbox may still be able to read files created in agent and session workspaces\.\n\nStop the Gateway\..*\n\nRun the matching commands below\.\n• openclaw sandbox recreate --runtime old-shared --original-docker-daemon <id>\n• openclaw sandbox recreate --runtime old-browser-shared --browser --original-docker-daemon <id>/u;
    const error = await expectSandboxWorkspaceRecovery(prepare(), detail);
    if (otherFailure) {
      expect(error).toMatchObject({
        administratorError: expect.objectContaining({
          message: expect.stringContaining("previous-podman"),
        }),
      });
      expect(error).not.toMatchObject({
        administratorError: expect.objectContaining({
          message: expect.stringMatching(/Until recovery finishes.*Until recovery finishes/su),
        }),
      });
    }
  },
);

it("keeps a replacement container and its registration during named recovery", async () => {
  config.timeouts = { "sandbox.engine-command": 60_000, "sandbox.runtime-removal": 180_000 };
  setRuntimeConfigSnapshot(config);
  using timeout = vi.spyOn(AbortSignal, "timeout");
  await updateRegistry(legacy());
  vi.spyOn(localStateOwner, "runWithLocalStateOwner").mockImplementation(async ({ runLocal }) =>
    runLocal({
      config,
      env: process.env,
      signal: new AbortController().signal,
      assertCurrent() {},
    }),
  );
  const original = vi.mocked(execContainer).getMockImplementation()!;
  const removed: string[] = [];
  vi.mocked(execContainer).mockImplementation(async (engine, args, options) => {
    if (args[0] === "rm") {
      removed.push(args.at(-1)!);
      return result();
    }
    if (args[0] === "inspect" && args.at(-1) === name) {
      if (args[2] === "{{.Id}}" && removed.length) {
        return result("b".repeat(64));
      }
      if (args[2] === "{{.Config.Image}}") {
        return result("image");
      }
      return original(engine, [...args.slice(0, -1), id], options);
    }
    return original(engine, args, options);
  });
  const runtime = { log: vi.fn(), error: vi.fn(), exit: vi.fn() };
  await sandboxRecreateCommand({ all: false, browser: false, force: true, runtime: name }, runtime);
  expect(runtime.log).toHaveBeenCalledWith(`  - ${name} [docker] (registered)`);
  expect(removed).toEqual([id]);
  expect(
    vi
      .mocked(execContainer)
      .mock.calls.filter(([, args, options]) => args[0] === "inspect" && !options?.signal)
      .map(([, args]) => args),
  ).toEqual([]);
  expect(timeout).toHaveBeenCalledWith(60_000);
  expect(timeout).toHaveBeenCalledWith(180_000);
  expect(timeout).not.toHaveBeenCalledWith(30_000);
  expect(timeout).not.toHaveBeenCalledWith(120_000);
  expect(runtime.exit).toHaveBeenCalledWith(1);
  expect(await readRegistryEntry(name)).toMatchObject({ containerName: name, configHash: hash });
});

it.each([
  ["browser", "previous"],
  ["container", "previous"],
  ["browser", "current"],
  ["container", "current"],
] as const)(
  "requires explicit original Docker confirmation to recover an unpinned %s (%s)",
  async (kind, generation) => {
    if (generation === "current") {
      hash = `${SHARED_SANDBOX_CONFIG_HASH_PREFIX}current`;
    }
    const entry = { ...legacy(), configHash: hash, backendTarget: undefined };
    if (kind === "browser") {
      await updateBrowserRegistry({ ...entry, cdpPort: 0 });
    } else {
      await updateRegistry(entry);
    }
    const remove = kind === "browser" ? removeSandboxBrowserContainer : removeSandboxContainer;
    const registered = async () =>
      kind === "browser"
        ? (await readBrowserRegistry()).entries.some(
            (candidate) => candidate.containerName === name,
          )
        : Boolean(await readRegistryEntry(name));
    const original = vi.mocked(execContainer).getMockImplementation()!;
    const removed: string[] = [];
    vi.mocked(execContainer).mockImplementation(async (engine, args, options) => {
      if (args[0] === "rm") {
        removed.push(args.at(-1)!);
        listed = false;
        return result();
      }
      return original(engine, args, options);
    });
    if (generation === "previous") {
      await expectSandboxWorkspaceRecovery(prepare(), /--original-docker-daemon <id>/u);
      expect({ running, restart }).toEqual({ running: true, restart: "always" });
      await expect(remove(name)).rejects.toThrow(/--original-docker-daemon <id>/u);
    } else {
      await expect(prepare()).resolves.toBeDefined();
    }
    const missingConfirmation = remove(name, undefined, {});
    await expect(missingConfirmation).rejects.toThrow(/--original-docker-daemon <id>/u);
    if (generation === "current") {
      await expect(missingConfirmation).rejects.not.toThrow(/Until recovery finishes/u);
    } else {
      await expect(missingConfirmation).rejects.toThrow(/Until recovery finishes/u);
    }
    await expect(remove(name, undefined, { originalDockerDaemon: "different" })).rejects.toThrow(
      /does not match --original-docker-daemon/u,
    );
    expect(removed).toEqual([]);
    expect(await registered()).toBe(true);
    if (kind === "container") {
      listed = false;
    }
    await remove(name, undefined, { originalDockerDaemon: "original" });
    expect(removed).toEqual(kind === "browser" ? [id] : []);
    expect(await registered()).toBe(false);
    await expect(prepare()).resolves.toBeDefined();
  },
);

it("requires recovery when the original registered shared Podman runtime is missing", async () => {
  listed = false;
  config.agents!.entries = { main: {}, shared: { sandbox: { scope: "shared" } } };
  setRuntimeConfigSnapshot(config);
  const originalStore = path.join(state.root, "original store");
  const alternateStore = path.join(state.root, "alternate store");
  let activeStore = alternateStore;
  let changeAfterLookup = false;
  let sdkOnlyLegacy = true;
  let currentNamesake = false;
  const removed: string[] = [];
  const original = vi.mocked(execContainer).getMockImplementation()!;
  vi.mocked(execContainer).mockImplementation(async (engine, args, options) => {
    if (engine.id === "podman" && args[2] === "{{json .Store.GraphRoot}}") {
      expect(options?.signal).toBeDefined();
      return result(JSON.stringify(activeStore));
    }
    if (changeAfterLookup && engine.id === "podman" && args[0] === "ps") {
      activeStore = alternateStore;
    }
    if (sdkOnlyLegacy && engine.id === "podman" && args[0] === "ps") {
      return result(`${"b".repeat(64)}\talternate-podman-shared\tlegacy\n`);
    }
    if (currentNamesake && engine.id === "podman" && args[0] === "ps") {
      return result(`${"c".repeat(64)}\t${name}\t${SHARED_SANDBOX_CONFIG_HASH_PREFIX}current\n`);
    }
    if (engine.id === "podman" && args[0] === "rm") {
      removed.push(args.at(-1)!);
      listed = false;
      return result();
    }
    return original(engine, args, options);
  });
  await prepareSandboxWorkspaceAdmission(
    resolveSandboxWorkspaceAdmissionConfig(config, "docker"),
    () => {},
  );
  await updateRegistry({
    ...legacy(),
    backendId: "podman",
    backendTarget: { key: "local", globalArgs: [] },
  });
  const alternate = structuredClone(config);
  alternate.agents!.defaults!.sandbox!.backend = "podman";
  alternate.agents!.defaults!.sandbox!.docker!.containerPrefix = "alternate-";
  await expectSandboxWorkspaceRecovery(
    ensureSandboxWorkspaceForSession({
      config: alternate,
      sessionKey: "agent:main:private",
      workspaceDir,
    }),
    /old-shared needs recovery.*--original-podman-store <path>/su,
  );
  sdkOnlyLegacy = false;
  currentNamesake = true;
  vi.mocked(execContainer).mockClear();
  await expectSandboxWorkspaceRecovery(prepare(), /--original-podman-store <path>.*name/su);
  await expect(
    removeSandboxContainer(name, undefined, { originalPodmanStore: alternateStore }),
  ).rejects.toThrow(/name conflict/u);
  expect(await readRegistryEntry(name)).toMatchObject({ configHash: "legacy-config" });
  const operations = vi.mocked(execContainer).mock.calls.map(([, args]) => args[0]);
  expect(operations).not.toContain("stop");
  expect(operations).not.toContain("rm");
  currentNamesake = false;
  await expectSandboxWorkspaceRecovery(prepare(), /--original-podman-store <path>/u);
  await expectSandboxWorkspaceRecovery(
    prepare("agent:shared:chat"),
    /old-shared needs recovery\.\n\nUntil recovery finishes, an older sandbox may still be able to read files created in agent and session workspaces\.\n\nStop the Gateway and restore the original engine.*\nopenclaw sandbox recreate --runtime old-shared --original-podman-store <path>\n\nCheck the original Podman account and storage configuration/su,
  );
  await expect(removeSandboxContainer(name)).rejects.toThrow(/--original-podman-store/u);
  await expect(removeSandboxContainer(name, undefined, {})).rejects.toThrow(
    /original Podman.*stor/iu,
  );
  const confirm = () =>
    removeSandboxContainer(name, undefined, { originalPodmanStore: originalStore });
  await expect(confirm()).rejects.toThrow(/does not match --original-podman-store/u);
  activeStore = originalStore;
  changeAfterLookup = true;
  await expect(confirm()).rejects.toThrow(/does not match --original-podman-store/u);
  expect(await readRegistryEntry(name)).toMatchObject({ containerName: name });
  expect(await fs.readdir(root)).toEqual([]);
  changeAfterLookup = false;
  activeStore = originalStore;
  listed = true;
  await expect(confirm()).rejects.toThrow(/runtime is present/u);
  expect(removed).toEqual([]);
  expect(await readRegistryEntry(name)).toMatchObject({ containerName: name });
  listed = false;
  await confirm();
  expect(await readRegistryEntry(name)).toBeNull();
  await expect(prepare()).resolves.toBeDefined();
});

it.each([
  ["docker", "configured"],
  ["docker", "previous"],
  ["podman", "previous"],
] as const)(
  "names the registered runtime when its %s engine (%s) cannot be reached",
  async (backend, selection) => {
    const previous =
      selection === "configured"
        ? target
        : {
            key: backend === "docker" ? "docker:previous" : "socket:previous",
            globalArgs: [backend === "docker" ? "--host" : "--url", "unix:///tmp/previous.sock"],
          };
    await updateRegistry({ ...legacy(), backendId: backend, backendTarget: previous });
    running = false;
    restart = "no";
    let reachable = false;
    const original = vi.mocked(execContainer).getMockImplementation()!;
    vi.mocked(execContainer).mockImplementation(async (engine, args, options) => {
      if (engine.globalArgs?.[1] === previous.globalArgs[1]) {
        if (!reachable) {
          throw new Error("connection refused");
        }
        if (backend === "docker" && selection === "previous" && args[0] === "info") {
          return result("previous");
        }
      } else if (args[0] === "ps") {
        return result();
      }
      return original(engine, args, options);
    });
    const error = await expectSandboxWorkspaceRecovery(
      prepare(),
      /old-shared.*original (?:Docker|Podman).*connection refused.*Until recovery finishes, an older sandbox/su,
    );
    const detail = administratorMessage(error);
    expect(detail.split("connection refused")).toHaveLength(2);
    if (selection === "configured") {
      expect(detail).toContain("selected Docker daemon");
    }
    expect(await fs.readdir(root)).toEqual([]);
    reachable = true;
    await expect(prepare()).resolves.toBeDefined();
  },
);

it.each(["discovery", "inventory"] as const)(
  "reports the selected Docker %s timeout when the original daemon retires its runtime",
  async (stage) => {
    await updateRegistry(legacy());
    const unavailable = "unix:///tmp/selected-unavailable.sock";
    vi.stubEnv("DOCKER_HOST", unavailable);
    const original = vi.mocked(execContainer).getMockImplementation()!;
    vi.mocked(execContainer).mockImplementation(async (engine, args, options) => {
      if (engine.globalArgs?.[1] === unavailable) {
        if (stage === "discovery" || args[0] === "ps") {
          throw createAbortError("Aborted");
        }
        return result("selected");
      }
      return original(engine, args, options);
    });
    const error = await expectSandboxWorkspaceRecovery(prepare(), /selected Docker daemon/u);
    const detail = administratorMessage(error);
    expect(detail.split("Aborted")).toHaveLength(2);
    expect(detail).not.toMatch(/old-shared|original Docker daemon|Until recovery finishes/u);
    expect({ running, restart }).toEqual({ running: false, restart: "no" });
    vi.stubEnv("DOCKER_HOST", target.globalArgs[1]);
    await expect(prepare()).resolves.toBeDefined();
  },
);

it.each([false, true])(
  "checks a previous Podman target without changing its runtime (running=%s)",
  async (isRunning) => {
    const previous = { key: "socket:previous", globalArgs: ["--url", "unix:///tmp/previous.sock"] };
    await updateRegistry({ ...legacy(), backendId: "podman", backendTarget: previous });
    running = isRunning;
    restart = "no";
    const original = vi.mocked(execContainer).getMockImplementation()!;
    vi.mocked(execContainer).mockImplementation(async (engine, args, options) => {
      if (engine.id === "docker" && args[0] === "ps") {
        return result();
      }
      return original(engine, args, options);
    });
    if (isRunning) {
      await expectSandboxWorkspaceRecovery(prepare(), /active Podman connection changed/u);
    } else {
      await expect(prepare()).resolves.toBeDefined();
    }
    expect(
      vi
        .mocked(execContainer)
        .mock.calls.filter(([, args]) => ["update", "unpause", "stop"].includes(args[0] ?? "")),
    ).toHaveLength(0);
  },
);

it("admits work after engine cleanup removes current shared containers and browsers", async () => {
  listed = false;
  const current = {
    ...legacy(),
    backendTarget: undefined,
    configHash: `${SHARED_SANDBOX_CONFIG_HASH_PREFIX}current`,
  };
  await updateRegistry(current);
  await updateBrowserRegistry({ ...current, containerName: "shared-browser", cdpPort: 0 });
  await expect(prepare()).resolves.toBeDefined();
});

it("keeps current shared runtimes running", async () => {
  hash = `${SHARED_SANDBOX_CONFIG_HASH_PREFIX}current`;
  await updateRegistry({ ...legacy(), configHash: hash });
  await expect(prepare()).resolves.toBeDefined();
  expect(running).toBe(true);
});

it("checks a current registry owner against a previous runtime on the selected engine", async () => {
  await updateRegistry({ ...legacy(), configHash: `${SHARED_SANDBOX_CONFIG_HASH_PREFIX}current` });
  await expectSandboxWorkspaceRecovery(prepare(), /old-shared needs recovery.*does not match/su);
  expect(running).toBe(true);
});

it.each(["browser", "container"] as const)(
  "checks a restored Docker %s on a recorded engine when Podman is selected",
  async (kind) => {
    config.agents!.defaults!.sandbox!.backend = "podman";
    await updateRegistry(legacy());
    const current = {
      ...legacy(),
      backendTarget: undefined,
      containerName: "former-prefix-shared",
      configHash: `${SHARED_SANDBOX_CONFIG_HASH_PREFIX}current`,
    };
    if (kind === "browser") {
      await updateBrowserRegistry({ ...current, cdpPort: 0 });
    } else {
      await updateRegistry(current);
    }
    const restoredId = "b".repeat(64);
    let restored = true;
    const original = vi.mocked(execContainer).getMockImplementation()!;
    vi.mocked(execContainer).mockImplementation(async (engine, args, options) => {
      if (engine.id === "podman") {
        return result(args[0] === "info" ? "false\tfalse\t\t5.0.0" : "");
      }
      const response = await original(engine, args, options);
      if (args[0] === "ps" && restored) {
        response.stdout += `${restoredId}\t${current.containerName}\tprevious\n`;
      }
      return response;
    });
    await expectSandboxWorkspaceRecovery(prepare(), /former-prefix-shared.*does not match/su);
    expect(running).toBe(false);
    expect(
      vi
        .mocked(execContainer)
        .mock.calls.some(
          ([, args]) =>
            ["update", "unpause", "stop"].includes(args[0] ?? "") && args.includes(restoredId),
        ),
    ).toBe(false);
    restored = false;
    await expect(prepare()).resolves.toBeDefined();
  },
);

it.each(["browser", "container"] as const)(
  "keeps an unpinned previous shared %s when an unrecorded daemon has matching labels",
  async (kind) => {
    const unpinned = { ...legacy(), backendTarget: undefined };
    if (kind === "browser") {
      await updateBrowserRegistry({ ...unpinned, cdpPort: 0 });
    } else {
      await updateRegistry(unpinned);
    }
    vi.stubEnv("DOCKER_HOST", "unix:///tmp/other-shared-test.sock");
    const original = vi.mocked(execContainer).getMockImplementation()!;
    vi.mocked(execContainer).mockImplementation(async (engine, args, options) => {
      if (args[0] === "info") {
        return result("other");
      }
      if (args[0] === "update") {
        restart = "no";
        return result();
      }
      if (args[0] === "stop") {
        running = false;
        return result();
      }
      return original(engine, args, options);
    });
    await expectSandboxWorkspaceRecovery(prepare(), /--original-docker-daemon <id>/u);
    expect({ running, restart }).toEqual({ running: true, restart: "always" });
  },
);

it.each(["browser", "container"] as const)(
  "holds private work while a missing previous shared %s awaits original-daemon confirmation",
  async (kind) => {
    listed = false;
    config.agents!.entries = { main: {}, shared: { sandbox: { scope: "shared" } } };
    const unpinned = { ...legacy(), backendTarget: undefined };
    if (kind === "browser") {
      await updateBrowserRegistry({ ...unpinned, cdpPort: 0 });
    } else {
      await updateRegistry(unpinned);
    }
    const expectSharedRecovery = () =>
      expectSandboxWorkspaceRecovery(
        prepare("agent:shared:chat"),
        /--original-docker-daemon <id>/u,
      );
    await expectSharedRecovery();
    await expectSandboxWorkspaceRecovery(prepare(), /--original-docker-daemon <id>/u);
    expect(await fs.readdir(root)).toEqual([]);
    await expectSharedRecovery();
    await prune.runSandboxPrune(() => {}, {});
    if (kind === "browser") {
      expect((await readBrowserRegistry()).entries).toMatchObject([{ containerName: name }]);
    } else {
      expect(await readRegistryEntry(name)).toMatchObject({ containerName: name });
    }
    listed = true;
    await expectSharedRecovery();
    await expectSandboxWorkspaceRecovery(prepare(), /--original-docker-daemon <id>/u);
  },
);

it("holds an unpinned previous registration when the selected daemon has a current runtime", async () => {
  await updateRegistry({ ...legacy(), backendTarget: undefined });
  hash = `${SHARED_SANDBOX_CONFIG_HASH_PREFIX}current`;
  await expectSandboxWorkspaceRecovery(prepare(), /--original-docker-daemon <id>/u);
  expect(await readRegistryEntry(name)).toMatchObject({ configHash: "legacy-config" });
});

it("retires a recorded runtime independently of a previous browser with no recorded daemon", async () => {
  config.agents!.defaults!.sandbox!.backend = "podman";
  config.agents!.entries = { main: {}, shared: { sandbox: { scope: "shared" } } };
  await updateRegistry(legacy());
  await updateBrowserRegistry({ ...legacy(), containerName: "old-browser-shared", cdpPort: 0 });
  vi.stubEnv("DOCKER_HOST", "unix:///tmp/other-shared-test.sock");
  const scope = createSandboxPersistentExecStore().custodyScope;
  let ownedStream = true;
  let podmanInspectionFailure = false;
  let podmanNameConflict = false;
  let recordedDockerUnavailable = false;
  let fallbackTimeout: "info" | "ps" | undefined;
  const original = vi.mocked(execContainer).getMockImplementation()!;
  vi.mocked(execContainer).mockImplementation(async (engine, args, options) => {
    if (engine.id === "podman") {
      const containerName = args.at(-1);
      if (
        args[0] === "inspect" &&
        (containerName === "previous-podman" || containerName === "second-previous-podman")
      ) {
        if (containerName === "previous-podman" && podmanInspectionFailure) {
          throw new Error("Podman inspection unavailable");
        }
        if (containerName === "previous-podman" && podmanNameConflict) {
          return result(
            JSON.stringify({
              Id: "9".repeat(64),
              State: { Running: true, Paused: false },
              Labels: {},
              Mounts: [],
            }),
          );
        }
        return { stdout: "", stderr: `No such container: ${containerName}`, code: 1 };
      }
      return result(args[0] === "info" ? "false\tfalse\t\t5.0.0" : "");
    }
    if (engine.globalArgs?.[1] === "unix:///tmp/other-shared-test.sock") {
      if (args[0] === fallbackTimeout) {
        throw createAbortError("Aborted");
      }
      if (args[0] === "info") {
        return result("other");
      }
      if (args[0] === "ps") {
        return result(
          `${"c".repeat(64)}\tother-stream\tlegacy\t${"f".repeat(64)}\t${"d".repeat(64)}\n` +
            (ownedStream
              ? `${"a".repeat(64)}\towned-stream\tlegacy\t${scope}\t${"e".repeat(64)}\n` +
                `${"8".repeat(64)}\tsecond-owned-stream\tlegacy\t${scope}\t${"e".repeat(64)}\n`
              : ""),
        );
      }
      expect(args[0]).toBe("inspect");
      expect(args.at(-1)).toBe("old-browser-shared");
      return { stdout: "", stderr: "No such container: old-browser-shared", code: 1 };
    }
    expect(engine.globalArgs).toEqual(target.globalArgs);
    if (recordedDockerUnavailable && args[0] === "ps") {
      throw new Error("Original Docker inventory unavailable");
    }
    if (args[0] === "inspect" && args.at(-1) === "old-browser-shared") {
      return { stdout: "", stderr: "No such container: old-browser-shared", code: 1 };
    }
    return original(engine, args, options);
  });
  await expectSandboxWorkspaceRecovery(prepare(), /owned-stream.*no matching registry owner/u);
  for (const stage of ["info", "ps"] as const) {
    fallbackTimeout = stage;
    const error = await expectSandboxWorkspaceRecovery(prepare(), /selected Docker daemon/u);
    const detail = administratorMessage(error);
    expect(detail).toContain(
      "--runtime old-browser-shared --browser --original-docker-daemon <id>",
    );
    expect(detail.split("Aborted")).toHaveLength(2);
  }
  fallbackTimeout = undefined;
  await updateRegistry({
    ...legacy(),
    containerName: "previous-podman",
    backendId: "podman",
    backendTarget: { key: "local", globalArgs: [] },
  });
  const mixed = await expectSandboxWorkspaceRecovery(
    prepare(),
    /previous-podman --original-podman-store <path>.*owned-stream.*no matching registry owner.*second-owned-stream.*no matching registry owner/su,
  );
  expect(administratorMessage(mixed).split("--runtime previous-podman ")).toHaveLength(2);
  expect(
    administratorMessage(mixed).split("Until recovery finishes, an older sandbox"),
  ).toHaveLength(2);
  podmanInspectionFailure = true;
  await expectSandboxWorkspaceRecovery(
    prepare(),
    /Podman inspection unavailable.*owned-stream.*no matching registry owner.*second-owned-stream.*no matching registry owner/su,
  );
  podmanInspectionFailure = false;
  ownedStream = false;
  await expectSandboxWorkspaceRecovery(
    prepare(),
    /--original-docker-daemon <id>.*previous-podman --original-podman-store <path>/su,
  );
  await expectSandboxWorkspaceRecovery(
    prepare("agent:shared:chat"),
    /old-browser-shared.*--original-docker-daemon <id>/su,
  );
  listed = false;
  {
    using unavailable = vi
      .spyOn(await import("./persistent-exec-store.js"), "createSandboxPersistentExecStore")
      .mockImplementationOnce(() => {
        throw new SqliteWorkerError("Persistent stream custody unavailable", "unavailable");
      });
    const error = await expectSandboxWorkspaceRecovery(
      prepare(),
      /previous-podman --original-podman-store <path>.*Persistent stream custody unavailable/su,
    );
    expect(unavailable).toHaveBeenCalledOnce();
    expect(classifyGatewayStorageFailure(error)).toBe("unavailable");
  }
  listed = true;
  expect({ running, restart }).toEqual({ running: false, restart: "no" });
  expect((await readBrowserRegistry()).entries.map((entry) => entry.containerName)).toEqual([
    "old-browser-shared",
  ]);
  await removeBrowserRegistryEntry("old-browser-shared");
  await updateRegistry({
    ...legacy(),
    containerName: "second-previous-podman",
    backendId: "podman",
    backendTarget: { key: "local", globalArgs: [] },
  });
  const expectAllPodmanRecovery = async (detail: RegExp) => {
    const error = await expectSandboxWorkspaceRecovery(prepare(), detail);
    const message = administratorMessage(error);
    for (const containerName of ["previous-podman", "second-previous-podman"]) {
      expect(
        message.split(`--runtime ${containerName} --original-podman-store <path>`),
      ).toHaveLength(2);
    }
    expect(message.split("Until recovery finishes, an older sandbox")).toHaveLength(2);
    return message;
  };
  await expectAllPodmanRecovery(/previous-podman --original-podman-store <path>/u);
  podmanNameConflict = true;
  await expect(expectAllPodmanRecovery(/previous-podman needs recovery/u)).resolves.toContain(
    "Resolve the name conflict on the original engine before retrying.",
  );
  podmanNameConflict = false;
  podmanInspectionFailure = true;
  const unavailable = await expectSandboxWorkspaceRecovery(
    prepare(),
    /Podman inspection unavailable/u,
  );
  expect(administratorMessage(unavailable)).toContain(
    "--runtime second-previous-podman --original-podman-store <path>",
  );
  expect(
    administratorMessage(unavailable).split("Until recovery finishes, an older sandbox"),
  ).toHaveLength(2);
  podmanInspectionFailure = false;
  recordedDockerUnavailable = true;
  await expect(expectAllPodmanRecovery(/Original Docker inventory unavailable/u)).resolves.toMatch(
    /^Could not check registered shared sandboxes.*Original Docker inventory unavailable/u,
  );
});

it.each(["configuration", "inventory"] as const)(
  "retires a reachable recorded Docker runtime when Podman %s fails",
  async (stage) => {
    config.agents!.defaults!.sandbox!.backend = "podman";
    await updateRegistry(legacy());
    await updateRegistry({
      ...legacy(),
      backendId: "podman",
      backendTarget: { key: "local", globalArgs: [] },
      containerName: "previous-podman",
    });
    const original = vi.mocked(execContainer).getMockImplementation()!;
    vi.mocked(execContainer).mockImplementation(async (engine, args, options) => {
      if (engine.id === "podman") {
        if (stage === "configuration" || args[0] === "ps") {
          throw new Error("Podman unavailable");
        }
        return result("false\tfalse\t\t5.0.0");
      }
      return original(engine, args, options);
    });
    await expectSandboxWorkspaceRecovery(prepare(), /previous-podman.*Podman unavailable/u);
    expect({ running, restart }).toEqual({ running: false, restart: "no" });
    expect(await readRegistryEntry(name)).toMatchObject(legacy());
    expect(await fs.readdir(root)).toEqual([]);
  },
);

it.each(["labels", "daemon"] as const)("checks %s before continuing retirement", async (kind) => {
  const conflict = "b".repeat(64);
  const daemonChanged = kind === "daemon";
  let changeOnNextInfo = false;
  await updateRegistry(legacy());
  await updateRegistry({ ...legacy(), containerName: "conflicting-shared" });
  const original = vi.mocked(execContainer).getMockImplementation()!;
  vi.mocked(execContainer).mockImplementation(async (engine, args, options) => {
    if (args[0] === "ps" && args.includes("label=openclaw.sessionKey=shared")) {
      changeOnNextInfo = daemonChanged;
      const stream = daemonChanged
        ? `${"c".repeat(64)}\tobserved-stream\tlegacy\t${"f".repeat(64)}\t${conflict}\n`
        : "";
      return result(
        `${conflict}\tconflicting-shared\t${daemonChanged ? hash : "other"}\n${id}\t${name}\t${hash}\n${stream}`,
      );
    }
    if (args[0] === "info" && changeOnNextInfo) {
      changeOnNextInfo = false;
      return result("replacement-daemon");
    }
    if (args[0] === "inspect" && args.at(-1) === conflict) {
      return result(
        JSON.stringify({
          Id: conflict,
          State: { Running: true, Paused: false, Pid: 48 },
          Labels: { "openclaw.sessionKey": "shared", "openclaw.configHash": "other" },
          Mounts: [],
        }),
      );
    }
    return original(engine, args, options);
  });
  const failure = await expectSandboxWorkspaceRecovery(
    prepare(),
    daemonChanged ? /conflicting-shared.*daemon changed/su : /conflicting-shared.*does not match/su,
  );
  expect({ running, restart }).toEqual(
    daemonChanged ? { running: true, restart: "always" } : { running: false, restart: "no" },
  );
  expect(await readRegistryEntry("conflicting-shared")).not.toBeNull();
  if (daemonChanged) {
    expect(administratorMessage(failure)).toContain(
      `observed-stream (${"c".repeat(64)}) was found without a matching registry owner`,
    );
  }
});

it.each(["unregistered", "different configuration", "automatic removal"] as const)(
  "keeps workspace admission closed for a previous shared runtime with %s",
  async (problem) => {
    if (problem !== "unregistered") {
      await updateRegistry(legacy());
    }
    if (problem === "different configuration") {
      hash = "other-owner";
    }
    autoRemove = problem === "automatic removal";
    await expectSandboxWorkspaceRecovery(prepare(), /old-shared/u);
    expect(running).toBe(true);
    expect(await fs.readdir(root)).toEqual([]);
    listed = false;
    const repaired = await prepare();
    expect(repaired?.workspaceDir).toMatch(/workspace-[a-f0-9]{32}$/u);
  },
);

it.each(["session", "shared"] as const)(
  "refuses a generated %s workspace symlink after retiring the old runtime",
  async (scope) => {
    await updateRegistry(legacy());
    const outside = path.join(state.root, "outside");
    await fs.mkdir(outside);
    config.agents!.defaults!.sandbox!.scope = scope;
    const layout = resolveSandboxWorkspaceLayoutPaths({
      cfg: { scope, workspaceRoot: root, workspaceAccess: "none" },
      rawSessionKey: "agent:main:private",
      agentId: "main",
      workspaceDir,
    });
    await fs.symlink(outside, layout.sandboxWorkspaceDir, "dir");
    await expectSandboxWorkspaceRecovery(prepare(), /must be a real directory/u);
    expect(running).toBe(false);
    expect(await fs.readdir(outside)).toEqual([]);
  },
);
