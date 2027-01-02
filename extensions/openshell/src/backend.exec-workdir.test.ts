import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { setImmediate } from "node:timers/promises";
import { expectDefined } from "@openclaw/normalization-core";
import { createDeferred } from "openclaw/plugin-sdk/extension-shared";
import type { PluginStateKeyedStore } from "openclaw/plugin-sdk/plugin-state-runtime";
import { createPluginStateKeyedStoreV2ForTests } from "openclaw/plugin-sdk/plugin-state-test-runtime";
import { type SandboxBackendHandle, shellEscape } from "openclaw/plugin-sdk/sandbox";
import * as securityRuntime from "openclaw/plugin-sdk/security-runtime";
import type { TempWorkspace } from "openclaw/plugin-sdk/temp-path";
import { createSandboxTestContext } from "openclaw/plugin-sdk/test-fixtures";
import { createOpenClawTestState } from "openclaw/plugin-sdk/test-state";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import type { OpenShellSkillsWorkspacePublication } from "./backend.types.js";
import { resolveOpenShellPluginConfig } from "./config.js";
import { LEGACY_SKILLS_PUBLICATION_PROBE_PYTHON } from "./legacy-skills-probe.js";
import {
  cliMocks,
  sandboxMocks as sdkMocks,
  createOpenShellSandboxBackendFactory as createFactory,
  createOpenShellSandboxBackendManager as createManager,
  installOpenShellBackendMocks,
  resetOpenShellBackendMocks,
  uninstallOpenShellBackendMocks,
} from "./openshell-backend.test-support.js";
import {
  createOpenShellTestWorkspace,
  expectFiles,
  writeFiles,
} from "./openshell-fs.test-support.js";
import {
  createOpenShellBackendSandboxConfig,
  createOpenShellRuntimeEntryFixture,
  trustedOpenShellRuntimeOutput,
} from "./openshell.test-support.js";
import {
  openShellGuestPublications,
  type OpenShellGuestSkill,
  type OpenShellGuestStoreProvider,
} from "./skill-retirement.js";

let guestState: Awaited<ReturnType<typeof createOpenClawTestState>> | undefined;
let afterSave: ((receipt: string) => Promise<void>) | undefined;

const getGuestStore: OpenShellGuestStoreProvider = (runtime) => {
  const store = createPluginStateKeyedStoreV2ForTests<OpenShellGuestSkill>(
    "openshell",
    {
      namespace: "skills-guest-" + runtime,
      retention: "retained",
      env: expectDefined(guestState, "guest state").env,
    },
    { assertCurrent() {} },
  );
  return {
    entries: store.entries,
    observe: store.observe,
    clear: store.clear,
    async compareAndApply(key, comparison, intent) {
      const result = await store.compareAndApply(key, comparison, intent);
      if (result.status === "applied" && intent.action === "set") {
        await afterSave?.(intent.value.receipt);
      }
      return result;
    },
  };
};

async function publishedReceipt(
  transport: NonNullable<SandboxBackendHandle["skillRuntimeTransport"]>,
  destination: string,
) {
  return expectDefined((await transport.listPublished!()).get(destination), "guest publication");
}

beforeAll(installOpenShellBackendMocks);
afterAll(uninstallOpenShellBackendMocks);

const tempWorkspaces: TempWorkspace[] = [];
const createdBackends: SandboxBackendHandle[] = [];
type PublicationStore = Pick<
  PluginStateKeyedStore<OpenShellSkillsWorkspacePublication, 2>,
  "lookup" | "register" | "delete"
>;

function createMemoryPublicationStore(): PublicationStore & {
  values: Map<string, OpenShellSkillsWorkspacePublication>;
  failDelete: boolean;
  failLookup: boolean;
  failRegister: boolean;
  lookupAttempts: number;
  registerAttempts: number;
  deleteAttempts: number;
} {
  const values = new Map<string, OpenShellSkillsWorkspacePublication>();
  const store: PublicationStore & {
    values: Map<string, OpenShellSkillsWorkspacePublication>;
    failDelete: boolean;
    failLookup: boolean;
    failRegister: boolean;
    lookupAttempts: number;
    registerAttempts: number;
    deleteAttempts: number;
  } = {
    values,
    failDelete: false,
    failLookup: false,
    failRegister: false,
    lookupAttempts: 0,
    registerAttempts: 0,
    deleteAttempts: 0,
    async lookup(key) {
      store.lookupAttempts += 1;
      if (store.failLookup) {
        throw new Error("publication store lookup failed");
      }
      return values.get(key);
    },
    async register(key, value) {
      store.registerAttempts += 1;
      if (store.failRegister) {
        throw new Error("publication store register failed");
      }
      values.set(key, value);
    },
    async delete(key) {
      store.deleteAttempts += 1;
      if (store.failDelete) {
        throw new Error("publication store delete failed");
      }
      return values.delete(key);
    },
  };
  return store;
}

type SkillsProbeEntry = { type: "d" | "f"; path: string };

async function skillsProbeOutput(root: string): Promise<string> {
  const entries: SkillsProbeEntry[] = [];
  const walk = async (directory: string, relative: string, top: boolean): Promise<void> => {
    const names = (await fs.readdir(directory)).toSorted((a, b) =>
      Buffer.compare(Buffer.from(a, "utf8"), Buffer.from(b, "utf8")),
    );
    for (const name of names) {
      const lower = top ? name.trim().toLowerCase() : name.toLowerCase();
      if ((top && ["hooks", "git-hooks", ".git"].includes(lower)) || (!top && lower === ".git")) {
        continue;
      }
      const full = path.join(directory, name);
      const rel = relative ? `${relative}/${name}` : name;
      const stats = await fs.lstat(full);
      if (stats.isSymbolicLink()) {
        continue;
      }
      if (stats.isDirectory()) {
        const owner = path.join(full, ".openclaw-mirror-owner");
        const marker = path.join(owner, ".git");
        try {
          const ownerStats = await fs.lstat(owner);
          const markerStats = await fs.lstat(marker);
          if (
            ownerStats.isDirectory() &&
            !ownerStats.isSymbolicLink() &&
            markerStats.isFile() &&
            markerStats.size === 0
          ) {
            continue;
          }
        } catch {}
        entries.push({ type: "d", path: rel });
        await walk(full, rel, false);
      } else if (stats.isFile()) {
        entries.push({ type: "f", path: rel });
      }
    }
  };
  await walk(root, "", true);
  entries.sort((a, b) => Buffer.compare(Buffer.from(a.path, "utf8"), Buffer.from(b.path, "utf8")));
  return `${JSON.stringify({ status: "entries", entries })}\n`;
}

const emptySkillsProbeOutput = `${JSON.stringify({ status: "entries", entries: [] })}\n`;

async function createBackend(
  scopeKey: string,
  workspaceDir: string,
  params: {
    command?: string;
    mode?: "mirror" | "remote";
    agentWorkspaceDir?: string;
    skillsWorkspaceDir?: string;
    workspaceAccess?: "rw" | "ro" | "none";
    remoteWorkspaceDir?: string;
    remoteAgentWorkspaceDir?: string;
    gateway?: string;
    gatewayEndpoint?: string;
    workspace?: string;
    publicationStore?: PublicationStore;
    registeredRuntimeIds?: readonly string[];
  } = {},
) {
  const {
    agentWorkspaceDir = workspaceDir,
    skillsWorkspaceDir,
    workspaceAccess = "rw",
    publicationStore,
    registeredRuntimeIds,
    ...config
  } = params;
  if (config.mode === "remote" && workspaceAccess !== "rw") {
    guestState ??= await createOpenClawTestState({ label: "openshell-remote-skills" });
  }
  const factory = createFactory({
    config: {},
    getGuestStore,
    pluginConfig: resolveOpenShellPluginConfig(config),
    ...(publicationStore === undefined ? {} : { getPublicationStore: () => publicationStore }),
  });
  const backend = await factory({
    sessionKey: `${scopeKey}:turn`,
    scopeKey,
    workspaceDir,
    agentWorkspaceDir,
    skillsWorkspaceDir,
    ...(registeredRuntimeIds === undefined ? {} : { registeredRuntimeIds }),
    cfg: { ...createOpenShellBackendSandboxConfig(), workspaceAccess },
  });
  createdBackends.push(backend);
  return backend;
}

async function createWorkspace(prefix = "workspace") {
  const workspace = await createOpenShellTestWorkspace(prefix);
  tempWorkspaces.push(workspace);
  return await fs.realpath(workspace.dir);
}

async function createRoots(scopeKey: string, params: Parameters<typeof createBackend>[2] = {}) {
  const workspaceDir = await createWorkspace();
  const agentWorkspaceDir = await createWorkspace("agent");
  const backend = await createBackend(scopeKey, workspaceDir, { agentWorkspaceDir, ...params });
  return { workspaceDir, agentWorkspaceDir, backend };
}

async function finalize(backend: SandboxBackendHandle, token: unknown) {
  await backend.finalizeExec?.({ status: "completed", exitCode: 0, timedOut: false, token });
}

function prepare(backend: SandboxBackendHandle, command = "true", workdir?: string) {
  return backend.buildExecSpec({ command, workdir, env: {}, usePty: false });
}

async function withExec(
  backend: SandboxBackendHandle,
  check: (exec: Awaited<ReturnType<typeof prepare>>) => Promise<void> | void = () => {},
  command = "true",
  workdir?: string,
) {
  const exec = await prepare(backend, command, workdir);
  try {
    await check(exec);
  } finally {
    await finalize(backend, exec.finalizeToken);
  }
  return exec;
}

function startExec(backend: SandboxBackendHandle, command = "true") {
  const pending = prepare(backend, command);
  void pending.catch(() => {});
  let finalization: Promise<void> | undefined;
  const finish = () =>
    (finalization ??= pending.then((exec) => finalize(backend, exec.finalizeToken)));
  return { pending, finish };
}

async function withConcurrentExecs(
  first: SandboxBackendHandle,
  second: SandboxBackendHandle,
  check: (pending: ReturnType<typeof prepare>, releaseFirst: () => Promise<void>) => Promise<void>,
) {
  const held = startExec(first, "first");
  await held.pending;
  const next = startExec(second, "second");
  try {
    await check(next.pending, held.finish);
  } finally {
    try {
      await held.finish();
    } finally {
      await next.finish();
    }
  }
}

function createBridge(
  backend: SandboxBackendHandle,
  workspaceDir: string,
  backendId = "openshell",
) {
  const sandbox = createSandboxTestContext({
    overrides: {
      backendId,
      workspaceDir,
      agentWorkspaceDir: workspaceDir,
      containerWorkdir: backend.workdir,
      backend,
    },
  });
  return expectDefined(backend.createFsBridge?.({ sandbox }), "OpenShell mirror filesystem bridge");
}

async function createAdoptedRemoteBackend(
  probeStdout = "1\n",
  skillsWorkspaceDir?: string,
  publicationStore?: PublicationStore,
) {
  const workspaceDir = await createWorkspace("remote-seed");
  await writeFiles(workspaceDir, { "seed.txt": "seed" });
  sdkMocks.runSshSandboxCommand.mockImplementation(async ({ remoteCommand }) =>
    sshResult(String(remoteCommand).includes("ls -A") ? probeStdout : ""),
  );
  return await createBackend("agent:adopted-" + expect.getState().currentTestName, workspaceDir, {
    skillsWorkspaceDir,
    mode: "remote",
    ...(publicationStore === undefined ? {} : { publicationStore }),
  });
}

const cliResult = (stdout = trustedOpenShellRuntimeOutput(), stderr = "", code = 0) => ({
  stdout,
  stderr,
  code,
});
const sshResult = (stdout = "") => ({
  stdout: Buffer.from(stdout),
  stderr: Buffer.alloc(0),
  code: 0,
});
const cliCalls = (action: string) =>
  cliMocks.runOpenShellCli.mock.calls.filter(([params]) => params.args[1] === action);
const seedUploadCalls = () => cliCalls("upload").filter(([params]) => params.args[0] === "sandbox");
const sshCalls = (command: string) =>
  sdkMocks.runSshSandboxCommand.mock.calls.filter(([params]) =>
    String(params.remoteCommand).includes(command),
  );
const cliActions = () => cliMocks.runOpenShellCli.mock.calls.map(([params]) => params.args[1]);
function expectRuntimeLookups(...backends: SandboxBackendHandle[]) {
  expect(cliCalls("get").map(([params]) => params.args[2])).toEqual(
    backends.map((backend) => backend.runtimeId),
  );
}
function expectNoRemoteWork() {
  expect(cliMocks.runOpenShellCli).not.toHaveBeenCalled();
  expect(cliMocks.createOpenShellSshSession).not.toHaveBeenCalled();
}

beforeEach(() => {
  resetOpenShellBackendMocks();
  cliMocks.runOpenShellCli.mockResolvedValue(cliResult());
  sdkMocks.runSshSandboxCommand.mockImplementation(async ({ remoteCommand }) =>
    sshResult(String(remoteCommand).includes("openclaw-validate-workdir") ? "/sandbox\n" : ""),
  );
});

afterEach(async () => {
  await guestState?.cleanup();
  guestState = undefined;
  afterSave = undefined;
  createdBackends.splice(0).forEach((backend) => backend.discardPreparedWorkdir?.("/sandbox"));
  vi.unstubAllEnvs();
  await Promise.all(tempWorkspaces.splice(0).map((workspace) => workspace.cleanup()));
});

it("validates locally and uploads the workspace once when exec begins", async () => {
  vi.stubEnv("OPENAI_API_KEY", "fixture");
  vi.stubEnv("ANTHROPIC_API_KEY", "fixture");
  vi.stubEnv("LANG", "en_US.UTF-8");
  vi.stubEnv("NODE_ENV", "test");
  const workspaceDir = await createWorkspace();
  await writeFiles(workspaceDir, {
    "seed.txt": "seed",
    ".git/private.txt": "host-only",
    "hooks/private.txt": "host-only",
    "git-hooks/private.txt": "host-only",
  });
  const backend = await createBackend("agent:somalley_alice:dashboard-8", workspaceDir);
  const uploadPrefix = ["sandbox", "upload", "--no-git-ignore", backend.runtimeId];
  const uploadArgs = (source: string, target: string) => [...uploadPrefix, source, target];

  await expect(backend.validateWorkdir?.("/sandbox")).resolves.toBe("/sandbox");
  expectNoRemoteWork();
  const execSpec = await withExec(
    backend,
    () => {
      expect(seedUploadCalls()).toHaveLength(1);
      expect(seedUploadCalls()[0]?.[0]).toMatchObject({
        args: uploadArgs(expect.stringMatching(/\/seed\.txt$/), "/sandbox/"),
        cwd: workspaceDir,
      });
    },
    "pwd",
    "/sandbox",
  );
  const bridge = createBridge(backend, workspaceDir);
  let uploadedText: string | undefined;
  cliMocks.runOpenShellCli.mockImplementation(async ({ args }) => {
    if (args[1] === "upload" && args.at(-1) === "/sandbox/nested/note.txt") {
      uploadedText = await fs.readFile(args.at(-2)!, "utf8");
    }
    return cliResult();
  });
  await bridge.writeFile({ filePath: "nested/note.txt", data: "nested", mkdir: true });
  expect(cliMocks.runOpenShellCli).toHaveBeenLastCalledWith({
    context: expect.objectContaining({ sandboxName: backend.runtimeId }),
    args: uploadArgs(
      expect.stringMatching(/\/openclaw-openshell-upload-[^/]+\/note\.txt$/),
      "/sandbox/nested/note.txt",
    ),
    cwd: workspaceDir,
  });
  expect(uploadedText).toBe("nested");
  expect(backend.runtimeId).toMatch(/^oc-[a-f0-9]{16}$/u);
  expect([execSpec.env.OPENAI_API_KEY, execSpec.env.ANTHROPIC_API_KEY]).toEqual([
    undefined,
    undefined,
  ]);
  expect(execSpec.env).toMatchObject({ LANG: "en_US.UTF-8", NODE_ENV: "test" });
  expect(execSpec.argv).toContain("openshell-test");
});

it("completes concurrent validations without starting remote work or retaining a lease", async () => {
  const backend = await createBackend("agent:parallel-validation", await createWorkspace());
  const completed: Array<string | null | undefined> = [];
  let cleaningUp = false;
  const validations = [0, 1].map(async () => {
    const result = await backend.validateWorkdir?.("/sandbox");
    completed.push(result);
    if (cleaningUp) {
      backend.discardPreparedWorkdir?.("/sandbox");
    }
  });
  try {
    await vi.waitFor(() => expect(completed).toEqual(["/sandbox", "/sandbox"]));
    expectNoRemoteWork();
  } finally {
    cleaningUp = true;
    backend.discardPreparedWorkdir?.("/sandbox");
    await Promise.all(validations);
  }
});

it.each([
  ["filesystem root", "/", null],
  ["ordinary directory", "/sandbox/nested", "/sandbox/nested"],
  ["excluded directory", "/sandbox/.git/nested", null],
  [
    "stage-shaped user directory",
    "/sandbox/nested/.openclaw-mirror-config",
    "/sandbox/nested/.openclaw-mirror-config",
  ],
  ["owned mirror stage", "/sandbox/nested/.openclaw-mirror-Ab12Cd", null],
  ["nested repository metadata", "/sandbox/nested/.git", null],
  ["spaced nested directory", "/sandbox/nested/ .git ", "/sandbox/nested/ .git "],
  ["mid-path symlink", "/sandbox/link/nested", null],
  ["agent disabled mount", "/agent/nested", null],
  ["generated skills ancestor", "/sandbox/.openclaw", "/sandbox/.openclaw"],
  ["missing materialized child", "/sandbox/.openclaw/sandbox-skills/skills/missing", null],
  ["symlinked materialized source", "/sandbox/.openclaw/sandbox-skills/nested", null],
] satisfies [string, string, string | null][])(
  "validates the uploaded host directory for %s",
  async (name, target, expected) => {
    const skillsWorkspaceDir = await createWorkspace("skills");
    const { workspaceDir, agentWorkspaceDir, backend } = await createRoots(
      `agent:validation:${name}`,
      {
        skillsWorkspaceDir,
        workspaceAccess: name === "agent disabled mount" ? "none" : undefined,
      },
    );
    for (const root of [workspaceDir, agentWorkspaceDir]) {
      await fs.mkdir(path.join(root, "nested"));
    }
    await fs.mkdir(path.join(workspaceDir, "nested", ".git"));
    await fs.mkdir(path.join(workspaceDir, "nested", ".openclaw-mirror-config"));
    await writeFiles(workspaceDir, {
      "nested/.openclaw-mirror-Ab12Cd/.openclaw-mirror-owner/.git": "",
    });
    await fs.mkdir(path.join(workspaceDir, "nested", " .git "));
    for (const excluded of [".git", "hooks", "git-hooks"]) {
      await fs.mkdir(path.join(workspaceDir, excluded, "nested"), { recursive: true });
    }
    await fs.symlink(workspaceDir, path.join(workspaceDir, "link"), "junction");
    await fs.mkdir(path.join(skillsWorkspaceDir, "skills", "demo"), { recursive: true });
    if (name === "missing materialized child" || name === "symlinked materialized source") {
      await fs.mkdir(path.join(workspaceDir, path.posix.relative("/sandbox", target)), {
        recursive: true,
      });
    }
    if (name === "symlinked materialized source") {
      await fs.rm(skillsWorkspaceDir, { recursive: true });
      await fs.symlink(workspaceDir, skillsWorkspaceDir, "junction");
    }
    await expect(backend.validateWorkdir?.(target)).resolves.toBe(expected);
    expectNoRemoteWork();
  },
);

it("validates a Unicode workdir against the host's actual lookup", async () => {
  const { workspaceDir, backend } = await createRoots("agent:validation:unicode");
  for (const name of ["hooks", "hookſ"]) {
    await fs.mkdir(path.join(workspaceDir, name, "nested"), { recursive: true });
  }
  const [protectedEntry, candidate] = await Promise.all([
    fs.lstat(path.join(workspaceDir, "hooks")),
    fs.lstat(path.join(workspaceDir, "hookſ")),
  ]);
  const aliases = protectedEntry.dev === candidate.dev && protectedEntry.ino === candidate.ino;
  await expect(backend.validateWorkdir?.("/sandbox/hookſ/nested")).resolves.toBe(
    aliases ? null : "/sandbox/hookſ/nested",
  );
  expectNoRemoteWork();
});

it.runIf(process.platform !== "win32")(
  "rejects a workdir omitted from the authoritative overlapping root",
  async () => {
    const { workspaceDir, agentWorkspaceDir, backend } = await createRoots(
      "agent:overlap-special-file",
      {
        remoteWorkspaceDir: "/sandbox",
        remoteAgentWorkspaceDir: "/sandbox",
      },
    );
    await fs.mkdir(path.join(workspaceDir, "preserved"));
    execFileSync("mkfifo", [path.join(agentWorkspaceDir, "preserved")]);
    await expect(backend.validateWorkdir?.("/sandbox/preserved")).resolves.toBeNull();
  },
);

it.each([
  ["/sandbox/primary", "/sandbox", ["agent-only", "host-only"]],
  ["/sandbox", "/sandbox", ["host-only", "agent-only"]],
  ["/sandbox", "/sandbox/", ["host-only", "agent-only"]],
  ["/sandbox", "/sandbox/hooks", ["host-only", "agent-only"]],
] satisfies [string, string, string[]][])(
  "clears each overlapping root immediately before upload: %s -> %s",
  async (workspace, agent, names) => {
    const { workspaceDir, agentWorkspaceDir, backend } = await createRoots(
      `agent:overlap-publication:${workspace}:${agent}`,
      { remoteWorkspaceDir: workspace, remoteAgentWorkspaceDir: agent },
    );
    await fs.mkdir(path.join(workspaceDir, "host-only"));
    await fs.mkdir(path.join(agentWorkspaceDir, "agent-only"));

    await withExec(backend, () => {
      const clearOrders = sdkMocks.runSshSandboxCommand.mock.invocationCallOrder.filter(
        (_, index) =>
          String(sdkMocks.runSshSandboxCommand.mock.calls[index]?.[0].remoteCommand).includes(
            "find",
          ),
      );
      const uploads = seedUploadCalls();
      const uploadOrders = cliMocks.runOpenShellCli.mock.invocationCallOrder.filter((_, index) =>
        uploads.includes(cliMocks.runOpenShellCli.mock.calls[index]!),
      );
      expect(
        [
          ...clearOrders.map((order) => [order, "clear"] as const),
          ...uploadOrders.map((order) => [order, "upload"] as const),
        ]
          .toSorted(([a], [b]) => a - b)
          .map(([, label]) => label),
      ).toEqual(["clear", "upload", "clear", "upload"]);
      expect(
        uploads.map(([params]) => [path.basename(params.args.at(-2) ?? ""), params.args.at(-1)]),
      ).toEqual(names.map((name) => [name, `${name === "host-only" ? workspace : agent}/`]));
    });
  },
);

it("downloads the primary root without reconciling the writable containing agent root", async () => {
  const remoteWorkspaceDir = "/sandbox/agent/project";
  const remoteAgentWorkspaceDir = "/sandbox/agent";
  const { workspaceDir, agentWorkspaceDir, backend } = await createRoots("agent:overlap-download", {
    remoteWorkspaceDir,
    remoteAgentWorkspaceDir,
  });
  await writeFiles(workspaceDir, { "primary-only": "local-primary" });
  await writeFiles(agentWorkspaceDir, {
    "agent-only": "local-agent",
    "project/agent-shadow.txt": "preserved-shadow",
  });
  cliMocks.runOpenShellCli.mockImplementation(async ({ args }) => {
    if (args[1] === "download") {
      const remote = args.at(-2);
      const target = args.at(-1);
      if (!target) {
        throw new Error("Expected download target");
      }
      await fs.writeFile(
        path.join(target, remote === remoteWorkspaceDir ? "primary-only" : "agent-only"),
        remote === remoteWorkspaceDir ? "remote-primary" : "remote-agent",
      );
    }
    return cliResult();
  });
  await withExec(backend);

  await expectFiles(agentWorkspaceDir, {
    "agent-only": "local-agent",
    "project/agent-shadow.txt": "preserved-shadow",
  });
  await expectFiles(workspaceDir, { "primary-only": "remote-primary" });
  expect(cliCalls("download").map(([params]) => params.args.at(-2))).toEqual([remoteWorkspaceDir]);
});

it("rejects an aborted file write after waiting for mirror publication", async () => {
  const workspaceDir = await createWorkspace();
  const backend = await createBackend("agent:aborted-write", workspaceDir);
  const bridge = createBridge(backend, workspaceDir, "docker");
  const readDirectory = expectDefined(bridge.readDirectory?.bind(bridge), "directory reader");
  const exec = await prepare(backend, "true");
  const controller = new AbortController();
  const pending = bridge.writeFile({
    filePath: "cancelled.txt",
    data: "cancelled",
    signal: controller.signal,
  });
  const rejected = expect(pending).rejects.toThrow("cancelled while queued");
  controller.abort(new Error("cancelled while queued"));
  await finalize(backend, exec.finalizeToken);
  await rejected;
  await expect(fs.stat(path.join(workspaceDir, "cancelled.txt"))).rejects.toMatchObject({
    code: "ENOENT",
  });
  await bridge.writeFile({ filePath: "next.txt", data: "next" });
  await expect(fs.readFile(path.join(workspaceDir, "next.txt"), "utf8")).resolves.toBe("next");
  await expect(readDirectory({ filePath: "." })).resolves.toEqual([
    { name: "next.txt", isDirectory: false },
  ]);
});

it.each([
  ["legacy trailing exec", "--no-tty", ["--", "true"]],
  [
    "persistent canonical main",
    "--detach  Start without attaching",
    ["--detach", "--", "sleep", "infinity"],
  ],
] satisfies [string, string, string[]][])(
  "creates compatible persistent sandboxes for %s CLIs",
  async (label, option, expectedEnding) => {
    const workspaceDir = await createWorkspace("create");
    cliMocks.runOpenShellCli.mockImplementation(async ({ args }: { args: string[] }) => {
      if (args[1] === "get") {
        return cliResult("", "sandbox not found", 1);
      }
      if (args[1] === "create" && args[2] === "--help") {
        return cliResult(`Usage: openshell sandbox create [OPTIONS]\n      ${option}\n`);
      }
      return cliResult();
    });

    for (const scopeKey of ["agent:create:first", "agent:create:second"]) {
      const backend = await createBackend(scopeKey, workspaceDir, {
        command: `openshell-${label.replaceAll(" ", "-")}`,
      });
      const execSpec = await prepare(backend, "pwd");
      await finalize(backend, execSpec.finalizeToken);
    }

    expect(cliCalls("create").filter(([params]) => params.args[2] === "--help")).toHaveLength(1);
    const createCalls = cliCalls("create").filter(([params]) => params.args[2] !== "--help");
    expect(createCalls.map(([params]) => params.args.slice(-expectedEnding.length))).toEqual([
      expectedEnding,
      expectedEnding,
    ]);
  },
);

it("serializes execution through aliased host paths", async () => {
  const workspace = await createWorkspace("first");
  const alias = path.join(await createWorkspace("second"), "alias");
  await fs.symlink(workspace, alias, "junction");
  const first = await createBackend("agent:workspace:first", workspace);
  const second = await createBackend("agent:workspace:second", alias);
  await withConcurrentExecs(first, second, async (pending, releaseFirst) => {
    await setImmediate();
    expect(cliActions()).toEqual(["get"]);
    await releaseFirst();
    await pending;
    expect(cliActions()).toEqual(["get", "download", "get"]);
  });
});

it("reserves both workspace keys while waiting without blocking independent work", async () => {
  const sharedHost = await createWorkspace("shared-host");
  const laterHost = await createWorkspace("later-host");
  const independentHost = await createWorkspace("independent-host");
  const first = await createBackend("agent:reservation:first", sharedHost);
  const second = await createBackend("agent:reservation:shared", sharedHost);
  const third = await createBackend("agent:reservation:shared", laterHost);
  const independent = await createBackend("agent:reservation:independent", independentHost);
  const canonicalize = securityRuntime.canonicalPathFromExistingAncestor;
  const admissions = new Map<string, ReturnType<typeof createDeferred<void>>>();
  const pathSpy = vi
    .spyOn(securityRuntime, "canonicalPathFromExistingAncestor")
    .mockImplementation(async (...args) => {
      const canonicalPath = await canonicalize(...args);
      const admitted = admissions.get(args[0]);
      if (admitted) {
        queueMicrotask(() => admitted.resolve());
      }
      return canonicalPath;
    });
  const cleanups: Array<() => Promise<void>> = [];
  let cleanupResults: PromiseSettledResult<void>[];
  const start = (backend: SandboxBackendHandle) => {
    const exec = startExec(backend);
    cleanups.push(exec.finish);
    return exec;
  };
  try {
    const held = start(first);
    const firstExec = await held.pending;
    const secondAdmitted = createDeferred<void>();
    admissions.set(sharedHost, secondAdmitted);
    const waiting = start(second);
    await Promise.race([secondAdmitted.promise, waiting.pending]);
    const thirdAdmitted = createDeferred<void>();
    admissions.set(laterHost, thirdAdmitted);
    const later = start(third);
    await Promise.race([thirdAdmitted.promise, later.pending]);
    const unrelated = start(independent);
    await unrelated.pending;
    await setImmediate();
    expectRuntimeLookups(first, independent);
    await unrelated.finish();
    await held.finish();
    await waiting.pending;
    await finalize(first, firstExec.finalizeToken);
    expectRuntimeLookups(first, independent, second);
    await waiting.finish();
    await later.pending;
    expectRuntimeLookups(first, independent, second, third);
  } finally {
    cleanupResults = await Promise.allSettled(cleanups.map((finish) => finish()));
    pathSpy.mockRestore();
  }
  for (const result of cleanupResults) {
    if (result.status === "rejected") {
      throw result.reason;
    }
  }
});

it.each(["exec preparation", "mirror publication", "SSH cleanup"])(
  "releases workspace ownership after failed %s",
  async (failure) => {
    const workspaceDir = await createWorkspace("failure");
    const scopeKey = `agent:failed:${failure}`;
    const first = await createBackend(scopeKey, workspaceDir);
    const second = await createBackend(scopeKey, workspaceDir);
    if (failure === "exec preparation") {
      sdkMocks.prepareSshSandboxExec.mockRejectedValueOnce(new Error("prepare failed"));
      await expect(prepare(first, "first")).rejects.toThrow("prepare failed");
    } else {
      if (failure === "SSH cleanup") {
        sdkMocks.prepareSshSandboxExec.mockResolvedValueOnce({
          argv: ["ssh", "openshell-test"],
          cleanup: async () => {
            throw new Error("cleanup failed");
          },
        });
      }
      const firstExec = await prepare(first, "first");
      if (failure === "mirror publication") {
        cliMocks.runOpenShellCli.mockResolvedValueOnce(cliResult("", "download failed", 1));
      }
      await expect(finalize(first, firstExec.finalizeToken)).rejects.toThrow(
        failure === "SSH cleanup" ? "cleanup failed" : "download failed",
      );
    }
    await withExec(second, undefined, "second");
  },
);

it.each(["same handle", "another handle"])(
  "starts remote operations on %s while an earlier command is still running",
  async (handleKind) => {
    const first = await createAdoptedRemoteBackend();
    const second = handleKind === "same handle" ? first : await createAdoptedRemoteBackend();
    await withConcurrentExecs(first, second, async (secondPreparation) => {
      await secondPreparation;
      expect(seedUploadCalls()).toHaveLength(0);
      expect(sshCalls("rm -rf")).toHaveLength(0);
    });
  },
);

it.skipIf(process.platform === "win32").each(["mirror", "remote"] as const)(
  "qualifies %s skills without publishing a workspace first",
  async (mode) => {
    const skillsWorkspaceDir = await createWorkspace("runtime-skills");
    const workspaceDir = await createWorkspace("runtime-workspace");
    await writeFiles(skillsWorkspaceDir, { "skills/demo/SKILL.md": "old" });
    await writeFiles(workspaceDir, { "seed.txt": "seed" });
    const backend = await createBackend("agent:probe-" + mode, workspaceDir, {
      mode,
      skillsWorkspaceDir,
    });
    const transport = backend.skillRuntimeTransport!;
    expect(transport).toBeDefined();
    const guest = await createWorkspace("probe-guest");
    const lastGood = ".openclaw/sandbox-skills/skills/demo/SKILL.md";
    await writeFiles(guest, { [lastGood]: "keep me" });
    sdkMocks.remoteRoot = guest;
    sdkMocks.remoteAgentRoot = await createWorkspace("probe-agent");
    resetOpenShellBackendMocks();
    await transport.prepare();
    const reply = await transport.runCommand({ script: "exec /bin/sh -s", stdin: "printf ready" });
    expect(reply.stdout.toString()).toBe("ready");
    expect(seedUploadCalls()).toHaveLength(0);
    expect(await fs.readFile(path.join(guest, lastGood), "utf8")).toBe("keep me");
    expect(sshCalls("exec /bin/sh -s")).toHaveLength(1);
    const stagedHelpers: string[] = [];
    cliMocks.runOpenShellCli.mockImplementation(async ({ args }: { args: string[] }) => {
      const source = args.at(-2);
      if (args[1] === "upload" && source && path.basename(source) === "skills") {
        expect(args.at(-1)).toBe("/sandbox/.openclaw/sandbox-skills/");
        stagedHelpers.push(await fs.readFile(path.join(source, "demo", "helper.mjs"), "utf8"));
      }
      return cliResult();
    });
    await writeFiles(skillsWorkspaceDir, { "skills/demo/helper.mjs": "current" });
    await withExec(backend, () => {
      expect(stagedHelpers).toEqual(["current"]);
      expectRuntimeLookups(backend);
    });
  },
);

async function connectProbeGuest() {
  const guest = await createWorkspace("probe-guest");
  sdkMocks.remoteRoot = guest;
  sdkMocks.remoteAgentRoot = await createWorkspace("probe-agent");
  resetOpenShellBackendMocks();
  cliMocks.runOpenShellCli.mockImplementation(async ({ args }: { args: string[] }) => {
    if (args[1] === "upload") {
      const source = args.at(-2)!;
      const remote = path.posix.normalize(args.at(-1)!);
      expect(remote).toMatch(/^\/sandbox\//);
      const target = path.join(guest, remote.slice("/sandbox/".length), path.basename(source));
      await fs.cp(source, target, { recursive: true });
    }
    if (args[1] === "download") {
      expect(args.at(-2)).toBe("/sandbox");
      await fs.cp(guest, args.at(-1)!, { recursive: true });
    }
    return cliResult();
  });
  return guest;
}

it.skipIf(process.platform === "win32").each([
  { workspaceAccess: "rw", prior: "stale", current: "", lookup: "/sandbox/bin" },
  { workspaceAccess: "ro", prior: "", current: "added", lookup: "bin" },
  { workspaceAccess: "none", prior: "old", current: "new", lookup: "/sandbox/bin/node" },
] as const)(
  "qualifies the $workspaceAccess mirror using the next exec contents at $lookup",
  async ({ workspaceAccess, prior, current, lookup }) => {
    const workspaceDir = await createWorkspace();
    const guest = await connectProbeGuest();
    if (prior) {
      await writeFiles(guest, { "bin/node": prior });
    }
    if (current) {
      await writeFiles(workspaceDir, { "bin/node": current });
    }
    const backend = await createBackend("agent:mirror-probe-" + workspaceAccess, workspaceDir, {
      mode: "mirror",
      workspaceAccess,
      skillsWorkspaceDir: workspaceAccess === "rw" ? await createWorkspace("skills") : workspaceDir,
    });
    const transport = backend.skillRuntimeTransport!;
    await transport.prepare();
    const reply = await transport.runCommand(
      { script: 'if [ -f "$1/bin/node" ]; then cat "$1/bin/node"; else printf missing; fi' },
      [lookup],
    );
    expect(reply.stdout.toString()).toBe(current || "missing");
    await withExec(backend, async () => {
      const file = path.join(guest, "bin", "node");
      if (current) {
        expect(await fs.readFile(file, "utf8")).toBe(current);
      } else {
        await expect(fs.stat(file)).rejects.toMatchObject({ code: "ENOENT" });
      }
    });
  },
);

it.skipIf(process.platform === "win32").each([
  { name: "node", alias: "directory", prior: "stale", current: "" },
  { name: "node", alias: "executable", prior: "old", current: "new" },
  { name: "node", alias: "absent", prior: "", current: "added" },
  { name: "node", alias: "unrelated", prior: "image", current: "unused" },
  ...["bun", "python3", "python"].flatMap((name) => [
    { name, alias: "executable", prior: "", current: "added" },
    { name, alias: "executable", prior: "stale", current: "" },
  ]),
] as const)(
  "qualifies the $name $alias alias against the next mirror contents ($prior to $current)",
  async ({ name, alias, prior, current }) => {
    const workspaceDir = await createWorkspace();
    const guest = await connectProbeGuest();
    const outside = await createWorkspace("outside");
    const target = alias === "unrelated" ? outside : guest;
    const file = path.join("bin", name);
    const program = (value: string) => "#!/bin/sh\nprintf " + value + "\n";
    for (const [root, value] of [
      [target, prior],
      [workspaceDir, current],
    ] as const) {
      if (value) {
        await writeFiles(root, { [file]: program(value) });
        await fs.chmod(path.join(root, file), 0o755);
      }
    }
    const lookup = path.join(outside, "project-bin");
    if (alias === "executable") {
      await fs.mkdir(lookup);
      await fs.symlink(path.join(target, file), path.join(lookup, name));
    } else {
      await fs.symlink(path.join(target, "bin"), lookup);
    }
    const backend = await createBackend("agent:mirror-alias-" + alias, workspaceDir, {
      mode: "mirror",
      skillsWorkspaceDir: await createWorkspace("skills"),
    });
    const transport = backend.skillRuntimeTransport!;
    await transport.prepare();
    const reply = await transport.runCommand(
      {
        script:
          'exe=$(cat); PATH=${exe%/*}; if [ -x "$exe" ]; then "${exe##*/}"; else printf missing; fi',
        stdin: path.join(lookup, name),
      },
      [lookup, "../outside"],
    );
    if (alias === "unrelated") {
      expect(reply.stdout.toString()).toBe(prior);
      expect(seedUploadCalls()).toHaveLength(0);
    } else {
      expect(reply.stdout.toString()).toBe(current || "missing");
      await withExec(backend, async () => {
        const executable = path.join(lookup, name);
        if (current) {
          expect(await fs.readFile(executable, "utf8")).toBe(program(current));
        } else {
          await expect(fs.stat(executable)).rejects.toMatchObject({ code: "ENOENT" });
        }
      });
    }
  },
);

it.skipIf(process.platform === "win32").each([true, false])(
  "decides whether to seed before a probe creates the nested workdir (empty: %s)",
  async (empty) => {
    const workspaceDir = await createWorkspace();
    await writeFiles(workspaceDir, { "seed.txt": "seed" });
    const guest = await connectProbeGuest();
    await fs.mkdir(path.join(guest, "agent"));
    if (!empty) {
      await writeFiles(guest, { "agent/owned.txt": "operator" });
    }
    const backend = await createBackend("agent:nested-probe-" + String(empty), workspaceDir, {
      mode: "remote",
      skillsWorkspaceDir: await createWorkspace("skills"),
      remoteWorkspaceDir: "/sandbox/agent/project",
      remoteAgentWorkspaceDir: "/sandbox/agent",
    });
    const transport = backend.skillRuntimeTransport!;
    await transport.prepare();
    const reply = await transport.runCommand({ script: 'test -d "$1" && printf ready' });
    expect(reply.stdout.toString()).toBe("ready");
    await withExec(backend, async () => {
      const seed = path.join(guest, "agent/project/seed.txt");
      const seeds = seedUploadCalls().filter(
        ([params]) => path.basename(params.args.at(-2)) === "seed.txt",
      );
      expect(seeds).toHaveLength(empty ? 1 : 0);
      if (empty) {
        expect(await fs.readFile(seed, "utf8")).toBe("seed");
      } else {
        await expect(fs.stat(seed)).rejects.toMatchObject({ code: "ENOENT" });
        expect(await fs.readFile(path.join(guest, "agent/owned.txt"), "utf8")).toBe("operator");
      }
    });
  },
);

it.skipIf(process.platform === "win32").each([
  { workspaceAccess: "ro", existing: false },
  { workspaceAccess: "none", existing: true },
] as const)(
  "preserves guest deletions after a $workspaceAccess probe (existing: $existing)",
  async ({ workspaceAccess, existing }) => {
    const workspaceDir = await createWorkspace();
    await writeFiles(workspaceDir, { "seed.txt": "original" });
    const guest = await connectProbeGuest();
    if (existing) {
      await writeFiles(guest, { "seed.txt": "operator" });
    }
    const create = () =>
      createBackend("agent:probe-deletion-" + workspaceAccess, workspaceDir, {
        mode: "remote",
        workspaceAccess,
        skillsWorkspaceDir: workspaceDir,
      });
    const backend = await create();
    const transport = backend.skillRuntimeTransport!;
    const probe = () => transport.runCommand({ script: 'test -d "$1" && printf ready' });
    await transport.prepare();
    await probe();
    const seed = path.join(guest, "seed.txt");
    expect(await fs.readFile(seed, "utf8")).toBe(existing ? "operator" : "original");
    await fs.unlink(seed);
    await probe();
    await expect(fs.stat(seed)).rejects.toMatchObject({ code: "ENOENT" });
    await withExec(backend, async () => {
      await expect(fs.stat(seed)).rejects.toMatchObject({ code: "ENOENT" });
    });
    expect(
      seedUploadCalls().filter(([p]) => path.basename(p.args.at(-2)) === "seed.txt"),
    ).toHaveLength(existing ? 0 : 1);
    const next = await create();
    await next.skillRuntimeTransport!.runCommand({ script: 'test -d "$1"' });
    await withExec(next);
    await expect(fs.stat(seed)).rejects.toMatchObject({ code: "ENOENT" });
    const cleared = vi.fn(async (runtime: string) => getGuestStore(runtime).clear());
    const manager = createManager({
      pluginConfig: resolveOpenShellPluginConfig({ mode: "remote" }),
      clearGuestStore: cleared,
    });
    await manager.removeRuntime({
      entry: createOpenShellRuntimeEntryFixture(next.runtimeId),
      config: {},
    });
    expect(cleared).toHaveBeenCalledExactlyOnceWith(JSON.parse(transport.publicationScope!)[0]);
    await withExec(await create());
    expect(await fs.readFile(seed, "utf8")).toBe("original");
  },
);

it("leaves unmanaged workspaces alone when selecting a runtime", async () => {
  const backend = await createBackend("agent:unmanaged", await createWorkspace(), {
    workspaceAccess: "rw",
  });
  expect(backend.skillRuntimeTransport).toBeUndefined();
  expectNoRemoteWork();
});

const remoteSkillFile = (relativePath: string, contents: string, executable = false) => {
  const bytes = Buffer.from(contents);
  return {
    path: relativePath,
    bytes,
    sha256: createHash("sha256").update(bytes).digest("hex"),
    executable,
  };
};

it("keeps a replacement when an earlier publisher tries to clear a saved guest record", async () => {
  guestState = await createOpenClawTestState({ label: "openshell-guest-conflict" });
  const open = (root = "/sandbox") =>
    openShellGuestPublications(getGuestStore("a".repeat(64)), root);
  const record = {
    receipt: "a".repeat(64) + "-" + "b".repeat(64),
    files: [{ path: "SKILL.md", sizeBytes: 8, sha256: "c".repeat(64), executable: false }],
  };
  await (await open().observe("helper")).replace(record);
  const delayed = await open().observe("helper");
  expect(delayed.value).toEqual(record);
  expect((await open("/another-workspace").list()).size).toBe(0);
  const replacement = { ...record, receipt: "d".repeat(64) + "-" + "e".repeat(64) };
  await (await open().observe("helper")).replace(replacement);
  await expect(delayed.replace(undefined)).rejects.toThrow(/Another publisher/);
  expect((await open().list()).get("helper")).toBe(replacement.receipt);
});

async function remoteRetirementFixture(workspaceAccess: "ro" | "none") {
  const signal = new AbortController().signal;
  const workspaceDir = await createWorkspace();
  const guest = await connectProbeGuest();
  await writeFiles(guest, { "skills/ordinary/keep": "operator" });
  const open = async (scope = "agent:remote-retire-" + workspaceAccess) => {
    const backend = await createBackend(scope, workspaceDir, {
      mode: "remote",
      workspaceAccess,
      skillsWorkspaceDir: workspaceDir,
    });
    const transport = backend.skillRuntimeTransport!;
    await transport.prepare();
    await transport.runCommand({ script: "true" });
    return { backend, transport };
  };
  const first = await open();
  const second = await open();
  const files = [
    remoteSkillFile("SKILL.md", "approved"),
    remoteSkillFile("scripts/demo's command", "#!/bin/sh\nprintf working", true),
  ];
  const publish = async (destination: string) => {
    const request = { destination, signal, files, checkpoint: async () => {} };
    await expect(first.transport.publish!(request)).resolves.toBe("verified");
    const receipt = await publishedReceipt(second.transport, destination);
    expect(receipt.split("-")).toEqual(Array(6).fill(expect.stringMatching(/^[a-f0-9]{64}$/u)));
    expect(await second.transport.publish!(request)).toBe("verified");
    return { ...request, receipt };
  };
  return { open, first, second, files, guest, publish, root: path.join(guest, "skills") };
}

it.runIf(process.platform === "linux").each(["complete", "partial", "before chmod"] as const)(
  "resumes a staging interruption with a %s script before publishing the entrypoint",
  async (state) => {
    const { first, second, files, root } = await remoteRetirementFixture("ro");
    const request = {
      destination: "interrupted-scripts",
      files: [...files, remoteSkillFile("scripts/second", "second", true)],
      signal: new AbortController().signal,
    };
    const ssh = expectDefined(sdkMocks.runSshSandboxCommand.getMockImplementation(), "guest SSH");
    let knownReceipt = "";
    afterSave = async (receipt) => {
      knownReceipt = receipt;
      sdkMocks.runSshSandboxCommand.mockImplementationOnce((params) =>
        ssh({
          ...params,
          stdin:
            (state === "complete"
              ? 'chmod() { command chmod "$@" || exit 1; exit 42; }\n'
              : "chmod() { exit 42; }\n") + String(params.stdin),
        }),
      );
    };
    await expect(
      first.transport.publish!({ ...request, checkpoint: async () => {} }),
    ).rejects.toThrow(/stage/);
    afterSave = undefined;
    expect(await publishedReceipt(second.transport, request.destination)).toBe(knownReceipt);
    const staged = path.join(root, ".publishing-" + knownReceipt.split("-")[0]);
    expect(await fs.readdir(path.join(staged, "scripts"))).toHaveLength(1);
    await expect(fs.access(path.join(staged, "SKILL.md"))).rejects.toMatchObject({
      code: "ENOENT",
    });
    const script = path.join(staged, "scripts", "second");
    if (state === "partial") {
      await fs.truncate(script, 3);
    }
    await expect(
      second.transport.publish!({ ...request, checkpoint: async () => {} }),
    ).resolves.toBe("verified");
    if (state === "complete") {
      await expect(fs.access(staged)).rejects.toMatchObject({ code: "ENOENT" });
    } else {
      expect(await fs.readFile(script, "utf8")).toBe(state === "partial" ? "sec" : "second");
      await expect(fs.access(path.join(staged, "SKILL.md"))).rejects.toMatchObject({
        code: "ENOENT",
      });
    }
    await second.transport.retire!({
      ...request,
      receipt: await publishedReceipt(second.transport, request.destination),
    });
    expect((await fs.readdir(root)).toSorted()).toEqual(
      state === "complete" ? ["ordinary"] : [path.basename(staged), "ordinary"],
    );
  },
);

it.runIf(process.platform === "linux").each(["ro", "none"] as const)(
  "recovers an unacknowledged %s publication without claiming a replacement",
  async (access) => {
    const signal = new AbortController().signal;
    const { first, second, files, root } = await remoteRetirementFixture(access);
    const ssh = expectDefined(sdkMocks.runSshSandboxCommand.getMockImplementation(), "guest SSH");
    const noCheckpoint = { destination: "unsaved", files, signal };
    await expect(first.transport.publish!(noCheckpoint)).rejects.toThrow(/checkpoint/);
    await expect(
      first.transport.publish!({
        ...noCheckpoint,
        checkpoint: async () => {
          throw new Error("host checkpoint failed");
        },
      }),
    ).rejects.toThrow("host checkpoint failed");
    expect(await fs.readdir(root)).toEqual(["ordinary"]);
    for (const destination of ["dropped", "aborted", "repeat", "edited", "substituted"]) {
      const request = { destination, files, signal };
      let reservation = "";
      afterSave = async (receipt) => {
        expect(receipt.split("-")).toHaveLength(2);
        reservation = receipt;
        sdkMocks.runSshSandboxCommand.mockImplementationOnce(async (params) => {
          if (destination !== "aborted") {
            await ssh(params);
          }
          throw new Error("lost staging reply");
        });
      };
      await expect(
        first.transport.publish!({ ...request, checkpoint: async () => {} }),
      ).rejects.toThrow(/could not stage/);
      afterSave = undefined;
      expect(await publishedReceipt(second.transport, destination)).toBe(reservation);
      await expect(fs.lstat(path.join(root, destination))).rejects.toMatchObject({
        code: "ENOENT",
      });
      const staged = path.join(root, ".publishing-" + reservation.split("-")[0]);
      if (destination === "aborted") {
        expect(await fs.readdir(staged)).toEqual([]);
      } else {
        expect(await fs.readFile(path.join(staged, "SKILL.md"), "utf8")).toBe("approved");
      }
      if (destination === "repeat") {
        await expect(
          second.transport.publish!({ ...request, checkpoint: async () => {} }),
        ).resolves.toBe("verified");
        await second.transport.retire!({
          ...request,
          receipt: await publishedReceipt(second.transport, destination),
        });
      } else {
        const cleanup = () => second.transport.retire!({ ...request, receipt: reservation });
        if (destination === "edited") {
          const file = path.join(staged, "SKILL.md");
          await fs.writeFile(file, "operator");
          await expect(cleanup()).rejects.toThrow(/changed during cleanup/);
          expect(await fs.readFile(file, "utf8")).toBe("operator");
          await fs.writeFile(file, "approved");
        }
        if (destination === "substituted") {
          await fs.rename(staged, staged + "-old");
          await fs.cp(staged + "-old", staged, { recursive: true });
          await expect(cleanup()).rejects.toThrow(/changed during cleanup/);
          await fs.access(path.join(staged, "SKILL.md"));
          await fs.rm(staged, { recursive: true });
          await fs.rename(staged + "-old", staged);
        }
        await cleanup();
      }
      await expect(fs.lstat(staged)).rejects.toMatchObject({ code: "ENOENT" });
    }
    for (const destination of ["lost", "before", "replaced", "occupied", "retry", "dangling"]) {
      const target = path.join(root, destination);
      const request = { destination, files, signal };
      let pending = "";
      afterSave = async (receipt) => {
        await expect(fs.lstat(target)).rejects.toMatchObject({ code: "ENOENT" });
        if (receipt.split("-").length === 2) {
          return;
        }
        pending = receipt;
        if (destination === "dangling") {
          await fs.symlink("missing", target);
          return;
        }
        if (destination === "occupied") {
          await fs.mkdir(target);
          return;
        }
        sdkMocks.runSshSandboxCommand.mockImplementationOnce(async (params) => {
          if (destination !== "before" && destination !== "retry") {
            await ssh(params);
          }
          throw new Error("SSH disconnected");
        });
      };
      const publication = first.transport.publish!({
        ...request,
        checkpoint: async () => {},
      }).finally(() => {
        afterSave = undefined;
      });
      if (destination === "dangling") {
        await expect(publication).resolves.toBe("occupied");
        expect(await fs.readlink(target)).toBe("missing");
        await fs.unlink(target);
        continue;
      }
      if (destination === "occupied") {
        await expect(publication).resolves.toBe("occupied");
        expect(await fs.readdir(target)).toEqual([]);
        continue;
      }
      await expect(publication).rejects.toThrow("SSH disconnected");
      expect(pending).not.toBe("");
      expect(await publishedReceipt(second.transport, destination)).toBe(pending);
      const again = { ...request, checkpoint: async () => {} };
      if (destination === "retry") {
        await expect(second.transport.publish!(again)).resolves.toBe("verified");
        await second.transport.retire!({
          ...request,
          receipt: await publishedReceipt(second.transport, destination),
        });
        continue;
      }
      if (destination === "before") {
        await expect(fs.lstat(target)).rejects.toMatchObject({ code: "ENOENT" });
      } else {
        await expect(second.transport.publish!(again)).resolves.toBe("verified");
        if (destination === "replaced") {
          await fs.rename(target, target + "-saved");
          await fs.cp(target + "-saved", target, { recursive: true });
        }
      }
      await second.transport.retire!({ ...request, receipt: pending });
      if (destination === "replaced") {
        expect(await fs.readFile(path.join(target, "SKILL.md"), "utf8")).toBe("approved");
      } else {
        await expect(fs.lstat(target)).rejects.toMatchObject({ code: "ENOENT" });
      }
    }
    expect((await fs.readdir(root)).toSorted()).toEqual([
      "occupied",
      "ordinary",
      "replaced",
      "replaced-saved",
    ]);
  },
);

it.runIf(process.platform === "linux").each(["ro", "none"] as const)(
  "resumes an interrupted %s retirement without touching a new occupant",
  async (workspaceAccess) => {
    const { open, second, publish, root } = await remoteRetirementFixture(workspaceAccess);
    const ssh = expectDefined(sdkMocks.runSshSandboxCommand.getMockImplementation(), "guest SSH");
    const interrupt = async (destination: string, step: "mv" | "rm" | "rmdir" = "mv") => {
      const request = await publish(destination);
      const before = new Set(await fs.readdir(root));
      sdkMocks.runSshSandboxCommand.mockImplementationOnce(ssh).mockImplementationOnce((params) =>
        ssh({
          ...params,
          stdin: `${step}() { command ${step} "$@" || exit 1; exit 42; }\n` + String(params.stdin),
        }),
      );
      await expect(second.transport.retire!(request)).rejects.toThrow();
      const held = (await fs.readdir(root)).filter((name) => !before.has(name));
      expect(held).toEqual([expect.stringMatching(/^\.retiring-[a-f0-9-]+$/u)]);
      await expect(fs.stat(path.join(root, destination))).rejects.toMatchObject({ code: "ENOENT" });
      return { request, held: path.join(root, held[0]!) };
    };
    const { request, held } = await interrupt("prior");
    const recreated = await publish(request.destination);
    const retry = (await open()).transport.retire!;
    await retry(request);
    await expect(fs.stat(held)).rejects.toMatchObject({ code: "ENOENT" });
    await retry(request);
    const current = path.join(root, request.destination, "SKILL.md");
    expect(await fs.readFile(current, "utf8")).toBe("approved");
    expect(recreated.receipt).not.toBe(request.receipt);

    for (const step of ["rm", "rmdir"] as const) {
      const pending = await interrupt("after-" + step, step);
      await expect(fs.stat(path.join(pending.held, "SKILL.md"))).rejects.toMatchObject({
        code: "ENOENT",
      });
      if (step === "rm") {
        await fs.access(path.join(pending.held, "scripts/demo's command"));
      } else {
        expect(await fs.readdir(pending.held)).toEqual([]);
      }
      await fs.mkdir(path.join(root, pending.request.destination));
      const occupant = path.join(root, pending.request.destination, "operator");
      await fs.writeFile(occupant, "keep");
      await (
        await open()
      ).transport.retire!(pending.request);
      await expect(fs.stat(pending.held)).rejects.toMatchObject({ code: "ENOENT" });
      expect(await fs.readFile(occupant, "utf8")).toBe("keep");
    }
    for (const change of ["edit", "replace", "extra", "mode", "directory-mtime"]) {
      const pending = await interrupt("after-file-" + change, "rm");
      const command = path.join(pending.held, "scripts/demo's command");
      const added = path.join(pending.held, "operator");
      if (change === "edit") {
        await fs.writeFile(command, "operator");
      } else if (change === "replace") {
        await fs.rename(command, pending.held + "-original");
        await fs.copyFile(pending.held + "-original", command);
      } else if (change === "mode") {
        await fs.chmod(path.dirname(command), 0o755);
      } else if (change === "directory-mtime") {
        await fs.utimes(path.dirname(command), 1, 1);
      } else {
        await fs.writeFile(added, "keep");
      }
      await expect(retry(pending.request)).rejects.toThrow(
        "/skills/" + path.basename(pending.held),
      );
      expect(await fs.readFile(command, "utf8")).toBe(
        change === "edit" ? "operator" : "#!/bin/sh\nprintf working",
      );
      if (change === "extra") {
        expect(await fs.readFile(added, "utf8")).toBe("keep");
      }
    }

    for (const change of ["edit", "replace", "symlink", "partial"]) {
      const pending = await interrupt(change);
      const entry = path.join(pending.held, "SKILL.md");
      if (change === "edit") {
        await fs.writeFile(entry, "operator");
      } else if (change === "partial") {
        await fs.unlink(entry);
      } else {
        const original = pending.held + "-original";
        await fs.rename(pending.held, original);
        if (change === "symlink") {
          await fs.symlink(original, pending.held);
        } else {
          await fs.cp(original, pending.held, { recursive: true });
        }
      }
      await expect(retry(pending.request)).rejects.toThrow(
        "/skills/" + path.basename(pending.held),
      );
      if (change !== "partial") {
        expect(await fs.readFile(entry, "utf8")).toBe(change === "edit" ? "operator" : "approved");
      }
      await fs.access(path.join(pending.held, "scripts/demo's command"));
    }
  },
);

it.runIf(process.platform === "linux").each(["ro", "none"] as const)(
  "retires only the unchanged helper created by this remote %s workspace",
  async (workspaceAccess) => {
    const { open, first, second, files, guest, publish, root } =
      await remoteRetirementFixture(workspaceAccess);
    const previous = await publish("old");
    const current = await publish("current");
    const old = path.join(root, previous.destination);
    const entry = path.join(old, "SKILL.md");
    await withExec(first.backend, async () => {
      expect(await fs.readFile(entry, "utf8")).toBe("approved");
      expect(await fs.readFile(path.join(root, current.destination, "SKILL.md"), "utf8")).toBe(
        "approved",
      );
    });
    await expect(
      second.transport.retire!({ ...previous, signal: AbortSignal.abort() }),
    ).rejects.toThrow();
    const other = await open("agent:other-runtime-" + workspaceAccess);
    await other.transport.retire!(previous);
    await second.transport.retire!({ ...previous, receipt: current.receipt });
    expect(await fs.readFile(entry, "utf8")).toBe("approved");
    await second.transport.retire!(previous);
    await expect(fs.stat(old)).rejects.toMatchObject({ code: "ENOENT" });
    await second.transport.retire!(previous);
    expect((await fs.readdir(root)).toSorted()).toEqual(["current", "ordinary"]);

    const replaced = await publish("swapped");
    const ssh = expectDefined(sdkMocks.runSshSandboxCommand.getMockImplementation(), "guest SSH");
    sdkMocks.runSshSandboxCommand.mockImplementationOnce(ssh).mockImplementationOnce((params) => {
      const script = String(params.stdin);
      const enter = 'cd "$1"';
      const last = script.lastIndexOf(enter);
      expect(last).toBeGreaterThan(0);
      const swap = [
        "enter_replacement() {",
        '  mv "$1" ../original',
        '  cp -R ../original "$1"',
        '  printf operator > "$1/SKILL.md"',
        '  cd "$1"',
        "}",
        "",
      ].join("\n");
      return ssh({
        ...params,
        stdin:
          swap +
          script.slice(0, last) +
          'enter_replacement "$1"' +
          script.slice(last + enter.length),
      });
    });
    await second.transport.retire!(replaced);
    expect(await fs.readFile(path.join(root, "swapped/SKILL.md"), "utf8")).toBe("operator");
    expect(await fs.readFile(path.join(guest, "original/SKILL.md"), "utf8")).toBe("approved");

    for (const stage of ["remove", "move", "recreate"]) {
      const racing = await publish(stage);
      const edit = [
        'public="$2/$1"',
        "edit() {",
        '  mkdir -p "$public"',
        '  printf operator > "$public/SKILL.md"',
        "}",
        stage === "remove"
          ? 'rm() { edit; command rm "$@"; }'
          : `mv() { edit; command mv "$@"; ${stage === "recreate" ? 'mkdir "$public";' : ""} }`,
        "",
      ].join("\n");
      sdkMocks.runSshSandboxCommand
        .mockImplementationOnce(ssh)
        .mockImplementationOnce((params) => ssh({ ...params, stdin: edit + String(params.stdin) }));
      const directory = path.join(root, stage);
      if (stage === "remove") {
        await second.transport.retire!(racing);
        expect(await fs.readFile(path.join(directory, "SKILL.md"), "utf8")).toBe("operator");
        expect(await fs.readdir(directory)).toEqual(["SKILL.md"]);
        expect((await fs.readdir(root)).filter((name) => name.startsWith("."))).toEqual([]);
        continue;
      }
      const before = new Set(await fs.readdir(root));
      const error = await second.transport.retire!(racing).catch((cause: unknown) => cause);
      const retained = (await fs.readdir(root)).filter((name) => !before.has(name));
      expect(retained).toEqual([expect.stringMatching(/^\.retiring-[a-f0-9-]+$/u)]);
      expect(error).toBeInstanceOf(Error);
      expect(String(error)).toContain("/skills/" + retained[0]);
      expect(await fs.readFile(path.join(root, retained[0]!, "SKILL.md"), "utf8")).toBe("operator");
      await fs.access(path.join(root, retained[0]!, files[1]!.path));
      if (stage === "recreate") {
        expect(await fs.readdir(directory)).toEqual([]);
      } else {
        await expect(fs.stat(directory)).rejects.toMatchObject({ code: "ENOENT" });
      }
    }

    for (const mutation of ["edited", "extra", "empty-dir", "mode", "replaced"]) {
      const copy = await publish(mutation);
      const target = path.join(root, mutation);
      const doc = path.join(target, "SKILL.md");
      if (mutation === "edited") {
        await fs.writeFile(doc, "modified");
      } else if (mutation === "extra") {
        await fs.writeFile(path.join(target, "other"), "notes");
      } else if (mutation === "empty-dir") {
        await fs.mkdir(path.join(target, "scripts", "other"));
      } else if (mutation === "mode") {
        await fs.chmod(doc, 0o644);
      } else {
        const moved = path.join(guest, "saved");
        await fs.rename(target, moved);
        await fs.cp(moved, target, { recursive: true });
      }
      await second.transport.retire!(copy);
      expect(await fs.readFile(doc, "utf8")).toBe(mutation === "edited" ? "modified" : "approved");
      await fs.access(path.join(target, files[1]!.path));
    }
    expect(await fs.readFile(path.join(root, "ordinary", "keep"), "utf8")).toBe("operator");
  },
);

it.runIf(process.platform === "linux").each(["ro", "none"] as const)(
  "delivers only the selected helper after seeding a %s remote workspace",
  async (workspaceAccess) => {
    const signal = new AbortController().signal;
    const workspaceDir = await createWorkspace();
    await writeFiles(workspaceDir, { "seed.txt": "original", "bin/runner": "workspace" });
    const guest = await connectProbeGuest();
    const create = () =>
      createBackend("agent:remote-publish-" + workspaceAccess, workspaceDir, {
        mode: "remote",
        workspaceAccess,
        skillsWorkspaceDir: workspaceDir,
      });
    const first = await create();
    const second = await create();
    const f = first.skillRuntimeTransport!;
    const g = second.skillRuntimeTransport!;
    for (const transport of [f, g]) {
      await transport.prepare();
      expect(
        (await transport.runCommand({ script: 'cat "$1/bin/runner"' }, ["bin"])).stdout.toString(),
      ).toBe("workspace");
    }
    await writeFiles(guest, { "seed.txt": "guest edits", "skills/ordinary/file": "keep" });
    await writeFiles(workspaceDir, { "unrelated.txt": "not part of selection" });
    const request = {
      destination: "demo-v1",
      checkpoint: async () => {},
      signal,
      files: [
        remoteSkillFile("SKILL.md", "approved"),
        remoteSkillFile("scripts/demo's command", "#!/bin/sh\nprintf working", true),
      ],
    };
    const dir = path.join(guest, "skills", "demo-v1");
    await expect(g.verify!(request)).resolves.toBe(false);
    await expect(fs.lstat(dir)).rejects.toMatchObject({ code: "ENOENT" });
    await Promise.all([f.publish!(request), g.publish!(request)]);
    await expect(g.verify!(request)).resolves.toBe(true);
    await withExec(first, async () => {
      expect(await fs.readFile(path.join(dir, "SKILL.md"), "utf8")).toBe("approved");
      expect(execFileSync(path.join(dir, "scripts/demo's command"), { encoding: "utf8" })).toBe(
        "working",
      );
      expect(await fs.readFile(path.join(guest, "skills/ordinary/file"), "utf8")).toBe("keep");
      expect(await fs.readFile(path.join(guest, "seed.txt"), "utf8")).toBe("guest edits");
      await expect(fs.stat(path.join(guest, "unrelated.txt"))).rejects.toMatchObject({
        code: "ENOENT",
      });
    });
    expect(
      seedUploadCalls().filter(([p]) => path.basename(p.args.at(-2)) === "seed.txt"),
    ).toHaveLength(1);
    const ssh = expectDefined(sdkMocks.runSshSandboxCommand.getMockImplementation(), "guest SSH");
    for (const winner of ["identical", "changed", "linked", "empty"]) {
      const destination = "concurrent-" + winner;
      const target = path.join(guest, "skills", destination);
      sdkMocks.runSshSandboxCommand.mockImplementationOnce(async (params) => {
        const missing = await ssh(params);
        expect(missing.stdout.toString()).toBe("missing");
        if (winner === "linked") {
          await fs.symlink(dir, target);
        } else if (winner === "empty") {
          await fs.mkdir(target);
        } else {
          await fs.cp(dir, target, { recursive: true });
          if (winner === "changed") {
            await fs.writeFile(path.join(target, "SKILL.md"), "guest copy");
          }
        }
        return missing;
      });
      const result = g.publish!({ ...request, destination });
      await expect(result).resolves.toBe(winner === "identical" ? "verified" : "occupied");
      expect((await fs.lstat(target)).isSymbolicLink()).toBe(winner === "linked");
      if (winner === "empty") {
        expect(await fs.readdir(target)).toEqual([]);
        continue;
      }
      expect(await fs.readFile(path.join(target, "SKILL.md"), "utf8")).toBe(
        winner === "changed" ? "guest copy" : "approved",
      );
    }
    const interrupted = { ...request, destination: "interrupted" };
    sdkMocks.runSshSandboxCommand
      .mockImplementationOnce(ssh)
      .mockImplementationOnce(ssh)
      .mockImplementationOnce((params) =>
        ssh({
          ...params,
          stdin:
            'mkdir() { test "$1" != ./scripts && command mkdir "$@"; }\n' + String(params.stdin),
        }),
      );
    await expect(g.publish!(interrupted)).rejects.toThrow();
    await expect(
      fs.lstat(path.join(guest, "skills", interrupted.destination, "SKILL.md")),
    ).rejects.toMatchObject({
      code: "ENOENT",
    });
    await expect(g.verify!(interrupted)).resolves.toBe(false);
    const unpublished = (await fs.readdir(path.join(guest, "skills"))).filter((name) =>
      name.startsWith(".publishing-"),
    );
    expect(unpublished).toHaveLength(1);
    const partial = path.join(guest, "skills", unpublished[0]!);
    expect(await fs.readdir(partial)).toEqual([]);
    await expect(g.publish!(interrupted)).resolves.toBe("verified");
    await expect(fs.lstat(partial)).rejects.toMatchObject({ code: "ENOENT" });
    const replaced = { ...request, destination: "replaced" };
    const replaceAfterEntering = (name: string) =>
      [
        "cd() {",
        '  command cd "$@" || return 1',
        `  if test -d ../detached-${name}; then return 0; fi`,
        `  mv "../\${2:-$1}" ../detached-${name}`,
        `  mkdir ../${name}`,
        "}",
        "",
      ].join("\n");
    sdkMocks.runSshSandboxCommand
      .mockImplementationOnce(ssh)
      .mockImplementationOnce(ssh)
      .mockImplementationOnce((params) =>
        ssh({
          ...params,
          stdin: replaceAfterEntering(replaced.destination) + String(params.stdin),
        }),
      );
    await expect(g.publish!(replaced)).rejects.toThrow(/could not stage/);
    expect(await fs.readdir(path.join(guest, "skills", "replaced"))).toEqual([]);
    expect(await fs.readdir(path.join(guest, "skills", "detached-replaced"))).toEqual([]);
    const verifying = { ...request, destination: "verifying" };
    await fs.cp(dir, path.join(guest, "skills/verifying"), { recursive: true });
    sdkMocks.runSshSandboxCommand.mockImplementationOnce((params) =>
      ssh({ ...params, stdin: replaceAfterEntering(verifying.destination) + String(params.stdin) }),
    );
    await expect(g.publish!(verifying)).resolves.toBe("occupied");
    expect(await fs.readdir(path.join(guest, "skills/verifying"))).toEqual([]);
    expect(await fs.readFile(path.join(guest, "skills/detached-verifying/SKILL.md"), "utf8")).toBe(
      "approved",
    );
    await fs.writeFile(path.join(dir, "SKILL.md"), "locally changed");
    await expect(g.verify!(request)).resolves.toBe(false);
    await expect(g.publish!(request)).resolves.toBe("occupied");
    expect(await fs.readFile(path.join(dir, "SKILL.md"), "utf8")).toBe("locally changed");
    await expect(
      f.publish!({ ...request, destination: "demo-v2", signal: AbortSignal.abort() }),
    ).rejects.toThrow();
    await expect(
      f.publish!({
        ...request,
        destination: "demo-v3",
        files: [{ ...request.files[0]!, sha256: "0".repeat(64) }],
      }),
    ).rejects.toThrow();
    expect((await fs.readdir(path.join(guest, "skills"))).toSorted()).toEqual([
      "concurrent-changed",
      "concurrent-empty",
      "concurrent-identical",
      "concurrent-linked",
      "demo-v1",
      "detached-replaced",
      "detached-verifying",
      "interrupted",
      "ordinary",
      "replaced",
      "verifying",
    ]);

    const binary = {
      ...request,
      destination: "asset",
      files: [...request.files, remoteSkillFile("icon", "\x00\x01'\\\xff")],
    };
    await expect(g.publish!(binary)).resolves.toBe("verified");
    expect(await fs.readFile(path.join(guest, "skills/asset/icon"))).toEqual(
      binary.files.at(-1)!.bytes,
    );
    const replaceSkills = [
      "cd() {",
      '  command cd "$@" || return 1',
      "  mv ../../skills ../../saved",
      "  mkdir ../../skills",
      "}",
      "",
    ].join("\n");
    sdkMocks.runSshSandboxCommand
      .mockImplementationOnce(ssh)
      .mockImplementationOnce(ssh)
      .mockImplementationOnce((params) =>
        ssh({ ...params, stdin: replaceSkills + String(params.stdin) }),
      );
    await expect(g.publish!({ ...request, destination: "renamed-root" })).rejects.toThrow();
    expect(await fs.readdir(path.join(guest, "skills"))).toEqual([]);
    const saved = path.join(guest, "saved");
    const abandoned = (await fs.readdir(saved)).filter((name) => name.startsWith(".publishing-"));
    expect(abandoned).toHaveLength(1);
    expect(await fs.readdir(path.join(saved, abandoned[0]!))).toEqual([]);
    await expect(fs.lstat(path.join(saved, "renamed-root"))).rejects.toMatchObject({
      code: "ENOENT",
    });

    const tools = await createWorkspace("minimal-image");
    for (const utility of ["mkdir", "find", "stat", "chmod", "wc", "mv", "rm", "rmdir"]) {
      const command = execFileSync("sh", ["-c", 'command -v "$1"', "lookup", utility], {
        encoding: "utf8",
      }).trim();
      await fs.symlink(command, path.join(tools, utility));
    }
    sdkMocks.runSshSandboxCommand.mockImplementation((params) =>
      ssh({ ...params, stdin: "PATH=" + shellEscape(tools) + "\n" + String(params.stdin) }),
    );
    const minimal = {
      ...request,
      destination: "minimal",
      files: [
        ...request.files,
        remoteSkillFile("empty", ""),
        remoteSkillFile("sample", "one\\two\n\nthree's $PATH\n\n"),
      ],
    };
    await expect(g.publish!(minimal)).resolves.toBe("verified");
    const owned = await publishedReceipt(g, minimal.destination);
    await expect(g.publish!(minimal)).resolves.toBe("verified");
    await expect(g.verify!(minimal)).resolves.toBe(true);
    const sample = path.join(guest, "skills/minimal/sample");
    expect(await fs.readFile(sample, "utf8")).toBe("one\\two\n\nthree's $PATH\n\n");
    await fs.writeFile(sample, "one\\two\n\nother's $PATH\n\n");
    await expect(g.verify!(minimal)).resolves.toBe(false);
    await expect(g.publish!(minimal)).resolves.toBe("occupied");
    await f.retire!({ destination: minimal.destination, signal, receipt: owned });
    expect(await fs.readFile(sample, "utf8")).toContain("other's");
    const clean = { ...minimal, destination: "minimal-clean" };
    await expect(g.publish!(clean)).resolves.toBe("verified");
    await f.retire!({
      destination: clean.destination,
      signal,
      receipt: await publishedReceipt(f, clean.destination),
    });
    expect((await g.listPublished!()).has(clean.destination)).toBe(false);
    await expect(fs.lstat(path.join(guest, "skills", clean.destination))).rejects.toMatchObject({
      code: "ENOENT",
    });

    await fs.unlink(path.join(tools, "stat"));
    await fs.writeFile(path.join(tools, "stat"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
    const unowned = { ...minimal, destination: "no-formatted-stat" };
    const published = path.join(guest, "skills", unowned.destination);
    await expect(g.publish!(unowned)).rejects.toThrow();
    await expect(fs.lstat(published)).rejects.toMatchObject({ code: "ENOENT" });
    await fs.writeFile(sample, "one\\two\n\nthree's $PATH\n\n");
    await fs.cp(path.dirname(sample), published, { recursive: true });
    await expect(g.publish!(unowned)).resolves.toBe("verified");
    expect(await fs.readFile(path.join(published, "SKILL.md"), "utf8")).toBe("approved");
    await fs.appendFile(path.join(published, "SKILL.md"), "\0");
    await expect(g.publish!(unowned)).resolves.toBe("occupied");
  },
);

it.runIf(process.platform === "linux")(
  "does not follow a populated guest's skills link or reset its workspace",
  async ({ signal }) => {
    const workspaceDir = await createWorkspace();
    await writeFiles(workspaceDir, { "unrelated.txt": "host" });
    const guest = await connectProbeGuest();
    const elsewhere = await createWorkspace("unrelated");
    await fs.symlink(elsewhere, path.join(guest, "skills"), "dir");
    const backend = await createBackend("agent:remote-link", workspaceDir, {
      mode: "remote",
      workspaceAccess: "none",
      skillsWorkspaceDir: workspaceDir,
    });
    const transport = backend.skillRuntimeTransport!;
    await transport.prepare();
    await transport.runCommand({ script: "true" });
    const bytes = Buffer.from("private");
    await expect(
      transport.publish!({
        destination: "demo",
        signal,
        files: [
          {
            path: "SKILL.md",
            bytes,
            executable: false,
            sha256: createHash("sha256").update(bytes).digest("hex"),
          },
        ],
      }),
    ).rejects.toThrow();
    expect(seedUploadCalls()).toHaveLength(0);
    expect(await fs.readdir(elsewhere)).toEqual([]);
    expect((await fs.lstat(path.join(guest, "skills"))).isSymbolicLink()).toBe(true);
  },
);

it("refreshes materialized skills once per handle, not between remote operations", async () => {
  const skillsWorkspaceDir = await createWorkspace("remote-skills");
  await writeFiles(skillsWorkspaceDir, { "skills/demo/SKILL.md": "# Demo\n" });
  const backend = await createAdoptedRemoteBackend("1\n", skillsWorkspaceDir);
  await withExec(backend, undefined, "first");
  const initialUploads = seedUploadCalls().length;
  expect(initialUploads).toBeGreaterThan(0);
  const initialClears = sshCalls("rm -rf").length;
  expect(initialClears).toBeGreaterThan(0);
  await backend.runShellCommand?.({ script: "printf file-operation", args: [] });
  await withExec(backend, () => {
    expect(seedUploadCalls()).toHaveLength(initialUploads);
    expect(sshCalls("rm -rf")).toHaveLength(initialClears);
  });
});

it("keeps publication metadata off the remote-mode initialization path", async () => {
  const skillsWorkspaceDir = await createWorkspace("remote-publication");
  await writeFiles(skillsWorkspaceDir, { "skills/demo/SKILL.md": "# Remote\n" });
  const publicationStore = createMemoryPublicationStore();
  const backend = await createAdoptedRemoteBackend("1\n", skillsWorkspaceDir, publicationStore);
  expect(publicationStore.lookupAttempts).toBe(0);
  await withExec(backend, undefined, "first");
  expect(publicationStore.lookupAttempts).toBe(0);
  expect(publicationStore.registerAttempts).toBe(0);
  expect(publicationStore.deleteAttempts).toBe(0);
});

it.each(["creator", "another handle"])(
  "seeds a new prepopulated remote sandbox once when the %s executes first",
  async (first) => {
    const workspaceDir = await createWorkspace("image-workspace");
    await writeFiles(workspaceDir, { "seed.txt": "seed" });
    const skillsWorkspaceDir = await createWorkspace("image-skills");
    const make = () =>
      createBackend("agent:image-" + first, workspaceDir, { mode: "remote", skillsWorkspaceDir });
    const creator = await make();
    const other = await make();
    cliMocks.runOpenShellCli.mockResolvedValueOnce(cliResult("", "sandbox not found", 1));
    sdkMocks.runSshSandboxCommand.mockImplementation(async ({ remoteCommand }) =>
      sshResult(String(remoteCommand).includes("ls -A") ? "1\n" : ""),
    );
    await creator.skillRuntimeTransport!.prepare();
    expect(seedUploadCalls()).toHaveLength(0);
    const seeds = () =>
      seedUploadCalls().filter(([{ args }]) => args.at(-2)?.endsWith("/seed.txt"));
    await withExec(first === "creator" ? creator : other);
    expect(seeds()).toHaveLength(1);
    await withExec(first === "creator" ? other : creator);
    expect(seeds()).toHaveLength(1);
  },
);

it("expires a waiting runtime check without disturbing an active mirror command", async () => {
  const workspace = await createWorkspace("busy-runtime");
  const skillsWorkspaceDir = await createWorkspace("busy-skills");
  const make = () =>
    createBackend("agent:busy-runtime", workspace, { mode: "mirror", skillsWorkspaceDir });
  const first = await make();
  const next = await make();
  const transport = next.skillRuntimeTransport!;
  await withExec(first, async () => {
    const before = cliActions();
    const uploads = seedUploadCalls().length;
    const signal = AbortSignal.timeout(25);
    await expect(transport.prepare(signal)).rejects.toMatchObject({ name: "TimeoutError" });
    expect(cliActions()).toEqual(before);
    expect(seedUploadCalls()).toHaveLength(uploads);
  });
  const calls = cliCalls("get").length;
  await transport.prepare();
  expect(cliCalls("get")).toHaveLength(calls + 1);
});

it("cancels admission while the existing sandbox operation keeps its workspace lease", async () => {
  const dir = await createWorkspace("cancel-runtime");
  const skillsWorkspaceDir = await createWorkspace("cancel-skills");
  const make = async () =>
    (await createBackend("agent:cancel-runtime", dir, { mode: "remote", skillsWorkspaceDir }))
      .skillRuntimeTransport!;
  const active = await make();
  const waiting = await make();
  const started = createDeferred<void>();
  const finish = createDeferred<void>();
  cliMocks.runOpenShellCli.mockImplementationOnce(async () => {
    started.resolve();
    await finish.promise;
    return cliResult();
  });
  const controller = new AbortController();
  const cancellation = new Error("admission cancelled");
  const settled = active.prepare(controller.signal).then(
    () => null,
    (error: unknown) => error,
  );
  await started.promise;
  const next = waiting.prepare();
  try {
    controller.abort(cancellation);
    expect(await Promise.race([settled, setImmediate()])).toBe(cancellation);
    expect(cliCalls("get")).toHaveLength(1);
  } finally {
    finish.resolve();
    await Promise.all([settled, next]);
  }
  expect(cliCalls("get")).toHaveLength(2);
  expect(seedUploadCalls()).toHaveLength(0);
});

it("rechecks the remote workspace when another handle seeds it after a runtime probe", async () => {
  const skillsWorkspaceDir = await createWorkspace("concurrent-skills");
  const probing = await createAdoptedRemoteBackend("0\n", skillsWorkspaceDir);
  const publishing = await createAdoptedRemoteBackend("0\n");
  let seeded = false;
  sdkMocks.runSshSandboxCommand.mockImplementation(async ({ remoteCommand }) =>
    sshResult(String(remoteCommand).includes("ls -A") ? (seeded ? "1\n" : "0\n") : ""),
  );
  cliMocks.runOpenShellCli.mockImplementation(async ({ args }: { args: string[] }) => {
    if (args[1] === "upload" && args.at(-2)?.endsWith("/seed.txt")) {
      seeded = true;
    }
    return cliResult();
  });
  await probing.skillRuntimeTransport!.prepare();
  await withExec(publishing);
  expect(seeded).toBe(true);
  await withExec(probing);
  expect(seedUploadCalls().filter(([{ args }]) => args.at(-2)?.endsWith("/seed.txt"))).toHaveLength(
    1,
  );
});

it("serializes initial seed publication across handles without serializing later commands", async () => {
  const first = await createAdoptedRemoteBackend("0\n");
  const second = await createAdoptedRemoteBackend();
  const seedStarted = createDeferred<void>();
  const releaseSeed = createDeferred<void>();
  let seeded = false;
  sdkMocks.runSshSandboxCommand.mockImplementation(async ({ remoteCommand }) =>
    sshResult(String(remoteCommand).includes("ls -A") ? (seeded ? "1\n" : "0\n") : ""),
  );
  cliMocks.runOpenShellCli.mockImplementation(async ({ args }: { args: string[] }) => {
    if (args[1] === "upload") {
      seedStarted.resolve();
      await releaseSeed.promise;
      seeded = true;
    }
    return cliResult();
  });
  const held = startExec(first, "first");
  let next: ReturnType<typeof startExec> | undefined;
  try {
    await Promise.race([seedStarted.promise, held.pending]);
    let secondStarted = false;
    next = startExec(second, "second");
    const secondPreparation = next.pending.then((prepared) => {
      secondStarted = true;
      return prepared;
    });
    void secondPreparation.catch(() => {});
    try {
      await setImmediate();
      expect(cliCalls("get")).toHaveLength(1);
      expect(secondStarted).toBe(false);
    } finally {
      releaseSeed.resolve();
    }
    await held.pending;
    await secondPreparation;
    const uploads = seedUploadCalls();
    expect(uploads).toHaveLength(1);
    expect(uploads[0]?.[0]).toMatchObject({
      args: expect.arrayContaining([expect.stringMatching(/\/seed\.txt$/), "/sandbox/"]),
    });
  } finally {
    releaseSeed.resolve();
    try {
      await held.finish();
    } finally {
      await next?.finish();
    }
  }
});

it("keeps the last settled skills publication through failed staging and upload", async () => {
  const workspaceDir = await createWorkspace();
  const skillsWorkspaceDir = await createWorkspace("skills-state");
  await fs.rm(skillsWorkspaceDir, { recursive: true });
  const backend = await createBackend("agent:skills-state-publication", workspaceDir, {
    skillsWorkspaceDir,
    workspaceAccess: "rw",
  });
  const sandbox = createSandboxTestContext({
    overrides: {
      backendId: "openshell",
      workspaceDir,
      agentWorkspaceDir: workspaceDir,
      containerWorkdir: backend.workdir,
      backend,
      skillsWorkspaceDir,
      workspaceAccess: "rw",
    },
  });
  const bridge = expectDefined(
    backend.createFsBridge?.({ sandbox }),
    "skills publication state bridge",
  );
  const admission = expectDefined(bridge.copySourceAdmission, "copy source admission");
  const statCopySource = (params: Parameters<NonNullable<typeof bridge.statCopySource>>[0]) => {
    const result = bridge.statCopySource?.(params);
    if (!result) {
      throw new Error("copy source stat is required");
    }
    return result;
  };
  const rootPath = "/sandbox/.openclaw/sandbox-skills";

  await withExec(backend);
  await expect(
    admission.readDirectory({ filePath: rootPath, expectedPolicyPath: rootPath }),
  ).resolves.toEqual([]);

  await writeFiles(skillsWorkspaceDir, { "skills/demo/SKILL.md": "# Demo\n" });
  const originalReaddir = fs.readdir.bind(fs);
  const readdirSpy = vi.spyOn(fs, "readdir").mockImplementation((async (
    directory: Parameters<typeof fs.readdir>[0],
    options?: Parameters<typeof fs.readdir>[1],
  ) => {
    if (
      String(directory).includes("openclaw-openshell-upload-") &&
      String(directory).includes("sandbox-skills")
    ) {
      throw new Error("skills stage failed");
    }
    return options === undefined
      ? await originalReaddir(directory)
      : await originalReaddir(directory, options);
  }) as typeof fs.readdir);
  try {
    await expect(prepare(backend)).rejects.toThrow("skills stage failed");
  } finally {
    readdirSpy.mockRestore();
  }
  await expect(
    admission.readDirectory({ filePath: rootPath, expectedPolicyPath: rootPath }),
  ).resolves.toEqual([]);

  const defaultCliImplementation = cliMocks.runOpenShellCli.getMockImplementation();
  let failSkillsUpload = true;
  let failWorkspaceUpload = false;
  let failZetaUpload = false;
  cliMocks.runOpenShellCli.mockImplementation(async ({ args }: { args: string[] }) => {
    if (failSkillsUpload && args.some((arg) => arg.includes(".openclaw/sandbox-skills"))) {
      throw new Error("skills upload failed");
    }
    if (failWorkspaceUpload && args.some((arg) => arg.endsWith("workspace-note.txt"))) {
      throw new Error("workspace upload failed");
    }
    if (failZetaUpload && args.some((arg) => arg.endsWith("zeta.txt"))) {
      throw new Error("zeta upload failed");
    }
    return cliResult();
  });
  try {
    await expect(prepare(backend)).rejects.toThrow("skills upload failed");
    await expect(statCopySource({ filePath: rootPath })).resolves.toMatchObject({
      type: "directory",
    });
    await expect(
      statCopySource({ filePath: `${rootPath}/skills/demo/SKILL.md` }),
    ).resolves.toMatchObject({
      type: "file",
    });
    await expect(
      admission.readDirectory({ filePath: rootPath, expectedPolicyPath: rootPath }),
    ).rejects.toThrow("publication is incomplete");
    failSkillsUpload = false;
    await withExec(backend);
    await expect(
      admission.readDirectory({ filePath: rootPath, expectedPolicyPath: rootPath }),
    ).resolves.toEqual([{ name: "skills", isDirectory: true, isFile: false }]);
    await writeFiles(workspaceDir, { "workspace-note.txt": "note" });
    failWorkspaceUpload = true;
    await expect(prepare(backend)).rejects.toThrow("workspace upload failed");
    failWorkspaceUpload = false;
    await expect(statCopySource({ filePath: rootPath })).resolves.toBeNull();
    await expect(
      admission.readDirectory({ filePath: rootPath, expectedPolicyPath: rootPath }),
    ).rejects.toThrow("file not found");
    const attachedBackend = await createBackend("agent:skills-state-publication", workspaceDir, {
      skillsWorkspaceDir,
      workspaceAccess: "rw",
    });
    const attachedSandbox = createSandboxTestContext({
      overrides: {
        backendId: "openshell",
        workspaceDir,
        agentWorkspaceDir: workspaceDir,
        containerWorkdir: attachedBackend.workdir,
        backend: attachedBackend,
        skillsWorkspaceDir,
        workspaceAccess: "rw",
      },
    });
    const attachedBridge = expectDefined(
      attachedBackend.createFsBridge?.({ sandbox: attachedSandbox }),
      "attached skills publication state bridge",
    );
    const attachedAdmission = expectDefined(
      attachedBridge.copySourceAdmission,
      "attached copy source admission",
    );
    await expect(
      attachedAdmission.readDirectory({ filePath: rootPath, expectedPolicyPath: rootPath }),
    ).rejects.toThrow("file not found");
    const otherRuntimeBackend = await createBackend(
      "agent:skills-state-publication",
      workspaceDir,
      {
        skillsWorkspaceDir,
        workspaceAccess: "rw",
        gateway: "other-gateway",
      },
    );
    const otherRuntimeSandbox = createSandboxTestContext({
      overrides: {
        backendId: "openshell",
        workspaceDir,
        agentWorkspaceDir: workspaceDir,
        containerWorkdir: otherRuntimeBackend.workdir,
        backend: otherRuntimeBackend,
        skillsWorkspaceDir,
        workspaceAccess: "rw",
      },
    });
    const uploadsBeforeOtherRuntime = seedUploadCalls().length;
    const otherRuntimeBridge = expectDefined(
      otherRuntimeBackend.createFsBridge?.({ sandbox: otherRuntimeSandbox }),
      "other runtime skills publication state bridge",
    );
    const otherRuntimeAdmission = expectDefined(
      otherRuntimeBridge.copySourceAdmission,
      "other runtime copy source admission",
    );
    await expect(
      otherRuntimeAdmission.readDirectory({ filePath: rootPath, expectedPolicyPath: rootPath }),
    ).rejects.toThrow("publication is incomplete");
    expect(seedUploadCalls()).toHaveLength(uploadsBeforeOtherRuntime);
    await withExec(backend);
    await expect(
      admission.readDirectory({ filePath: rootPath, expectedPolicyPath: rootPath }),
    ).resolves.toEqual([{ name: "skills", isDirectory: true, isFile: false }]);
    await expect(
      attachedAdmission.readDirectory({ filePath: rootPath, expectedPolicyPath: rootPath }),
    ).resolves.toEqual([{ name: "skills", isDirectory: true, isFile: false }]);
    await writeFiles(skillsWorkspaceDir, { "zeta.txt": "zeta" });
    failZetaUpload = true;
    await expect(prepare(backend)).rejects.toThrow("zeta upload failed");
    failZetaUpload = false;
    await expect(statCopySource({ filePath: rootPath })).resolves.toMatchObject({
      type: "directory",
    });
    await expect(
      admission.readDirectory({ filePath: rootPath, expectedPolicyPath: rootPath }),
    ).rejects.toThrow("publication is incomplete");
    await expect(
      attachedAdmission.readDirectory({ filePath: rootPath, expectedPolicyPath: rootPath }),
    ).rejects.toThrow("publication is incomplete");
    await withExec(backend);
    await expect(
      admission.readDirectory({ filePath: rootPath, expectedPolicyPath: rootPath }),
    ).resolves.toEqual([
      { name: "skills", isDirectory: true, isFile: false },
      { name: "zeta.txt", isDirectory: false, isFile: true },
    ]);
    const defaultSshImplementation = sdkMocks.runSshSandboxCommand.getMockImplementation();
    if (!defaultSshImplementation) {
      throw new Error("ssh mock implementation is required");
    }
    sdkMocks.runSshSandboxCommand.mockImplementation(async (params) => {
      const command = String(params.remoteCommand);
      if (
        command.includes('find "$1" -mindepth 1 -maxdepth 1 -exec rm -rf -- {} +') &&
        !command.includes(".openclaw/sandbox-skills")
      ) {
        throw new Error("workspace clear failed");
      }
      return await defaultSshImplementation(params);
    });
    try {
      await expect(prepare(backend)).rejects.toThrow("workspace clear failed");
    } finally {
      sdkMocks.runSshSandboxCommand.mockImplementation(defaultSshImplementation);
    }
    await expect(statCopySource({ filePath: rootPath })).resolves.toMatchObject({
      type: "directory",
    });
    await expect(
      admission.readDirectory({ filePath: rootPath, expectedPolicyPath: rootPath }),
    ).rejects.toThrow("publication is incomplete");
  } finally {
    cliMocks.runOpenShellCli.mockImplementation(
      defaultCliImplementation ?? (async () => cliResult()),
    );
  }
});

it("fails skills copies closed without recorded publication while ordinary copies stay independent", async () => {
  const workspaceDir = await createWorkspace();
  await writeFiles(workspaceDir, { "workspace-note.txt": "note" });
  const skillsWorkspaceDir = await createWorkspace("skills-unrecorded");
  await writeFiles(skillsWorkspaceDir, { "skills/demo/SKILL.md": "# Demo\n" });
  const backend = await createBackend("agent:skills-unrecorded", workspaceDir, {
    skillsWorkspaceDir,
    workspaceAccess: "rw",
    gateway: "unrecorded-runtime",
  });
  const sandbox = createSandboxTestContext({
    overrides: {
      backendId: "openshell",
      workspaceDir,
      agentWorkspaceDir: workspaceDir,
      containerWorkdir: backend.workdir,
      backend,
      skillsWorkspaceDir,
      workspaceAccess: "rw",
    },
  });
  const bridge = expectDefined(
    backend.createFsBridge?.({ sandbox }),
    "missing skills publication state bridge",
  );
  const admission = expectDefined(bridge.copySourceAdmission, "missing publication admission");
  const ordinaryPath = "/sandbox/workspace-note.txt";
  await expect(bridge.statCopySource?.({ filePath: ordinaryPath })).resolves.toMatchObject({
    type: "file",
  });
  await expect(
    bridge.readFile({ filePath: ordinaryPath, expectedPolicyPath: ordinaryPath }),
  ).resolves.toEqual(Buffer.from("note"));
  const rootPath = "/sandbox/.openclaw/sandbox-skills";
  await expect(bridge.statCopySource?.({ filePath: rootPath })).resolves.toMatchObject({
    type: "directory",
  });
  await expect(
    bridge.statCopySource?.({ filePath: `${rootPath}/skills/demo/SKILL.md` }),
  ).resolves.toMatchObject({
    type: "file",
  });
  await expect(
    admission.readDirectory({ filePath: rootPath, expectedPolicyPath: rootPath }),
  ).rejects.toThrow("publication is incomplete");
  await expect(
    bridge.readFile({
      filePath: `${rootPath}/skills/demo/SKILL.md`,
      expectedPolicyPath: `${rootPath}/skills/demo/SKILL.md`,
    }),
  ).rejects.toThrow("publication is incomplete");
  expect(seedUploadCalls()).toHaveLength(0);
});

it("keeps completed skills uploads readable during metadata failure and retries without republishing", async () => {
  const workspaceDir = await createWorkspace();
  const skillsWorkspaceDir = await createWorkspace("skills-upload-retry");
  await writeFiles(skillsWorkspaceDir, { "demo/SKILL.md": "published" });
  const publicationStore = createMemoryPublicationStore();
  publicationStore.failRegister = true;
  const backend = await createBackend("agent:skills-upload-retry", workspaceDir, {
    skillsWorkspaceDir,
    workspaceAccess: "rw",
    gateway: "upload-retry",
    publicationStore,
  });
  await withExec(backend);
  const uploads = seedUploadCalls().length;
  expect(uploads).toBeGreaterThan(0);
  const sandbox = createSandboxTestContext({
    overrides: {
      backendId: "openshell",
      workspaceDir,
      agentWorkspaceDir: workspaceDir,
      containerWorkdir: backend.workdir,
      backend,
      skillsWorkspaceDir,
      workspaceAccess: "rw",
    },
  });
  const bridge = expectDefined(backend.createFsBridge?.({ sandbox }), "published bridge");
  const admission = expectDefined(bridge.copySourceAdmission, "published admission");
  const filePath = "/sandbox/.openclaw/sandbox-skills/demo/SKILL.md";
  const read = async () => {
    const paths = await admission.resolvePolicyPaths({ filePath });
    return bridge.readFile({ filePath, expectedPolicyPath: paths[0], expectedPolicyPaths: paths });
  };
  await expect(read()).resolves.toEqual(Buffer.from("published"));
  expect(publicationStore.values.size).toBe(0);
  publicationStore.failRegister = false;
  await expect(read()).resolves.toEqual(Buffer.from("published"));
  expect([...publicationStore.values.values()]).toEqual(["uploaded"]);
  const attempts = publicationStore.registerAttempts;
  await expect(read()).resolves.toEqual(Buffer.from("published"));
  expect(publicationStore.registerAttempts).toBe(attempts);
  expect(seedUploadCalls()).toHaveLength(uploads);
});

it("restores a settled uploaded skills view for a fresh handle without guest work", async () => {
  const workspaceDir = await createWorkspace();
  await writeFiles(workspaceDir, { "workspace-note.txt": "note" });
  const skillsWorkspaceDir = await createWorkspace("skills-persisted-upload");
  await writeFiles(skillsWorkspaceDir, { "skills/demo/SKILL.md": "# Demo\n" });
  const publicationStore = createMemoryPublicationStore();
  const backend = await createBackend("agent:skills-persisted-upload", workspaceDir, {
    skillsWorkspaceDir,
    workspaceAccess: "rw",
    gateway: "persisted-upload",
    publicationStore,
  });
  await withExec(backend);
  const uploadsBeforeFreshHandle = seedUploadCalls().length;
  expect(uploadsBeforeFreshHandle).toBeGreaterThan(0);
  const freshBackend = await createBackend("agent:skills-persisted-upload", workspaceDir, {
    skillsWorkspaceDir,
    workspaceAccess: "rw",
    gateway: "persisted-upload",
    publicationStore,
    registeredRuntimeIds: [backend.runtimeId],
  });
  expect(freshBackend.runtimeId).toBe(backend.runtimeId);
  const freshSandbox = createSandboxTestContext({
    overrides: {
      backendId: "openshell",
      workspaceDir,
      agentWorkspaceDir: workspaceDir,
      containerWorkdir: freshBackend.workdir,
      backend: freshBackend,
      skillsWorkspaceDir,
      workspaceAccess: "rw",
    },
  });
  const freshBridge = expectDefined(
    freshBackend.createFsBridge?.({ sandbox: freshSandbox }),
    "persisted upload bridge",
  );
  const admission = expectDefined(freshBridge.copySourceAdmission, "persisted upload admission");
  const rootPath = "/sandbox/.openclaw/sandbox-skills";
  await expect(
    admission.readDirectory({ filePath: rootPath, expectedPolicyPath: rootPath }),
  ).resolves.toEqual([{ name: "skills", isDirectory: true, isFile: false }]);
  await expect(
    freshBridge.readFile({
      filePath: `${rootPath}/skills/demo/SKILL.md`,
      expectedPolicyPath: `${rootPath}/skills/demo/SKILL.md`,
    }),
  ).resolves.toEqual(Buffer.from("# Demo\n"));
  expect(seedUploadCalls()).toHaveLength(uploadsBeforeFreshHandle);
});

it("reconciles a completed empty skills clear after metadata writes recover", async () => {
  const workspaceDir = await createWorkspace();
  const skillsWorkspaceDir = path.join(await createWorkspace("empty-clear"), "missing");
  const publicationStore = createMemoryPublicationStore();
  publicationStore.failRegister = true;
  const backend = await createBackend("agent:empty-clear", workspaceDir, {
    skillsWorkspaceDir,
    workspaceAccess: "rw",
    gateway: "empty-clear",
    publicationStore,
  });
  await withExec(backend);
  const sandbox = createSandboxTestContext({
    overrides: {
      backendId: "openshell",
      backend,
      workspaceDir,
      agentWorkspaceDir: workspaceDir,
      containerWorkdir: backend.workdir,
      skillsWorkspaceDir,
      workspaceAccess: "rw",
    },
  });
  const admission = expectDefined(
    backend.createFsBridge?.({ sandbox }).copySourceAdmission,
    "empty admission",
  );
  const filePath = "/sandbox/.openclaw/sandbox-skills";
  const list = async () => {
    const paths = await admission.resolvePolicyPaths({ filePath, recursive: true });
    return admission.readDirectory({
      filePath,
      expectedPolicyPath: paths[0],
      expectedPolicyPaths: paths,
    });
  };
  await expect(list()).resolves.toEqual([]);
  expect(publicationStore.values.size).toBe(0);
  publicationStore.failRegister = false;
  await expect(list()).resolves.toEqual([]);
  expect([...publicationStore.values.values()]).toEqual(["empty"]);
});

it("restores a settled empty skills root for a fresh handle without guest work", async () => {
  const workspaceDir = await createWorkspace();
  const missingSkillsDir = path.join(await createWorkspace("skills-state-empty"), "missing");
  const publicationStore = createMemoryPublicationStore();
  const backend = await createBackend("agent:skills-persisted-empty", workspaceDir, {
    skillsWorkspaceDir: missingSkillsDir,
    workspaceAccess: "rw",
    gateway: "persisted-empty",
    publicationStore,
  });
  await withExec(backend);
  const uploadsBeforeFreshHandle = seedUploadCalls().length;
  const freshBackend = await createBackend("agent:skills-persisted-empty", workspaceDir, {
    skillsWorkspaceDir: missingSkillsDir,
    workspaceAccess: "rw",
    gateway: "persisted-empty",
    publicationStore,
    registeredRuntimeIds: [backend.runtimeId],
  });
  expect(freshBackend.runtimeId).toBe(backend.runtimeId);
  const freshSandbox = createSandboxTestContext({
    overrides: {
      backendId: "openshell",
      workspaceDir,
      agentWorkspaceDir: workspaceDir,
      containerWorkdir: freshBackend.workdir,
      backend: freshBackend,
      skillsWorkspaceDir: missingSkillsDir,
      workspaceAccess: "rw",
    },
  });
  const freshBridge = expectDefined(
    freshBackend.createFsBridge?.({ sandbox: freshSandbox }),
    "persisted empty bridge",
  );
  const admission = expectDefined(freshBridge.copySourceAdmission, "persisted empty admission");
  const rootPath = "/sandbox/.openclaw/sandbox-skills";
  await expect(freshBridge.statCopySource?.({ filePath: rootPath })).resolves.toMatchObject({
    type: "directory",
  });
  await expect(
    admission.readDirectory({ filePath: rootPath, expectedPolicyPath: rootPath }),
  ).resolves.toEqual([]);
  await expect(
    admission.readDirectory({
      filePath: "/sandbox/.openclaw",
      expectedPolicyPath: "/sandbox/.openclaw",
    }),
  ).resolves.toEqual([{ name: "sandbox-skills", isDirectory: true, isFile: false }]);
  expect(seedUploadCalls()).toHaveLength(uploadsBeforeFreshHandle);
});

it("inspects legacy publication through a read-only guest probe for a registered runtime", async () => {
  const workspaceDir = await createWorkspace();
  const skillsWorkspaceDir = await createWorkspace("skills-legacy");
  await writeFiles(skillsWorkspaceDir, { "skills/demo/SKILL.md": "# Legacy\n" });
  const scopeKey = "agent:skills-legacy-upgrade";
  const legacyBackend = await createBackend(scopeKey, workspaceDir, {
    skillsWorkspaceDir,
    workspaceAccess: "rw",
    gateway: "legacy-upgrade",
  });
  const legacyProbe = await skillsProbeOutput(skillsWorkspaceDir);
  sdkMocks.runSshSandboxCommand.mockImplementation(async ({ remoteCommand }) => {
    const command = String(remoteCommand);
    if (command.includes("python3 -c") && command.includes(".openclaw/sandbox-skills")) {
      return sshResult(legacyProbe);
    }
    return sshResult(command.includes("openclaw-validate-workdir") ? "/sandbox\n" : "");
  });
  const publicationStore = createMemoryPublicationStore();
  const uploadsBeforeInspect = seedUploadCalls().length;
  const clearsBeforeInspect = sshCalls("rm -rf").length;
  const upgradedBackend = await createBackend(scopeKey, workspaceDir, {
    skillsWorkspaceDir,
    workspaceAccess: "rw",
    gateway: "legacy-upgrade",
    publicationStore,
    registeredRuntimeIds: [legacyBackend.runtimeId],
  });
  expect(cliMocks.createOpenShellSshSession).not.toHaveBeenCalled();
  expect(publicationStore.values.size).toBe(0);
  const sandbox = createSandboxTestContext({
    overrides: {
      backendId: "openshell",
      workspaceDir,
      agentWorkspaceDir: workspaceDir,
      containerWorkdir: upgradedBackend.workdir,
      backend: upgradedBackend,
      skillsWorkspaceDir,
      workspaceAccess: "rw",
    },
  });
  const bridge = expectDefined(
    upgradedBackend.createFsBridge?.({ sandbox }),
    "legacy upgrade bridge",
  );
  const admission = expectDefined(bridge.copySourceAdmission, "legacy upgrade admission");
  const rootPath = "/sandbox/.openclaw/sandbox-skills";
  await expect(
    admission.readDirectory({ filePath: rootPath, expectedPolicyPath: rootPath }),
  ).resolves.toEqual([{ name: "skills", isDirectory: true, isFile: false }]);
  await expect(
    bridge.readFile({
      filePath: `${rootPath}/skills/demo/SKILL.md`,
      expectedPolicyPath: `${rootPath}/skills/demo/SKILL.md`,
    }),
  ).resolves.toEqual(Buffer.from("# Legacy\n"));
  expect(publicationStore.values.size).toBe(1);
  expect([...publicationStore.values.values()]).toEqual(["uploaded"]);
  expect(seedUploadCalls()).toHaveLength(uploadsBeforeInspect);
  expect(sshCalls("rm -rf")).toHaveLength(clearsBeforeInspect);
  const probeCall = sdkMocks.runSshSandboxCommand.mock.calls.find(([params]) => {
    const command = String(params.remoteCommand);
    return command.includes("python3 -c") && command.includes(".openclaw/sandbox-skills");
  });
  expect(probeCall?.[0].signal).toBeDefined();
  const lookupCall = cliMocks.runOpenShellCli.mock.calls.find(
    ([params]) => params.args[1] === "get",
  );
  expect(lookupCall?.[0].signal).toBeDefined();
  const sshConfigCall = cliMocks.createOpenShellSshSession.mock.calls.find(
    ([params]) => params.signal !== undefined,
  );
  expect(sshConfigCall).toBeDefined();
});

it("matches publisher eligibility when the legacy host skills tree contains an owned recovery stage", async () => {
  const workspaceDir = await createWorkspace();
  const skillsWorkspaceDir = await createWorkspace("skills-legacy-owned");
  await writeFiles(skillsWorkspaceDir, {
    "skills/demo/SKILL.md": "# Owned\n",
    "skills/.openclaw-mirror-stage/.openclaw-mirror-owner/.git": "",
    "skills/renamed-recovery/.openclaw-mirror-owner/.git": "",
    "skills/.openclaw-mirror-incomplete/.openclaw-mirror-owner/keep.txt": "keep",
    "skills/demo/.git /nested.txt": "nested",
    "hooks /skip.txt": "skip",
  });
  const scopeKey = "agent:skills-legacy-owned";
  const legacyBackend = await createBackend(scopeKey, workspaceDir, {
    skillsWorkspaceDir,
    workspaceAccess: "rw",
    gateway: "legacy-owned",
  });
  const expectedProbe = await skillsProbeOutput(skillsWorkspaceDir);
  const alias = path.join(skillsWorkspaceDir, "hōoks");
  await fs.mkdir(alias);
  const lstat = fs.lstat.bind(fs);
  const aliasStat = vi.spyOn(fs, "lstat").mockImplementation(
    new Proxy(lstat, {
      apply(target, self, args) {
        if (args[0] === path.join(skillsWorkspaceDir, "hooks")) {
          args[0] = alias;
        }
        return Reflect.apply(target, self, args);
      },
    }),
  );
  try {
    sdkMocks.runSshSandboxCommand.mockImplementation(async ({ remoteCommand }) => {
      const command = String(remoteCommand);
      if (command.includes("python3 -c") && command.includes(".openclaw/sandbox-skills")) {
        return sshResult(expectedProbe);
      }
      return sshResult(command.includes("openclaw-validate-workdir") ? "/sandbox\n" : "");
    });
    const publicationStore = createMemoryPublicationStore();
    const ownedBackend = await createBackend(scopeKey, workspaceDir, {
      skillsWorkspaceDir,
      workspaceAccess: "rw",
      gateway: "legacy-owned",
      publicationStore,
      registeredRuntimeIds: [legacyBackend.runtimeId],
    });
    const ownedSandbox = createSandboxTestContext({
      overrides: {
        backendId: "openshell",
        workspaceDir,
        agentWorkspaceDir: workspaceDir,
        containerWorkdir: ownedBackend.workdir,
        backend: ownedBackend,
        skillsWorkspaceDir,
        workspaceAccess: "rw",
      },
    });
    const ownedBridge = expectDefined(
      ownedBackend.createFsBridge?.({ sandbox: ownedSandbox }),
      "owned stage bridge",
    );
    const ownedAdmission = expectDefined(ownedBridge.copySourceAdmission, "owned stage admission");
    const rootPath = "/sandbox/.openclaw/sandbox-skills";
    await expect(
      ownedAdmission.readDirectory({ filePath: rootPath, expectedPolicyPath: rootPath }),
    ).resolves.toEqual([{ name: "skills", isDirectory: true, isFile: false }]);
    expect([...publicationStore.values.values()]).toEqual(["uploaded"]);
    const inspections = () => sshCalls("python3 -c").length;
    expect(inspections()).toBe(1);
    await ownedAdmission.resolvePolicyPaths({ filePath: rootPath + "/skills/demo/SKILL.md" });
    expect(inspections()).toBe(1);
  } finally {
    aliasStat.mockRestore();
  }
});

it("classifies a legacy clear-only empty root before copy-source stat", async () => {
  const workspaceDir = await createWorkspace();
  const missingSkillsDir = path.join(await createWorkspace("skills-legacy-empty"), "missing");
  const scopeKey = "agent:skills-legacy-empty";
  const legacyBackend = await createBackend(scopeKey, workspaceDir, {
    skillsWorkspaceDir: missingSkillsDir,
    workspaceAccess: "rw",
    gateway: "legacy-empty",
  });
  const emptyProbe = emptySkillsProbeOutput;
  sdkMocks.runSshSandboxCommand.mockImplementation(async ({ remoteCommand }) => {
    const command = String(remoteCommand);
    if (command.includes("python3 -c") && command.includes(".openclaw/sandbox-skills")) {
      return sshResult(emptyProbe);
    }
    return sshResult(command.includes("openclaw-validate-workdir") ? "/sandbox\n" : "");
  });
  const publicationStore = createMemoryPublicationStore();
  const emptyBackend = await createBackend(scopeKey, workspaceDir, {
    skillsWorkspaceDir: missingSkillsDir,
    workspaceAccess: "rw",
    gateway: "legacy-empty",
    publicationStore,
    registeredRuntimeIds: [legacyBackend.runtimeId],
  });
  const emptySandbox = createSandboxTestContext({
    overrides: {
      backendId: "openshell",
      workspaceDir,
      agentWorkspaceDir: workspaceDir,
      containerWorkdir: emptyBackend.workdir,
      backend: emptyBackend,
      skillsWorkspaceDir: missingSkillsDir,
      workspaceAccess: "rw",
    },
  });
  const emptyBridge = expectDefined(
    emptyBackend.createFsBridge?.({ sandbox: emptySandbox }),
    "empty legacy bridge",
  );
  const emptyAdmission = expectDefined(emptyBridge.copySourceAdmission, "empty legacy admission");
  const rootPath = "/sandbox/.openclaw/sandbox-skills";
  await expect(
    emptyAdmission.readDirectory({ filePath: rootPath, expectedPolicyPath: rootPath }),
  ).resolves.toEqual([]);
  await expect(emptyBridge.statCopySource?.({ filePath: rootPath })).resolves.toMatchObject({
    type: "directory",
  });
  expect([...publicationStore.values.values()]).toEqual(["empty"]);
});

it.each([false, true])(
  "does not let a retained settled row authorize copies after a failed publication write (delete fails: %s)",
  async (failDelete) => {
    const workspaceDir = await createWorkspace();
    const skillsWorkspaceDir = await createWorkspace("skills-stale-row");
    await writeFiles(skillsWorkspaceDir, { "skills/demo/SKILL.md": "# Stale row\n" });
    const scopeKey = "agent:skills-stale-row";
    const publicationStore = createMemoryPublicationStore();
    const backend = await createBackend(scopeKey, workspaceDir, {
      skillsWorkspaceDir,
      workspaceAccess: "rw",
      gateway: "stale-row",
      publicationStore,
    });
    await withExec(backend);
    expect([...publicationStore.values.values()]).toEqual(["uploaded"]);
    publicationStore.failRegister = true;
    const deletes = publicationStore.deleteAttempts;
    publicationStore.failDelete = failDelete;
    const defaultCli = cliMocks.runOpenShellCli.getMockImplementation();
    cliMocks.runOpenShellCli.mockImplementation(async (params: { args: string[] }) => {
      if (
        params.args[1] === "upload" &&
        params.args.some((arg) => arg.includes(".openclaw/sandbox-skills"))
      ) {
        throw new Error("skills upload failed");
      }
      return await (defaultCli ?? (async () => cliResult()))(params);
    });
    try {
      await expect(withExec(backend, undefined, "second")).rejects.toThrow("skills upload failed");
    } finally {
      cliMocks.runOpenShellCli.mockImplementation(defaultCli ?? (async () => cliResult()));
    }
    expect([...publicationStore.values.values()]).toEqual(["uploaded"]);
    expect(publicationStore.deleteAttempts).toBe(deletes);
    publicationStore.failRegister = false;
    publicationStore.failDelete = false;
    const emptyProbe = emptySkillsProbeOutput;
    sdkMocks.runSshSandboxCommand.mockImplementation(async ({ remoteCommand }) => {
      const command = String(remoteCommand);
      if (command.includes("python3 -c") && command.includes(".openclaw/sandbox-skills")) {
        return sshResult(emptyProbe);
      }
      return sshResult(command.includes("openclaw-validate-workdir") ? "/sandbox\n" : "");
    });
    const nextBackend = await createBackend(scopeKey, workspaceDir, {
      skillsWorkspaceDir,
      workspaceAccess: "rw",
      gateway: "stale-row",
      publicationStore,
      registeredRuntimeIds: [backend.runtimeId],
    });
    const nextSandbox = createSandboxTestContext({
      overrides: {
        backendId: "openshell",
        workspaceDir,
        agentWorkspaceDir: workspaceDir,
        containerWorkdir: nextBackend.workdir,
        backend: nextBackend,
        skillsWorkspaceDir,
        workspaceAccess: "rw",
      },
    });
    const nextBridge = expectDefined(
      nextBackend.createFsBridge?.({ sandbox: nextSandbox }),
      "stale row next bridge",
    );
    const nextAdmission = expectDefined(nextBridge.copySourceAdmission, "stale row next admission");
    const rootPath = "/sandbox/.openclaw/sandbox-skills";
    await expect(
      nextAdmission.readDirectory({ filePath: rootPath, expectedPolicyPath: rootPath }),
    ).rejects.toThrow("publication is incomplete");
    expect([...publicationStore.values.values()]).toEqual(["incomplete"]);
  },
);

it("retries legacy publication inspection on the next attachment after a transient failure", async () => {
  const workspaceDir = await createWorkspace();
  const skillsWorkspaceDir = await createWorkspace("skills-legacy-retry");
  await writeFiles(skillsWorkspaceDir, { "skills/demo/SKILL.md": "# Retry\n" });
  const scopeKey = "agent:skills-legacy-retry";
  const legacyBackend = await createBackend(scopeKey, workspaceDir, {
    skillsWorkspaceDir,
    workspaceAccess: "rw",
    gateway: "legacy-retry",
  });
  const publicationStore = createMemoryPublicationStore();
  const legacyProbe = await skillsProbeOutput(skillsWorkspaceDir);
  let failProbe = true;
  sdkMocks.runSshSandboxCommand.mockImplementation(async ({ remoteCommand }) => {
    const command = String(remoteCommand);
    if (command.includes("python3 -c") && command.includes(".openclaw/sandbox-skills")) {
      if (failProbe) {
        throw new Error("temporary ssh failure");
      }
      return sshResult(legacyProbe);
    }
    return sshResult(command.includes("openclaw-validate-workdir") ? "/sandbox\n" : "");
  });
  const failedAttachment = await createBackend(scopeKey, workspaceDir, {
    skillsWorkspaceDir,
    workspaceAccess: "rw",
    gateway: "legacy-retry",
    publicationStore,
    registeredRuntimeIds: [legacyBackend.runtimeId],
  });
  expect(failedAttachment.runtimeId).toBe(legacyBackend.runtimeId);
  const failedSandbox = createSandboxTestContext({
    overrides: {
      backendId: "openshell",
      workspaceDir,
      agentWorkspaceDir: workspaceDir,
      containerWorkdir: failedAttachment.workdir,
      backend: failedAttachment,
      skillsWorkspaceDir,
      workspaceAccess: "rw",
    },
  });
  const failedBridge = expectDefined(
    failedAttachment.createFsBridge?.({ sandbox: failedSandbox }),
    "failed legacy retry bridge",
  );
  const failedAdmission = expectDefined(
    failedBridge.copySourceAdmission,
    "failed legacy retry admission",
  );
  const rootPath = "/sandbox/.openclaw/sandbox-skills";
  await expect(
    failedAdmission.readDirectory({ filePath: rootPath, expectedPolicyPath: rootPath }),
  ).rejects.toThrow("publication is incomplete");
  expect(publicationStore.values.size).toBe(0);
  failProbe = false;
  const nextBackend = await createBackend(scopeKey, workspaceDir, {
    skillsWorkspaceDir,
    workspaceAccess: "rw",
    gateway: "legacy-retry",
    publicationStore,
    registeredRuntimeIds: [legacyBackend.runtimeId],
  });
  const nextSandbox = createSandboxTestContext({
    overrides: {
      backendId: "openshell",
      workspaceDir,
      agentWorkspaceDir: workspaceDir,
      containerWorkdir: nextBackend.workdir,
      backend: nextBackend,
      skillsWorkspaceDir,
      workspaceAccess: "rw",
    },
  });
  const nextBridge = expectDefined(
    nextBackend.createFsBridge?.({ sandbox: nextSandbox }),
    "next legacy retry bridge",
  );
  const nextAdmission = expectDefined(
    nextBridge.copySourceAdmission,
    "next legacy retry admission",
  );
  await expect(
    nextAdmission.readDirectory({ filePath: rootPath, expectedPolicyPath: rootPath }),
  ).resolves.toEqual([{ name: "skills", isDirectory: true, isFile: false }]);
  expect(publicationStore.values.size).toBe(1);
  expect([...publicationStore.values.values()]).toEqual(["uploaded"]);
});

it("retries legacy verification after a store write failure", async () => {
  const workspaceDir = await createWorkspace();
  const skillsWorkspaceDir = await createWorkspace("skills-legacy-store-retry");
  await writeFiles(skillsWorkspaceDir, { "skills/demo/SKILL.md": "# Store retry\n" });
  const scopeKey = "agent:skills-legacy-store-retry";
  const legacyBackend = await createBackend(scopeKey, workspaceDir, {
    skillsWorkspaceDir,
    workspaceAccess: "rw",
    gateway: "legacy-store-retry",
  });
  const legacyProbe = await skillsProbeOutput(skillsWorkspaceDir);
  sdkMocks.runSshSandboxCommand.mockImplementation(async ({ remoteCommand }) => {
    const command = String(remoteCommand);
    if (command.includes("python3 -c") && command.includes(".openclaw/sandbox-skills")) {
      return sshResult(legacyProbe);
    }
    return sshResult(command.includes("openclaw-validate-workdir") ? "/sandbox\n" : "");
  });
  const publicationStore = createMemoryPublicationStore();
  publicationStore.failRegister = true;
  const backend = await createBackend(scopeKey, workspaceDir, {
    skillsWorkspaceDir,
    workspaceAccess: "rw",
    gateway: "legacy-store-retry",
    publicationStore,
    registeredRuntimeIds: [legacyBackend.runtimeId],
  });
  const sandbox = createSandboxTestContext({
    overrides: {
      backendId: "openshell",
      workspaceDir,
      agentWorkspaceDir: workspaceDir,
      containerWorkdir: backend.workdir,
      backend,
      skillsWorkspaceDir,
      workspaceAccess: "rw",
    },
  });
  const bridge = expectDefined(backend.createFsBridge?.({ sandbox }), "store retry bridge");
  const admission = expectDefined(bridge.copySourceAdmission, "store retry admission");
  const rootPath = "/sandbox/.openclaw/sandbox-skills";
  await expect(
    admission.readDirectory({ filePath: rootPath, expectedPolicyPath: rootPath }),
  ).rejects.toThrow("publication is incomplete");
  expect(publicationStore.values.size).toBe(0);
  publicationStore.failRegister = false;
  await expect(
    admission.readDirectory({ filePath: rootPath, expectedPolicyPath: rootPath }),
  ).resolves.toEqual([{ name: "skills", isDirectory: true, isFile: false }]);
  expect([...publicationStore.values.values()]).toEqual(["uploaded"]);
});

it("skips legacy publication inspection for read-only mirrors", async () => {
  const workspaceDir = await createWorkspace();
  const skillsWorkspaceDir = await createWorkspace("skills-legacy-ro");
  await writeFiles(skillsWorkspaceDir, { "skills/demo/SKILL.md": "# Readonly\n" });
  const scopeKey = "agent:skills-legacy-ro";
  const legacyBackend = await createBackend(scopeKey, workspaceDir, {
    skillsWorkspaceDir,
    workspaceAccess: "ro",
    gateway: "legacy-ro",
  });
  const publicationStore = createMemoryPublicationStore();
  const roBackend = await createBackend(scopeKey, workspaceDir, {
    skillsWorkspaceDir,
    workspaceAccess: "ro",
    gateway: "legacy-ro",
    publicationStore,
    registeredRuntimeIds: [legacyBackend.runtimeId],
  });
  expect(roBackend.runtimeId).toBe(legacyBackend.runtimeId);
  expect(publicationStore.lookupAttempts).toBe(0);
  expect(publicationStore.registerAttempts).toBe(0);
  expect(publicationStore.deleteAttempts).toBe(0);
  expect(cliMocks.runOpenShellCli).not.toHaveBeenCalled();
  expect(cliMocks.createOpenShellSshSession).not.toHaveBeenCalled();
});

it("allows recursive copy admission of a workspace ancestor before first skills publication", async () => {
  const workspaceDir = await createWorkspace();
  await writeFiles(workspaceDir, {
    ".openclaw/settings.json": "{}",
    "note.txt": "note",
  });
  const skillsWorkspaceDir = await createWorkspace("skills-prepublish");
  await writeFiles(skillsWorkspaceDir, { "skills/demo/SKILL.md": "# Prepublish\n" });
  const scopeKey = "agent:skills-prepublish";
  const publicationStore = createMemoryPublicationStore();
  const backend = await createBackend(scopeKey, workspaceDir, {
    skillsWorkspaceDir,
    workspaceAccess: "rw",
    gateway: "prepublish",
    publicationStore,
  });
  expect([...publicationStore.values.values()]).toEqual(["absent"]);
  const sandbox = createSandboxTestContext({
    overrides: {
      backendId: "openshell",
      workspaceDir,
      agentWorkspaceDir: workspaceDir,
      containerWorkdir: backend.workdir,
      backend,
      skillsWorkspaceDir,
      workspaceAccess: "rw",
    },
  });
  const bridge = expectDefined(backend.createFsBridge?.({ sandbox }), "prepublish bridge");
  const admission = expectDefined(bridge.copySourceAdmission, "prepublish admission");
  await expect(bridge.statCopySource?.({ filePath: "/sandbox/.openclaw" })).resolves.toMatchObject({
    type: "directory",
  });
  await expect(
    admission.readDirectory({
      filePath: "/sandbox/.openclaw",
      expectedPolicyPath: "/sandbox/.openclaw",
    }),
  ).resolves.toEqual([{ name: "settings.json", isDirectory: false, isFile: true }]);
  expect(seedUploadCalls()).toHaveLength(0);
});

it("rejects copy consumption when the mirror publication view changed after admission", async () => {
  const workspaceDir = await createWorkspace();
  await writeFiles(workspaceDir, {
    ".openclaw/settings.json": "{}",
    "note.txt": "note",
  });
  const skillsWorkspaceDir = await createWorkspace("skills-admission-binding");
  await writeFiles(skillsWorkspaceDir, { "skills/demo/SKILL.md": "# Binding\n" });
  const publicationStore = createMemoryPublicationStore();
  const backend = await createBackend("agent:skills-admission-binding", workspaceDir, {
    skillsWorkspaceDir,
    workspaceAccess: "rw",
    gateway: "admission-binding",
    publicationStore,
  });
  const sandbox = createSandboxTestContext({
    overrides: {
      backendId: "openshell",
      workspaceDir,
      agentWorkspaceDir: workspaceDir,
      containerWorkdir: backend.workdir,
      backend,
      skillsWorkspaceDir,
      workspaceAccess: "rw",
    },
  });
  const bridge = expectDefined(backend.createFsBridge?.({ sandbox }), "admission binding bridge");
  const admission = expectDefined(bridge.copySourceAdmission, "admission binding admission");
  const admittedPaths = await admission.resolvePolicyPaths({ filePath: "/sandbox/.openclaw" });
  expect(admittedPaths).toEqual(["/sandbox/.openclaw"]);
  await withExec(backend);
  await expect(
    admission.readDirectory({
      filePath: "/sandbox/.openclaw",
      expectedPolicyPath: admittedPaths[0],
      expectedPolicyPaths: admittedPaths,
    }),
  ).rejects.toThrow("changed after authorization");
});

it("clears stale publication metadata when a runtime is not registered", async () => {
  const workspaceDir = await createWorkspace();
  const skillsWorkspaceDir = await createWorkspace("skills-stale-state");
  await writeFiles(skillsWorkspaceDir, { "skills/demo/SKILL.md": "# Stale\n" });
  const scopeKey = "agent:skills-stale-state";
  const firstBackend = await createBackend(scopeKey, workspaceDir, {
    skillsWorkspaceDir,
    workspaceAccess: "rw",
    gateway: "stale-state",
  });
  const publicationStore = createMemoryPublicationStore();
  const staleProbe = await skillsProbeOutput(skillsWorkspaceDir);
  sdkMocks.runSshSandboxCommand.mockImplementation(async ({ remoteCommand }) => {
    const command = String(remoteCommand);
    if (command.includes("python3 -c") && command.includes(".openclaw/sandbox-skills")) {
      return sshResult(staleProbe);
    }
    return sshResult(command.includes("openclaw-validate-workdir") ? "/sandbox\n" : "");
  });
  const registeredBackend = await createBackend(scopeKey, workspaceDir, {
    skillsWorkspaceDir,
    workspaceAccess: "rw",
    gateway: "stale-state",
    publicationStore,
    registeredRuntimeIds: [firstBackend.runtimeId],
  });
  const rootPath = "/sandbox/.openclaw/sandbox-skills";
  const registeredSandbox = createSandboxTestContext({
    overrides: {
      backendId: "openshell",
      workspaceDir,
      agentWorkspaceDir: workspaceDir,
      containerWorkdir: registeredBackend.workdir,
      backend: registeredBackend,
      skillsWorkspaceDir,
      workspaceAccess: "rw",
    },
  });
  const registeredBridge = expectDefined(
    registeredBackend.createFsBridge?.({ sandbox: registeredSandbox }),
    "registered stale bridge",
  );
  const registeredAdmission = expectDefined(
    registeredBridge.copySourceAdmission,
    "registered stale admission",
  );
  await expect(
    registeredAdmission.readDirectory({ filePath: rootPath, expectedPolicyPath: rootPath }),
  ).resolves.toEqual([{ name: "skills", isDirectory: true, isFile: false }]);
  expect(publicationStore.values.size).toBe(1);
  expect([...publicationStore.values.values()]).toEqual(["uploaded"]);
  const backend = await createBackend(scopeKey, workspaceDir, {
    skillsWorkspaceDir,
    workspaceAccess: "rw",
    gateway: "stale-state",
    publicationStore,
  });
  expect(registeredBackend.runtimeId).toBe(backend.runtimeId);
  const sandbox = createSandboxTestContext({
    overrides: {
      backendId: "openshell",
      workspaceDir,
      agentWorkspaceDir: workspaceDir,
      containerWorkdir: backend.workdir,
      backend,
      skillsWorkspaceDir,
      workspaceAccess: "rw",
    },
  });
  const bridge = expectDefined(backend.createFsBridge?.({ sandbox }), "stale state bridge");
  const admission = expectDefined(bridge.copySourceAdmission, "stale state admission");
  await expect(
    admission.readDirectory({ filePath: rootPath, expectedPolicyPath: rootPath }),
  ).rejects.toThrow();
  expect(publicationStore.values.size).toBe(1);
  expect([...publicationStore.values.values()]).toEqual(["absent"]);
  expect(firstBackend.runtimeId).toBe(backend.runtimeId);
});

it("settles runtime removal even when publication metadata cleanup fails", async () => {
  const publicationStore = createMemoryPublicationStore();
  publicationStore.failDelete = true;
  const manager = createManager({
    pluginConfig: resolveOpenShellPluginConfig({}),
    getPublicationStore: () => publicationStore,
  });
  const entry = createOpenShellRuntimeEntryFixture("sbx-removal");
  await expect(manager.removeRuntime({ entry, config: {} })).resolves.toBeUndefined();
  expect(publicationStore.deleteAttempts).toBe(1);
});

it.each([undefined, "uploaded", "empty", "absent", "incomplete"] as const)(
  "traverses the complete guest-backed subset after upgrade from %s",
  async (stored) => {
    const workspaceDir = await createWorkspace();
    await writeFiles(workspaceDir, { ".openclaw/settings.json": "{}" });
    const skillsWorkspaceDir = await createWorkspace("upgrade-host");
    await writeFiles(skillsWorkspaceDir, {
      "demo/SKILL.md": "host skill",
      "demo/EXTRA.md": "not in guest",
    });
    const scope = "agent:upgrade-" + String(stored);
    const legacy = await createBackend(scope, workspaceDir, { skillsWorkspaceDir, gateway: "old" });
    const publicationStore = createMemoryPublicationStore();
    // Pre-publication releases have no row. Earlier keyed stores used a bare
    // string at the SHA-256 of this JSON tuple, not an inventory object.
    const key = createHash("sha256")
      .update(JSON.stringify(["", "upgrade", "fixture", legacy.runtimeId]))
      .digest("hex");
    if (stored) {
      publicationStore.values.set(key, stored);
    }
    const guest = await createWorkspace("upgrade-guest");
    await writeFiles(guest, { "demo/SKILL.md": "guest edit" });
    let probe = await skillsProbeOutput(guest);
    sdkMocks.runSshSandboxCommand.mockImplementation(async ({ remoteCommand }) => {
      const command = String(remoteCommand);
      return sshResult(
        command.includes("python3 -c")
          ? probe
          : command.includes("openclaw-validate-workdir")
            ? "/sandbox\n"
            : "",
      );
    });
    const backend = await createBackend(scope, workspaceDir, {
      skillsWorkspaceDir,
      gateway: "upgrade",
      workspace: "fixture",
      publicationStore,
      registeredRuntimeIds: [legacy.runtimeId],
    });
    const sandbox = createSandboxTestContext({
      overrides: {
        backendId: "openshell",
        backend,
        workspaceDir,
        agentWorkspaceDir: workspaceDir,
        containerWorkdir: backend.workdir,
        skillsWorkspaceDir,
        workspaceAccess: "rw",
      },
    });
    const bridge = expectDefined(backend.createFsBridge?.({ sandbox }), "upgrade bridge");
    const admission = expectDefined(bridge.copySourceAdmission, "upgrade admission");
    const root = "/sandbox/.openclaw/sandbox-skills";
    const authorize = async (filePath: string, copyScope?: object) => {
      const paths = await admission.resolvePolicyPaths({ filePath, recursive: true, copyScope });
      return { filePath, expectedPolicyPath: paths[0], expectedPolicyPaths: paths };
    };
    const traverse = async (filePath: string, copyScope: object = {}): Promise<string[]> => {
      const request = await authorize(filePath, copyScope);
      const stat = await bridge.statCopySource?.({ filePath });
      if (stat?.type === "file") {
        return [filePath + "=" + (await bridge.readFile(request)).toString()];
      }
      expect(stat?.type).toBe("directory");
      const result: string[] = [];
      for (const child of await admission.readDirectory(request)) {
        result.push(...(await traverse(filePath + "/" + child.name, copyScope)));
      }
      return result;
    };
    publicationStore.failRegister = true;
    const expected = [
      root + "/demo/SKILL.md=host skill",
      "/sandbox/.openclaw/settings.json={}",
    ].toSorted();
    const inspections = () =>
      sdkMocks.runSshSandboxCommand.mock.calls.filter(([params]) =>
        String(params.remoteCommand).includes("python3 -c"),
      ).length;
    const initialInspections = inspections();
    expect((await traverse("/sandbox/.openclaw")).toSorted()).toEqual(expected);
    expect(inspections() - initialInspections).toBe(1);
    expect((await traverse("/sandbox/.openclaw")).toSorted()).toEqual(expected);
    expect(inspections() - initialInspections).toBe(2);
    expect(publicationStore.values.get(key)).toBe(stored);
    await expect(authorize(root + "/demo/EXTRA.md")).rejects.toThrow("publication is incomplete");
    const partialProbe = probe;
    probe = await skillsProbeOutput(skillsWorkspaceDir);
    const attempts = publicationStore.registerAttempts;
    const fullStart = inspections();
    for (const pass of [1, 2]) {
      expect((await traverse(root + "/demo")).toSorted()).toEqual([
        root + "/demo/EXTRA.md=not in guest",
        root + "/demo/SKILL.md=host skill",
      ]);
      expect(inspections() - fullStart).toBe(pass);
      expect(publicationStore.registerAttempts - attempts).toBe(pass);
    }
    await expect(bridge.readFile(await authorize(root + "/demo/EXTRA.md"))).resolves.toEqual(
      Buffer.from("not in guest"),
    );
    expect(publicationStore.registerAttempts).toBeGreaterThan(attempts);
    expect(publicationStore.values.get(key)).toBe(stored);
    probe = partialProbe;
    await expect(authorize(root + "/demo/EXTRA.md")).rejects.toThrow("publication is incomplete");
    const before = await authorize(root);
    await writeFiles(guest, { "guest-only.md": "not on host" });
    probe = await skillsProbeOutput(guest);
    await expect(admission.readDirectory(before)).rejects.toThrow("changed after authorization");
    await expect(authorize(root)).rejects.toThrow("publication is incomplete");
    expect(await traverse(root + "/demo")).toEqual([root + "/demo/SKILL.md=host skill"]);
    const completeDemo = await authorize(root + "/demo");
    await writeFiles(guest, { "demo/guest-only.md": "missing inside requested subtree" });
    probe = await skillsProbeOutput(guest);
    await expect(admission.readDirectory(completeDemo)).rejects.toThrow(
      "changed after authorization",
    );
    await expect(authorize(root + "/demo")).rejects.toThrow("publication is incomplete");
    publicationStore.failRegister = false;
    await expect(bridge.readFile(await authorize(root + "/demo/SKILL.md"))).resolves.toEqual(
      Buffer.from("host skill"),
    );
    expect([...publicationStore.values]).toEqual([[key, "incomplete"]]);
    probe = emptySkillsProbeOutput;
    expect(await traverse("/sandbox/.openclaw")).toEqual(["/sandbox/.openclaw/settings.json={}"]);
    await expect(admission.readDirectory(await authorize(root))).resolves.toEqual([]);
    await expect(authorize(root + "/demo/SKILL.md")).rejects.toThrow("publication is incomplete");
    probe = await skillsProbeOutput(skillsWorkspaceDir);
    await expect(bridge.readFile(await authorize(root + "/demo/EXTRA.md"))).resolves.toEqual(
      Buffer.from("not in guest"),
    );
    expect([...publicationStore.values]).toEqual([[key, "uploaded"]]);
    expect(publicationStore.lookupAttempts).toBeGreaterThan(0);
  },
);

it("admits a verified legacy file before and after reattaching with a stored incomplete row", async () => {
  const workspaceDir = await createWorkspace();
  await writeFiles(workspaceDir, {
    ".openclaw/settings.json": "{}",
    "note.txt": "note",
  });
  const skillsWorkspaceDir = await createWorkspace("skills-legacy-reattach");
  await writeFiles(skillsWorkspaceDir, {
    "skills/demo/SKILL.md": "# Host\n",
    "skills/demo/EXTRA.md": "# Extra\n",
  });
  const otherSkillsDir = await createWorkspace("skills-legacy-partial");
  await writeFiles(otherSkillsDir, { "skills/demo/SKILL.md": "# Guest partial\n" });
  const scopeKey = "agent:skills-legacy-reattach";
  const legacyBackend = await createBackend(scopeKey, workspaceDir, {
    skillsWorkspaceDir,
    workspaceAccess: "rw",
    gateway: "legacy-reattach",
  });
  const guestProbe = await skillsProbeOutput(otherSkillsDir);
  sdkMocks.runSshSandboxCommand.mockImplementation(async ({ remoteCommand }) => {
    const command = String(remoteCommand);
    if (command.includes("python3 -c") && command.includes(".openclaw/sandbox-skills")) {
      return sshResult(guestProbe);
    }
    return sshResult(command.includes("openclaw-validate-workdir") ? "/sandbox\n" : "");
  });
  const publicationStore = createMemoryPublicationStore();
  const uploadsBefore = seedUploadCalls().length;
  const clearsBefore = sshCalls("rm -rf").length;
  for (const attempt of [1, 2]) {
    const lookups = publicationStore.lookupAttempts;
    const mismatchedBackend = await createBackend(scopeKey, workspaceDir, {
      skillsWorkspaceDir,
      workspaceAccess: "rw",
      gateway: "legacy-mismatch",
      publicationStore,
      registeredRuntimeIds: [legacyBackend.runtimeId],
    });
    const mismatchedSandbox = createSandboxTestContext({
      overrides: {
        backendId: "openshell",
        workspaceDir,
        agentWorkspaceDir: workspaceDir,
        containerWorkdir: mismatchedBackend.workdir,
        backend: mismatchedBackend,
        skillsWorkspaceDir,
        workspaceAccess: "rw",
      },
    });
    const mismatchedBridge = expectDefined(
      mismatchedBackend.createFsBridge?.({ sandbox: mismatchedSandbox }),
      "mismatch bridge",
    );
    const mismatchedAdmission = expectDefined(
      mismatchedBridge.copySourceAdmission,
      "mismatch admission",
    );
    const rootPath = "/sandbox/.openclaw/sandbox-skills";
    const filePath = `${rootPath}/skills/demo/SKILL.md`;
    const paths = await mismatchedAdmission.resolvePolicyPaths({ filePath });
    await expect(
      mismatchedBridge.readFile({
        filePath,
        expectedPolicyPath: paths[0],
        expectedPolicyPaths: paths,
      }),
    ).resolves.toEqual(Buffer.from("# Host\n"));
    await expect(
      mismatchedAdmission.resolvePolicyPaths({
        filePath: `${rootPath}/skills/demo/EXTRA.md`,
      }),
    ).rejects.toThrow("publication is incomplete");
    await expect(mismatchedAdmission.resolvePolicyPaths({ filePath: rootPath })).rejects.toThrow(
      "publication is incomplete",
    );
    expect(publicationStore.lookupAttempts).toBeGreaterThan(lookups);
    expect([...publicationStore.values.values()]).toEqual(["incomplete"]);
    expect(publicationStore.registerAttempts).toBe(attempt);
  }
  expect(seedUploadCalls()).toHaveLength(uploadsBefore);
  expect(sshCalls("rm -rf")).toHaveLength(clearsBefore);
});

it("keeps a mismatched legacy guest skills view unresolved instead of presenting host content", async () => {
  const workspaceDir = await createWorkspace();
  await writeFiles(workspaceDir, {
    ".openclaw/settings.json": "{}",
    "note.txt": "note",
  });
  const skillsWorkspaceDir = await createWorkspace("skills-legacy-mismatch");
  await writeFiles(skillsWorkspaceDir, {
    "skills/demo/SKILL.md": "# Host\n",
    "skills/demo/EXTRA.md": "# Extra\n",
  });
  const otherSkillsDir = await createWorkspace("skills-legacy-other");
  await writeFiles(otherSkillsDir, { "skills/demo/SKILL.md": "# Guest partial\n" });
  const scopeKey = "agent:skills-legacy-mismatch";
  const legacyBackend = await createBackend(scopeKey, workspaceDir, {
    skillsWorkspaceDir,
    workspaceAccess: "rw",
    gateway: "legacy-mismatch",
  });
  const guestProbe = await skillsProbeOutput(otherSkillsDir);
  sdkMocks.runSshSandboxCommand.mockImplementation(async ({ remoteCommand }) => {
    const command = String(remoteCommand);
    if (command.includes("python3 -c") && command.includes(".openclaw/sandbox-skills")) {
      return sshResult(guestProbe);
    }
    return sshResult(command.includes("openclaw-validate-workdir") ? "/sandbox\n" : "");
  });
  const publicationStore = createMemoryPublicationStore();
  const uploadsBefore = seedUploadCalls().length;
  const clearsBefore = sshCalls("rm -rf").length;
  const mismatchedBackend = await createBackend(scopeKey, workspaceDir, {
    skillsWorkspaceDir,
    workspaceAccess: "rw",
    gateway: "legacy-mismatch",
    publicationStore,
    registeredRuntimeIds: [legacyBackend.runtimeId],
  });
  const mismatchedSandbox = createSandboxTestContext({
    overrides: {
      backendId: "openshell",
      workspaceDir,
      agentWorkspaceDir: workspaceDir,
      containerWorkdir: mismatchedBackend.workdir,
      backend: mismatchedBackend,
      skillsWorkspaceDir,
      workspaceAccess: "rw",
    },
  });
  const mismatchedBridge = expectDefined(
    mismatchedBackend.createFsBridge?.({ sandbox: mismatchedSandbox }),
    "mismatch bridge",
  );
  const mismatchedAdmission = expectDefined(
    mismatchedBridge.copySourceAdmission,
    "mismatch admission",
  );
  const rootPath = "/sandbox/.openclaw/sandbox-skills";
  await expect(
    mismatchedAdmission.readDirectory({ filePath: rootPath, expectedPolicyPath: rootPath }),
  ).rejects.toThrow("publication is incomplete");
  await expect(
    mismatchedAdmission.readDirectory({
      filePath: "/sandbox/.openclaw",
      expectedPolicyPath: "/sandbox/.openclaw",
    }),
  ).resolves.toEqual([
    { name: "sandbox-skills", isDirectory: true, isFile: false },
    { name: "settings.json", isDirectory: false, isFile: true },
  ]);
  expect(seedUploadCalls()).toHaveLength(uploadsBefore);
  expect(sshCalls("rm -rf")).toHaveLength(clearsBefore);
  expect([...publicationStore.values.values()]).toEqual(["incomplete"]);
});

it("uses the primary listing for equal-root publication through the production mirror wrapper", async () => {
  const workspaceDir = await createWorkspace();
  const agentWorkspaceDir = await createWorkspace("agent-equal");
  await fs.mkdir(path.join(workspaceDir, "reports/notes"), { recursive: true });
  await writeFiles(workspaceDir, { "hooks/notes.txt": "private", "notes.txt": "primary notes" });
  await writeFiles(agentWorkspaceDir, {
    "reports/notes": "agent file",
    "notes.txt": "agent notes",
  });
  const backend = await createBackend("agent:equal-listing", workspaceDir, {
    agentWorkspaceDir,
    workspaceAccess: "rw",
    remoteWorkspaceDir: "/sandbox",
    remoteAgentWorkspaceDir: "/sandbox",
  });
  const sandbox = createSandboxTestContext({
    overrides: {
      backendId: "openshell",
      workspaceDir,
      agentWorkspaceDir,
      containerWorkdir: backend.workdir,
      backend,
      workspaceAccess: "rw",
    },
  });
  const bridge = expectDefined(backend.createFsBridge?.({ sandbox }), "mirror bridge");
  const admission = expectDefined(bridge.copySourceAdmission, "admission");
  const published = expectDefined(
    admission.readPublishedDirectory?.bind(admission),
    "published listing",
  );
  const list = async (filePath: string) => {
    const paths = await admission.resolvePolicyPaths({ filePath, recursive: true });
    await expect(published({ filePath })).resolves.toBeUndefined();
    return admission.readDirectory({
      filePath,
      expectedPolicyPath: paths[0],
      expectedPolicyPaths: paths,
    });
  };
  await expect(list("/sandbox/reports")).resolves.toEqual([
    { name: "notes", isDirectory: true, isFile: false },
  ]);
  await expect(
    bridge.statCopySource?.({ filePath: "/sandbox/reports/notes" }),
  ).resolves.toMatchObject({ type: "directory" });
  await expect(list("/sandbox/reports/notes")).resolves.toEqual([]);
  await expect(list("/sandbox")).resolves.not.toContainEqual({
    name: "hooks",
    isDirectory: true,
    isFile: false,
  });
  await expect(list("/sandbox/hooks")).rejects.toThrow("file not found");
  const hidden = "/sandbox/hooks/notes.txt";
  const hiddenPaths = await admission.resolvePolicyPaths({ filePath: hidden });
  await expect(bridge.statCopySource?.({ filePath: hidden })).resolves.toBeNull();
  await expect(
    bridge.readFile({
      filePath: hidden,
      expectedPolicyPath: hiddenPaths[0],
      expectedPolicyPaths: hiddenPaths,
    }),
  ).rejects.toThrow("boundary checks failed");
  const filePath = "/sandbox/notes.txt";
  const paths = await admission.resolvePolicyPaths({ filePath });
  await expect(bridge.statCopySource?.({ filePath })).resolves.toMatchObject({ type: "file" });
  await expect(
    bridge.readFile({ filePath, expectedPolicyPath: paths[0], expectedPolicyPaths: paths }),
  ).resolves.toEqual(Buffer.from("primary notes"));
  expect(sdkMocks.runSshSandboxCommand).not.toHaveBeenCalled();
});

it("keeps direct skills tool mounts on the host through the production mirror wrapper", async () => {
  const workspaceDir = await createWorkspace();
  const agentWorkspaceDir = await createWorkspace("agent-direct");
  await writeFiles(agentWorkspaceDir, { "skills/SKILL.md": "direct" });
  const backend = await createBackend("agent:direct-tool-mount", workspaceDir, {
    agentWorkspaceDir,
    workspaceAccess: "rw",
  });
  const sandbox = createSandboxTestContext({
    overrides: {
      backendId: "openshell",
      workspaceDir,
      agentWorkspaceDir,
      containerWorkdir: backend.workdir,
      backend,
      workspaceAccess: "rw",
    },
  });
  const bridge = expectDefined(backend.createFsBridge?.({ sandbox }), "mirror bridge");
  const admission = expectDefined(bridge.copySourceAdmission, "admission");
  const filePath = "/sandbox/skills";
  const paths = await admission.resolvePolicyPaths({ filePath, recursive: true });
  const published = expectDefined(
    admission.readPublishedDirectory?.bind(admission),
    "published listing",
  );
  await expect(published({ filePath })).resolves.toBeUndefined();
  await expect(
    admission.readDirectory({ filePath, expectedPolicyPath: paths[0], expectedPolicyPaths: paths }),
  ).resolves.toEqual([{ name: "SKILL.md", isDirectory: false, isFile: true }]);
  expect(sdkMocks.runSshSandboxCommand).not.toHaveBeenCalled();
});

it.runIf(process.platform === "linux")(
  "uses publisher whitespace rules in the real legacy skills probe",
  async () => {
    const dir = await createWorkspace("skills-trim");
    await writeFiles(dir, {
      "\u0085hooks": "published",
      "\uFEFFhooks": "excluded",
      "nested/ hooks ": "nested",
    });
    const result = execFileSync("python3", ["-c", LEGACY_SKILLS_PUBLICATION_PROBE_PYTHON, dir], {
      encoding: "utf8",
    });
    expect(JSON.parse(result)).toEqual({
      status: "entries",
      entries: [
        { type: "d", path: "nested" },
        { type: "f", path: "nested/ hooks " },
        { type: "f", path: "\u0085hooks" },
      ],
    });
  },
);

it.runIf(process.platform === "linux")(
  "scopes invalid legacy guest names to their containing skills subtree using the real probe",
  async () => {
    const workspaceDir = await createWorkspace();
    const skillsWorkspaceDir = await createWorkspace("legacy-host");
    const guest = await createWorkspace("legacy-guest");
    for (const dir of [guest, skillsWorkspaceDir]) {
      await writeFiles(dir, { "demo/SKILL.md": "published", "other/NOTE.md": "other" });
    }
    const addInvalid = async (dir: string) =>
      fs.writeFile(
        Buffer.concat([Buffer.from(path.join(guest, dir, "bad-")), Buffer.from([0xff])]),
        "invalid",
      );
    await addInvalid("other");
    const invalid = (name: string) =>
      Buffer.concat([Buffer.from(path.join(guest, "demo", name)), Buffer.from([0xff])]);
    await fs.symlink("SKILL.md", invalid("link-"));
    const stage = invalid("stage-");
    await fs.mkdir(Buffer.concat([stage, Buffer.from("/.openclaw-mirror-owner")]), {
      recursive: true,
    });
    await fs.writeFile(Buffer.concat([stage, Buffer.from("/.openclaw-mirror-owner/.git")]), "");
    const locked = path.join(guest, "locked");
    await fs.mkdir(locked);
    await fs.mkdir(path.join(skillsWorkspaceDir, "locked"));
    await fs.chmod(locked, 0);
    const scope = "agent:legacy-invalid-guest";
    const original = await createBackend(scope, workspaceDir, {
      skillsWorkspaceDir,
      gateway: "before",
    });
    sdkMocks.runSshSandboxCommand.mockImplementation(async ({ remoteCommand }) => {
      const command = String(remoteCommand);
      return sshResult(
        command.includes("python3 -c")
          ? execFileSync("python3", ["-c", LEGACY_SKILLS_PUBLICATION_PROBE_PYTHON, guest], {
              encoding: "utf8",
            })
          : command.includes("openclaw-validate-workdir")
            ? "/sandbox\n"
            : "",
      );
    });
    const publicationStore = createMemoryPublicationStore();
    const backend = await createBackend(scope, workspaceDir, {
      skillsWorkspaceDir,
      workspaceAccess: "rw",
      gateway: "after",
      publicationStore,
      registeredRuntimeIds: [original.runtimeId],
    });
    const sandbox = createSandboxTestContext({
      overrides: {
        backendId: "openshell",
        workspaceDir,
        agentWorkspaceDir: workspaceDir,
        containerWorkdir: backend.workdir,
        backend,
        skillsWorkspaceDir,
        workspaceAccess: "rw",
      },
    });
    const bridge = expectDefined(backend.createFsBridge?.({ sandbox }), "legacy bridge");
    const admission = expectDefined(bridge.copySourceAdmission, "legacy admission");
    const root = "/sandbox/.openclaw/sandbox-skills";
    const authorize = async (filePath: string) => {
      const paths = await admission.resolvePolicyPaths({ filePath, recursive: true });
      return { filePath, expectedPolicyPath: paths[0], expectedPolicyPaths: paths };
    };
    await expect(authorize(root)).rejects.toThrow("publication is incomplete");
    await expect(authorize(root + "/other")).rejects.toThrow("publication is incomplete");
    const dir = await authorize(root + "/demo");
    await expect(admission.readDirectory(dir)).resolves.toEqual([
      { name: "SKILL.md", isDirectory: false, isFile: true },
    ]);
    await expect(bridge.readFile(await authorize(root + "/demo/SKILL.md"))).resolves.toEqual(
      Buffer.from("published"),
    );
    if (process.getuid?.() !== 0) {
      await expect(authorize(root + "/locked")).rejects.toThrow("publication is incomplete");
    }
    await fs.chmod(locked, 0o700);
    await addInvalid("demo");
    await expect(admission.readDirectory(dir)).rejects.toThrow("changed after authorization");
    await expect(authorize(root + "/demo")).rejects.toThrow("publication is incomplete");
  },
);

it
  .runIf(process.platform === "linux")
  .each([
    "a non-UTF-8 host-only sibling",
    ...(process.getuid?.() === 0 ? [] : ["an unreadable published host sibling"]),
  ])("reattaches legacy skills with %s", async (scenario) => {
  const workspaceDir = await createWorkspace();
  const skillsWorkspaceDir = await createWorkspace("skills-invalid-host");
  await writeFiles(skillsWorkspaceDir, { "demo/SKILL.md": "published" });
  const locked = path.join(skillsWorkspaceDir, "locked");
  const unreadable = scenario.startsWith("an unreadable");
  if (unreadable) {
    await fs.mkdir(locked);
  }
  const probe = await skillsProbeOutput(skillsWorkspaceDir);
  const scope = unreadable ? "agent:legacy-locked-host" : "agent:legacy-invalid-host";
  const original = await createBackend(scope, workspaceDir, {
    skillsWorkspaceDir,
    gateway: "before",
  });
  if (unreadable) {
    await fs.chmod(locked, 0o111);
  } else {
    await fs.writeFile(
      Buffer.concat([
        Buffer.from(path.join(skillsWorkspaceDir, "demo", "host-")),
        Buffer.from([0xff]),
      ]),
      "unpublished",
    );
  }
  try {
    sdkMocks.runSshSandboxCommand.mockImplementation(async ({ remoteCommand }) => {
      const command = String(remoteCommand);
      return sshResult(
        command.includes("python3 -c")
          ? probe
          : command.includes("openclaw-validate-workdir")
            ? "/sandbox\n"
            : "",
      );
    });
    const publicationStore = createMemoryPublicationStore();
    const backend = await createBackend(scope, workspaceDir, {
      skillsWorkspaceDir,
      workspaceAccess: "rw",
      gateway: "after",
      publicationStore,
      registeredRuntimeIds: [original.runtimeId],
    });
    const sandbox = createSandboxTestContext({
      overrides: {
        backendId: "openshell",
        workspaceDir,
        agentWorkspaceDir: workspaceDir,
        containerWorkdir: backend.workdir,
        backend,
        skillsWorkspaceDir,
        workspaceAccess: "rw",
      },
    });
    const bridge = expectDefined(backend.createFsBridge?.({ sandbox }), "legacy bridge");
    const admission = expectDefined(bridge.copySourceAdmission, "legacy admission");
    const dir = "/sandbox/.openclaw/sandbox-skills/demo";
    const paths = await admission.resolvePolicyPaths({ filePath: dir, recursive: true });
    await expect(
      admission.readDirectory({
        filePath: dir,
        expectedPolicyPath: paths[0],
        expectedPolicyPaths: paths,
        publishedNames: new Set(["SKILL.md"]),
      }),
    ).resolves.toEqual([{ name: "SKILL.md", isDirectory: false, isFile: true }]);
    const filePath = dir + "/SKILL.md";
    const filePaths = await admission.resolvePolicyPaths({ filePath });
    await expect(
      bridge.readFile({
        filePath,
        expectedPolicyPath: filePaths[0],
        expectedPolicyPaths: filePaths,
      }),
    ).resolves.toEqual(Buffer.from("published"));
    expect(publicationStore.lookupAttempts).toBeGreaterThan(0);
    if (unreadable) {
      const root = "/sandbox/.openclaw/sandbox-skills";
      const authorize = (sourcePath: string) =>
        admission.resolvePolicyPaths({ filePath: sourcePath, recursive: true });
      await expect(authorize(root)).rejects.toThrow("publication is incomplete");
      await expect(authorize(root + "/locked")).rejects.toThrow("publication is incomplete");
      await fs.chmod(locked, 0o700);
      await expect(authorize(root + "/locked")).resolves.toContain(root + "/locked");
    }
  } finally {
    if (unreadable) {
      await fs.chmod(locked, 0o700);
    }
  }
});

it("preserves direct host-backed skill copies when the legacy guest differs only by content", async () => {
  const workspaceDir = await createWorkspace();
  const skillsWorkspaceDir = await createWorkspace("skills-legacy-hostcopy");
  await writeFiles(skillsWorkspaceDir, { "skills/demo/SKILL.md": "# Host\n" });
  const guestSkillsDir = await createWorkspace("skills-legacy-guestedit");
  await writeFiles(guestSkillsDir, { "skills/demo/SKILL.md": "# Guest edit\n" });
  const scopeKey = "agent:skills-legacy-hostcopy";
  const legacyBackend = await createBackend(scopeKey, workspaceDir, {
    skillsWorkspaceDir,
    workspaceAccess: "rw",
    gateway: "legacy-hostcopy",
  });
  const guestProbe = await skillsProbeOutput(guestSkillsDir);
  sdkMocks.runSshSandboxCommand.mockImplementation(async ({ remoteCommand }) => {
    const command = String(remoteCommand);
    if (command.includes("python3 -c") && command.includes(".openclaw/sandbox-skills")) {
      return sshResult(guestProbe);
    }
    return sshResult(command.includes("openclaw-validate-workdir") ? "/sandbox\n" : "");
  });
  const publicationStore = createMemoryPublicationStore();
  const hostBackedBackend = await createBackend(scopeKey, workspaceDir, {
    skillsWorkspaceDir,
    workspaceAccess: "rw",
    gateway: "legacy-hostcopy",
    publicationStore,
    registeredRuntimeIds: [legacyBackend.runtimeId],
  });
  const hostBackedSandbox = createSandboxTestContext({
    overrides: {
      backendId: "openshell",
      workspaceDir,
      agentWorkspaceDir: workspaceDir,
      containerWorkdir: hostBackedBackend.workdir,
      backend: hostBackedBackend,
      skillsWorkspaceDir,
      workspaceAccess: "rw",
    },
  });
  const hostBackedBridge = expectDefined(
    hostBackedBackend.createFsBridge?.({ sandbox: hostBackedSandbox }),
    "host copy bridge",
  );
  const hostBackedAdmission = expectDefined(
    hostBackedBridge.copySourceAdmission,
    "host copy admission",
  );
  const rootPath = "/sandbox/.openclaw/sandbox-skills";
  await expect(
    hostBackedAdmission.readDirectory({ filePath: rootPath, expectedPolicyPath: rootPath }),
  ).resolves.toEqual([{ name: "skills", isDirectory: true, isFile: false }]);
  await expect(
    hostBackedBridge.readFile({
      filePath: `${rootPath}/skills/demo/SKILL.md`,
      expectedPolicyPath: `${rootPath}/skills/demo/SKILL.md`,
    }),
  ).resolves.toEqual(Buffer.from("# Host\n"));
  expect([...publicationStore.values.values()]).toEqual(["uploaded"]);
});

it("records an absent legacy guest without provisioning a runtime", async () => {
  const workspaceDir = await createWorkspace();
  const skillsWorkspaceDir = await createWorkspace("skills-legacy-missing-guest");
  await writeFiles(skillsWorkspaceDir, { "skills/demo/SKILL.md": "# Host\n" });
  const scopeKey = "agent:skills-legacy-missing-guest";
  const legacyBackend = await createBackend(scopeKey, workspaceDir, {
    skillsWorkspaceDir,
    workspaceAccess: "rw",
    gateway: "legacy-missing-guest",
  });
  cliMocks.runOpenShellCli.mockImplementation(async ({ args }: { args: string[] }) => {
    if (args[1] === "get") {
      return cliResult("", "sandbox not found", 1);
    }
    return cliResult();
  });
  const publicationStore = createMemoryPublicationStore();
  const missingBackend = await createBackend(scopeKey, workspaceDir, {
    skillsWorkspaceDir,
    workspaceAccess: "rw",
    gateway: "legacy-missing-guest",
    publicationStore,
    registeredRuntimeIds: [legacyBackend.runtimeId],
  });
  const missingSandbox = createSandboxTestContext({
    overrides: {
      backendId: "openshell",
      workspaceDir,
      agentWorkspaceDir: workspaceDir,
      containerWorkdir: missingBackend.workdir,
      backend: missingBackend,
      skillsWorkspaceDir,
      workspaceAccess: "rw",
    },
  });
  const missingBridge = expectDefined(
    missingBackend.createFsBridge?.({ sandbox: missingSandbox }),
    "missing guest bridge",
  );
  const missingAdmission = expectDefined(
    missingBridge.copySourceAdmission,
    "missing guest admission",
  );
  const rootPath = "/sandbox/.openclaw/sandbox-skills";
  await expect(
    missingAdmission.readDirectory({ filePath: rootPath, expectedPolicyPath: rootPath }),
  ).rejects.toThrow();
  expect(cliCalls("create")).toHaveLength(0);
  expect([...publicationStore.values.values()]).toEqual(["absent"]);
});

it("keeps ordinary mirror attachment available when the publication store fails", async () => {
  const workspaceDir = await createWorkspace();
  await writeFiles(workspaceDir, {
    ".openclaw/settings.json": "{}",
    "note.txt": "note",
  });
  const skillsWorkspaceDir = await createWorkspace("skills-store-failure");
  await writeFiles(skillsWorkspaceDir, { "skills/demo/SKILL.md": "# Store failure\n" });
  const lookupStore = createMemoryPublicationStore();
  lookupStore.failLookup = true;
  const registeredLookupBackend = await createBackend("agent:store-failure-lookup", workspaceDir, {
    skillsWorkspaceDir,
    workspaceAccess: "rw",
    gateway: "store-failure-lookup",
  });
  const lookupBackend = await createBackend("agent:store-failure-lookup", workspaceDir, {
    skillsWorkspaceDir,
    workspaceAccess: "rw",
    gateway: "store-failure-lookup",
    publicationStore: lookupStore,
    registeredRuntimeIds: [registeredLookupBackend.runtimeId],
  });
  expect(lookupStore.lookupAttempts).toBe(1);
  const lookupSandbox = createSandboxTestContext({
    overrides: {
      backendId: "openshell",
      workspaceDir,
      agentWorkspaceDir: workspaceDir,
      containerWorkdir: lookupBackend.workdir,
      backend: lookupBackend,
      skillsWorkspaceDir,
      workspaceAccess: "rw",
    },
  });
  const lookupBridge = expectDefined(
    lookupBackend.createFsBridge?.({ sandbox: lookupSandbox }),
    "store failure lookup bridge",
  );
  const lookupAdmission = expectDefined(
    lookupBridge.copySourceAdmission,
    "store failure lookup admission",
  );
  await expect(
    lookupBridge.readFile({
      filePath: "/sandbox/note.txt",
      expectedPolicyPath: "/sandbox/note.txt",
    }),
  ).resolves.toEqual(Buffer.from("note"));
  await expect(
    lookupAdmission.readDirectory({
      filePath: "/sandbox/.openclaw",
      expectedPolicyPath: "/sandbox/.openclaw",
    }),
  ).resolves.toEqual([
    { name: "sandbox-skills", isDirectory: true, isFile: false },
    { name: "settings.json", isDirectory: false, isFile: true },
  ]);
  await expect(
    lookupAdmission.readDirectory({
      filePath: "/sandbox/.openclaw/sandbox-skills",
      expectedPolicyPath: "/sandbox/.openclaw/sandbox-skills",
    }),
  ).rejects.toThrow("publication is incomplete");
  lookupStore.failLookup = false;
  const lookupProbe = await skillsProbeOutput(skillsWorkspaceDir);
  sdkMocks.runSshSandboxCommand.mockImplementation(async ({ remoteCommand }) => {
    const command = String(remoteCommand);
    if (command.includes("python3 -c") && command.includes(".openclaw/sandbox-skills")) {
      return sshResult(lookupProbe);
    }
    return sshResult(command.includes("openclaw-validate-workdir") ? "/sandbox\n" : "");
  });
  await expect(
    lookupAdmission.readDirectory({
      filePath: "/sandbox/.openclaw/sandbox-skills",
      expectedPolicyPath: "/sandbox/.openclaw/sandbox-skills",
    }),
  ).resolves.toEqual([{ name: "skills", isDirectory: true, isFile: false }]);
  expect([...lookupStore.values.values()]).toEqual(["uploaded"]);

  const registerStore = createMemoryPublicationStore();
  registerStore.failRegister = true;
  const registerBackend = await createBackend("agent:store-failure-register", workspaceDir, {
    skillsWorkspaceDir,
    workspaceAccess: "rw",
    gateway: "store-failure-register",
    publicationStore: registerStore,
  });
  expect(registerStore.registerAttempts).toBeGreaterThan(0);
  await expect(withExec(registerBackend)).resolves.toBeDefined();
  expect(registerBackend.runtimeId).toBeTruthy();
});
