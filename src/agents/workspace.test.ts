import { createHash } from "node:crypto";
import fsSync from "node:fs";
import fs from "node:fs/promises";
import { createServer, type Socket } from "node:net";
import { devNull } from "node:os";
import path from "node:path";
import { setImmediate as checkpoint } from "node:timers/promises";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  awaitGateBeforeSettlement,
  createDeferred,
  withinTest,
  withTestTimeout,
} from "../../test/helpers/promise.js";
import { useWorkspaceFilesystemBlock } from "../../test/helpers/workspace-filesystem-block.js";
import { prepareReplyWorkspace } from "../auto-reply/reply/reply-workspace.js";
import { resolveExecutablePath } from "../infra/executable-path.js";
import { createMainThreadStallMonitor, getMainThreadTaskName } from "../infra/main-thread-stall.js";
import { runCommandWithTimeout } from "../process/exec.js";
import { drainGlobalSingletonLifecycleState } from "../shared/global-singleton.js";
import { closeOpenClawStateDatabaseForTest } from "../state/openclaw-state-db.js";
import {
  createOpenClawTestState,
  type OpenClawTestState,
} from "../test-utils/openclaw-test-state.js";
import { reserveTestPortListener } from "../test-utils/port-claims.js";
import { registerWorkspaceBootstrapTests } from "./workspace-bootstrap.test-utils.js";
import * as workspaceFilesystem from "./workspace-filesystem.js";
import { LEGACY_WORKSPACE_ATTESTATION_HEADER } from "./workspace-legacy-state.js";
import { resetLegacyWorkspaceStateCheckForTest } from "./workspace-legacy-state.test-support.js";
import { registerWorkspacePreparationTests } from "./workspace-preparation.test-utils.js";
import * as workspaceState from "./workspace-state-store.js";
import {
  mergeWorkspaceSetupState,
  readWorkspaceStateSnapshot,
  replaceWorkspaceAttestation,
} from "./workspace-state-store.js";
import { fileDiffersFromTemplate } from "./workspace-template-load.js";
import {
  DEFAULT_AGENTS_FILENAME as AGENTS,
  DEFAULT_BOOTSTRAP_FILENAME as BOOTSTRAP,
  DEFAULT_IDENTITY_FILENAME as IDENTITY,
  DEFAULT_MEMORY_FILENAME as MEMORY,
  DEFAULT_SOUL_FILENAME as SOUL,
  DEFAULT_USER_FILENAME as USER,
  ensureAgentWorkspace,
  isWorkspaceBootstrapPending,
  loadWorkspaceBootstrapFiles,
  resolveWorkspaceBootstrapStatus,
  resolveDefaultAgentWorkspaceDir,
  WORKSPACE_VANISHED_ERROR_CODE,
} from "./workspace.js";

const filesystemBlock = useWorkspaceFilesystemBlock();
const HEARTBEAT = "HEARTBEAT.md";
const SEEDED = { bootstrapSeededAt: "2026-07-15T10:00:00.000Z" };
const COMPLETED = { ...SEEDED, setupCompletedAt: "2026-07-15T10:01:00.000Z" };
const TIMESTAMP = /\d{4}-\d{2}-\d{2}T/;
let testState: OpenClawTestState | undefined;
let tempDir: string;

beforeEach(async () => {
  resetLegacyWorkspaceStateCheckForTest();
  testState = await createOpenClawTestState({
    layout: "state-only",
    prefix: "openclaw-workspace-state-",
  });
  await fs.mkdir(testState.workspaceDir, { recursive: true });
  tempDir = await fs.realpath(testState.workspaceDir);
});

afterEach(async () => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  closeOpenClawStateDatabaseForTest();
  resetLegacyWorkspaceStateCheckForTest();
  await testState?.cleanup();
  testState = undefined;
});

function getWorkspaceTestFixture() {
  if (!testState) {
    throw new Error("Workspace test state is not initialized");
  }
  return { state: testState, tempDir };
}

function workspacePath(...parts: string[]) {
  return path.join(tempDir, ...parts);
}
async function writeWorkspaceFile(name: string, content: string) {
  await fs.writeFile(workspacePath(name), content);
}
function readWorkspaceFile(name: string) {
  return fs.readFile(workspacePath(name), "utf8");
}
function attest(generatedHashes: ReadonlyMap<string, string>, attestedAtMs = Date.now()) {
  return replaceWorkspaceAttestation({ workspaceDir: tempDir, attestedAtMs, generatedHashes });
}

async function replaceWorkspace(files: Record<string, string> = {}) {
  await fs.rm(tempDir, { recursive: true, force: true });
  await fs.mkdir(tempDir, { recursive: true });
  for (const [name, content] of Object.entries(files)) {
    await fs.mkdir(path.dirname(workspacePath(name)), { recursive: true });
    await writeWorkspaceFile(name, content);
  }
}

function ensureWorkspace(
  ensureBootstrapFiles = true,
  options: Omit<
    NonNullable<Parameters<typeof ensureAgentWorkspace>[0]>,
    "ensureBootstrapFiles"
  > = {},
) {
  return ensureAgentWorkspace({ dir: tempDir, ensureBootstrapFiles, ...options });
}

function workspaceGate(message = "workspace owner retired") {
  const entered = createDeferred();
  const release = createDeferred();
  const retired = new Error(message);
  const gate = {
    entered,
    release,
    retired,
    current: true,
    assertHost: () => {
      if (!gate.current) {
        throw retired;
      }
    },
    async enter() {
      entered.resolve();
      await release.promise;
    },
  };
  return gate;
}

it.each([
  [undefined, ".openclaw"],
  ["work", ".openclaw-work"],
] as const)("roots profile %s under OPENCLAW_HOME", (profile, stateDir) => {
  expect(
    resolveDefaultAgentWorkspaceDir({
      OPENCLAW_PROFILE: profile,
      OPENCLAW_HOME: "/srv/openclaw-home",
      HOME: "/home/other",
    }),
  ).toBe(path.join(path.resolve("/srv/openclaw-home"), stateDir, "workspace"));
});

it("rejects invalid environment-only profile names", () => {
  expect(() =>
    resolveDefaultAgentWorkspaceDir({ OPENCLAW_PROFILE: "../escape", HOME: "/home/peter" }),
  ).toThrow('Invalid profile name: "../escape"');
});

async function readWorkspaceState(dir: string) {
  return (await readWorkspaceStateSnapshot(dir)).setup;
}

async function expectBootstrapSeeded(dir: string) {
  await fs.access(path.join(dir, BOOTSTRAP));
  expect((await readWorkspaceState(dir)).bootstrapSeededAt).toMatch(TIMESTAMP);
}

async function expectPathMissing(filePath: string): Promise<void> {
  await expect(fs.access(filePath)).rejects.toHaveProperty("code", "ENOENT");
}

async function expectWorkspaceVanished(action: Promise<unknown>): Promise<void> {
  await expect(action).rejects.toMatchObject({
    code: WORKSPACE_VANISHED_ERROR_CODE,
    name: "WorkspaceVanishedError",
  });
}

async function expectCompletedWithoutBootstrap(dir: string) {
  await fs.access(path.join(dir, IDENTITY));
  await expectPathMissing(path.join(dir, BOOTSTRAP));
  expect((await readWorkspaceState(dir)).setupCompletedAt).toMatch(TIMESTAMP);
}

it("keeps warm workspace setup off synchronous filesystem existence checks", async () => {
  await ensureWorkspace();
  const stat = vi.spyOn(fsSync, "statSync");
  await expect(ensureWorkspace()).resolves.toMatchObject({ bootstrapPending: true });
  expect(stat).not.toHaveBeenCalled();
});

it.skipIf(Boolean(process.versions.bun)).each([
  [16 * 1024, 16 * 1024],
  [1024 * 1024, 256 * 1024],
])(
  "bounds and attributes workspace evidence allocations for a %i-byte file",
  async (fileBytes, maxReadBuffer) => {
    await ensureWorkspace();
    await writeWorkspaceFile(AGENTS, "a".repeat(fileBytes));
    const allocate = Buffer.allocUnsafeSlow.bind(Buffer);
    const allocations: number[] = [];
    const monitor = createMainThreadStallMonitor();
    const spy = vi.spyOn(Buffer, "allocUnsafeSlow").mockImplementation((size) => {
      if (getMainThreadTaskName() === "workspace:bootstrap:read-evidence") {
        allocations.push(size);
      }
      return allocate(size);
    });
    try {
      await ensureWorkspace();
      expect(allocations.length).toBeGreaterThan(0);
      expect(Math.max(...allocations)).toBeLessThanOrEqual(maxReadBuffer);
    } finally {
      spy.mockRestore();
      monitor.stop();
    }
  },
);

it("preserves generated evidence hashes when decoded characters cross read boundaries", async () => {
  await ensureWorkspace();
  const filename = workspacePath(AGENTS);
  const bytes = Buffer.concat([
    Buffer.alloc(256 * 1024 - 1, 65),
    Buffer.from("🚀"),
    Buffer.from([0xff]),
  ]);
  await fs.writeFile(filename, bytes);
  const hash = createHash("sha256").update(bytes.toString("utf8")).digest("hex");
  await expect(fileDiffersFromTemplate(path.dirname(filename), AGENTS, hash)).resolves.toBe(false);
});

it("refuses to re-seed a future-attested workspace after only generated remnants survive", async () => {
  await ensureWorkspace();
  const snapshot = await readWorkspaceStateSnapshot(tempDir);
  const generatedAgents = await readWorkspaceFile(AGENTS);
  await attest(snapshot.attestation!.generatedHashes, Date.now() + 60_000);
  await replaceWorkspace({ [AGENTS]: generatedAgents });
  await expectWorkspaceVanished(ensureWorkspace());
  await expectPathMissing(workspacePath(BOOTSTRAP));
});

it("seeds Knowledge workspaces without the file-memory instructions", async () => {
  const knowledge = { plugins: { slots: { memory: " knowledge " } } };
  await prepareReplyWorkspace({
    dir: tempDir,
    ensureBootstrapFiles: true,
    useFastTestBootstrap: false,
    provisioningInput: { cfg: knowledge, agentId: "ember", workspaceDir: tempDir },
  });
  const instructions = await readWorkspaceFile(AGENTS);
  expect(instructions).toContain("## Red Lines");
  expect(instructions).toContain("## Tools");
  expect(instructions).not.toMatch(/workspace-file-memory|## Memory|MEMORY\.md/);
  const preferences = await readWorkspaceFile(USER);
  expect(preferences).toContain("replace a changed one in place");
  expect(preferences).not.toContain("memory/");
  for (const name of [AGENTS, USER]) {
    expect(await fileDiffersFromTemplate(tempDir, name)).toBe(false);
  }
  const fileWorkspace = workspacePath("file-memory");
  await ensureWorkspace(true, {
    dir: fileWorkspace,
    config: { plugins: { ...knowledge.plugins, entries: { knowledge: { enabled: false } } } },
  });
  const existing = await fs.readFile(path.join(fileWorkspace, AGENTS), "utf8");
  expect(existing).toContain("Read a memory file before you edit it");
  expect(await fs.readFile(path.join(fileWorkspace, USER), "utf8")).toContain(
    "keep history in `memory/`",
  );
  await ensureWorkspace(true, { dir: fileWorkspace, config: knowledge });
  expect(await fs.readFile(path.join(fileWorkspace, AGENTS), "utf8")).toBe(existing);
});

it.each([
  [AGENTS, /## Memory\n[\s\S]*?(?=## Tools\n)/u],
  [USER, /, and keep history in `memory\/`/u],
] as const)("preserves manual removal of file guidance from %s", async (name, guidance) => {
  await ensureWorkspace();
  await fs.unlink(workspacePath(BOOTSTRAP));
  const edited = (await readWorkspaceFile(name)).replace(guidance, "");
  await writeWorkspaceFile(name, edited);
  await ensureWorkspace(true, { config: { plugins: { slots: { memory: "knowledge" } } } });
  expect(await readWorkspaceFile(name)).toBe(edited);
  expect(await fileDiffersFromTemplate(tempDir, name)).toBe(true);
});

it("accepts attested historical AGENTS.md while ignoring retired generated hashes", async () => {
  const oldGeneratedAgents = "old generated agents\n";
  await writeWorkspaceFile(AGENTS, oldGeneratedAgents);
  await mergeWorkspaceSetupState(tempDir, COMPLETED);
  await attest(
    new Map([
      [AGENTS, createHash("sha256").update(oldGeneratedAgents).digest("hex")],
      ["RETIRED.md", "a".repeat(64)],
    ]),
  );
  await expect(ensureWorkspace()).resolves.toMatchObject({ dir: tempDir });
  await expectPathMissing(workspacePath(BOOTSTRAP));
});

it.each([SOUL, IDENTITY, USER])(
  "keeps an attested historical %s pending across restarts until edited",
  async (fileName) => {
    await ensureWorkspace();
    const snapshot = await readWorkspaceStateSnapshot(tempDir);
    const oldTemplate = `# ${fileName}\n\nInstructions from an earlier default template.\n`;
    await writeWorkspaceFile(fileName, oldTemplate);
    const generatedHashes = new Map(snapshot.attestation!.generatedHashes);
    const generatedHash = createHash("sha256").update(oldTemplate).digest("hex");
    generatedHashes.set(fileName, generatedHash);
    await attest(generatedHashes);

    for (let restart = 0; restart < 2; restart++) {
      closeOpenClawStateDatabaseForTest();
      await expect(ensureWorkspace()).resolves.toMatchObject({ bootstrapPending: true });
      await fs.access(workspacePath(BOOTSTRAP));
      const current = await readWorkspaceStateSnapshot(tempDir);
      expect(current.setup).toEqual(snapshot.setup);
      expect(current.attestation!.generatedHashes.get(fileName)).toBe(generatedHash);
      expect(await readWorkspaceFile(fileName)).toBe(oldTemplate);
      await ensureWorkspace(false);
    }

    await writeWorkspaceFile(fileName, "A real profile update.\n");
    await expect(ensureWorkspace()).resolves.toMatchObject({ bootstrapPending: false });
    await expectCompletedWithoutBootstrap(tempDir);
  },
);

it("accepts a recently attested workspace when only custom skills survive", async () => {
  await ensureWorkspace();
  await replaceWorkspace({ "skills/.DS_Store": "", "skills/local-skill/SKILL.md": "---\n" });
  await expect(ensureWorkspace()).resolves.toMatchObject({ dir: tempDir });
  await expectPathMissing(workspacePath(BOOTSTRAP));
  expect((await readWorkspaceState(tempDir)).setupCompletedAt).toMatch(TIMESTAMP);
});

it("refuses to accept a wiped skip-bootstrap workspace with only metadata leftovers", async () => {
  await writeWorkspaceFile("seed.txt", "preseeded\n");
  await ensureWorkspace(false);
  await replaceWorkspace({ ".DS_Store": "" });
  await fs.mkdir(workspacePath(".openclaw"), { recursive: true });
  await fs.mkdir(workspacePath("skills"), { recursive: true });
  await expectWorkspaceVanished(ensureWorkspace(false));
  await expectPathMissing(workspacePath(BOOTSTRAP));
});

it("reseeds expired SQLite state with a missing workspace", async () => {
  const expiredAtMs = Date.now() - 25 * 60 * 60 * 1000;
  await mergeWorkspaceSetupState(tempDir, COMPLETED, expiredAtMs);
  await attest(new Map(), expiredAtMs);
  await fs.rm(tempDir, { recursive: true, force: true });
  await ensureWorkspace();
  await expectBootstrapSeeded(tempDir);
  expect((await readWorkspaceState(tempDir)).setupCompletedAt).toBeUndefined();
});

it("requires Doctor when SQLite setup state coexists with a legacy attestation", async () => {
  await mergeWorkspaceSetupState(tempDir, SEEDED);
  const attestationPath = `${tempDir}.attested`;
  const marker = `${LEGACY_WORKSPACE_ATTESTATION_HEADER}\n${new Date().toISOString()}\n`;
  await fs.writeFile(attestationPath, marker);
  await expect(ensureWorkspace()).rejects.toThrow(/Run openclaw doctor --fix/u);
  expect(await fs.readFile(attestationPath, "utf-8")).toBe(marker);
  expect((await readWorkspaceStateSnapshot(tempDir)).setupExists).toBe(true);
});

it.each([
  ["no attestation", undefined],
  ["an expired content-only attestation", Date.now() - 25 * 60 * 60 * 1000],
])(
  "treats git-backed workspaces as existing even when template files are missing: %s",
  async (_name, attestedAtMs) => {
    await fs.mkdir(workspacePath(".git"), { recursive: true });
    await fs.writeFile(workspacePath(".git", "HEAD"), "ref: refs/heads/main\n");
    if (attestedAtMs !== undefined) {
      await attest(new Map(), attestedAtMs);
    }
    await ensureWorkspace();
    await expectCompletedWithoutBootstrap(tempDir);
  },
);

describe("an initialized workspace whose identity disappears", () => {
  async function git(...args: string[]) {
    const result = await runCommandWithTimeout(["git", ...args], {
      cwd: tempDir,
      timeoutMs: 10_000,
      env: {
        GIT_CONFIG_GLOBAL: devNull,
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_AUTHOR_NAME: "test",
        GIT_AUTHOR_EMAIL: "test@example.invalid",
        GIT_COMMITTER_NAME: "test",
        GIT_COMMITTER_EMAIL: "test@example.invalid",
      },
    });
    expect(result.code, result.stderr).toBe(0);
  }

  async function expectRefusedWithoutReseed() {
    await expectWorkspaceVanished(ensureWorkspace());
    for (const filename of [AGENTS, SOUL, IDENTITY, USER, BOOTSTRAP]) {
      await expectPathMissing(workspacePath(filename));
    }
  }

  it.each([
    ["the mount is gone", () => fs.rm(tempDir, { recursive: true, force: true })],
    ["the mount comes back empty", () => replaceWorkspace()],
    ["only project files survive", () => replaceWorkspace({ "README.md": "# project\n" })],
  ])("refuses to reseed when %s", async (_name, wipe) => {
    await ensureWorkspace();
    await wipe();
    await expectRefusedWithoutReseed();
  });

  it.each([
    ["git clean -fd", ["clean", "-fd"]],
    ["git stash -u", ["stash", "-u"]],
  ])("refuses to reseed a project workspace after %s", async (_name, wipe) => {
    await writeWorkspaceFile("README.md", "# project\n");
    await git("init", "-q");
    await git("add", "README.md");
    await git("commit", "-qm", "init");
    await ensureWorkspace();
    await fs.access(workspacePath(IDENTITY));
    await git(...wipe);
    await expectRefusedWithoutReseed();
    expect(await readWorkspaceFile("README.md")).toBe("# project\n");
  });

  it("refuses to reseed recent setup state without an attestation", async () => {
    await mergeWorkspaceSetupState(tempDir, COMPLETED);
    await expectRefusedWithoutReseed();
  });
});

it.each(["current", "6.1", "7.1", "8.2", "9.2", "9.3", "9.4", "9.6", "12.2"])(
  "keeps %s stock bootstrap pending across restart until profiles are edited",
  async (version) => {
    await ensureWorkspace();
    if (version === "current") {
      const bootstrap = await readWorkspaceFile(BOOTSTRAP);
      expect(createHash("sha256").update(bootstrap).digest("hex")).toBe(
        "fb85ef965412a065a85cc8ef1c59a3e125ba6af04d7bea5a24f9e9b91deb9bff",
      );
    } else {
      const fixture = new URL(`../../test/fixtures/bootstrap/2026.${version}.md`, import.meta.url);
      await writeWorkspaceFile(BOOTSTRAP, await fs.readFile(fixture, "utf8"));
    }
    closeOpenClawStateDatabaseForTest();
    await expect(ensureWorkspace()).resolves.toMatchObject({ bootstrapPending: true });
    await writeWorkspaceFile(IDENTITY, "# IDENTITY.md\n\n- **Name:** Example\n");
    await expect(resolveWorkspaceBootstrapStatus(tempDir)).resolves.toBe("pending");
    await fs.access(workspacePath(BOOTSTRAP));
    expect((await readWorkspaceState(tempDir)).setupCompletedAt).toBeUndefined();
    await expect(isWorkspaceBootstrapPending(tempDir)).resolves.toBe(true);
    await ensureWorkspace();
    await expectCompletedWithoutBootstrap(tempDir);
    await expect(isWorkspaceBootstrapPending(tempDir)).resolves.toBe(false);
  },
);

it("does not read setup state for an absent bootstrap file and refreshes after a setup wait", async () => {
  const actual = workspaceState.readWorkspaceStateSnapshot;
  const read = vi.spyOn(workspaceState, "readWorkspaceStateSnapshot");
  await expect(isWorkspaceBootstrapPending(tempDir)).resolves.toBe(false);
  expect(read).not.toHaveBeenCalled();
  await writeWorkspaceFile(BOOTSTRAP, "# Bootstrap\n");
  read.mockImplementationOnce(async (...args) => {
    const snapshot = await actual(...args);
    await fs.unlink(workspacePath(BOOTSTRAP));
    return snapshot;
  });
  await expect(isWorkspaceBootstrapPending(tempDir)).resolves.toBe(false);
  expect(read).toHaveBeenCalledTimes(1);
});

it("propagates a transient profile read after the retry budget is exhausted", async () => {
  await ensureWorkspace();
  const identityPath = workspacePath(IDENTITY);
  const open = fs.open.bind(fs);
  vi.spyOn(fs, "open").mockImplementation(async (filePath, flags, mode) => {
    const file = await open(filePath, flags, mode);
    if (filePath === identityPath) {
      vi.spyOn(file, "read").mockRejectedValue(
        Object.assign(new Error("Unknown system error -11, read"), {
          code: "EAGAIN",
          errno: -11,
        }),
      );
    }
    return file;
  });
  await expect(ensureWorkspace()).rejects.toMatchObject({ code: "EAGAIN" });
});

it("keeps manually preseeded custom onboarding pending without a Template receipt", async () => {
  const bootstrap = "Ask which competitors to monitor before starting research.\n";
  await writeWorkspaceFile(BOOTSTRAP, bootstrap);
  await writeWorkspaceFile(IDENTITY, "# IDENTITY.md\n\n- **Name:** Competitor Watch\n");
  await writeWorkspaceFile(USER, "Research public product releases.\n");
  expect((await readWorkspaceStateSnapshot(tempDir)).setupExists).toBe(false);

  for (let restart = 0; restart < 2; restart++) {
    closeOpenClawStateDatabaseForTest();
    await expect(ensureWorkspace()).resolves.toMatchObject({ bootstrapPending: true });
    expect(await readWorkspaceFile(BOOTSTRAP)).toBe(bootstrap);
    const snapshot = await readWorkspaceStateSnapshot(tempDir);
    expect(snapshot.setup.setupCompletedAt).toBeUndefined();
    expect(snapshot.attestation?.generatedHashes.get(BOOTSTRAP)).toBeUndefined();
    await expect(resolveWorkspaceBootstrapStatus(tempDir)).resolves.toBe("pending");
  }

  await fs.unlink(workspacePath(BOOTSTRAP));
  await expect(ensureWorkspace()).resolves.toMatchObject({ bootstrapPending: false });
  await expectCompletedWithoutBootstrap(tempDir);
});

it("records stale bootstrap completion when BOOTSTRAP.md cleanup fails", async () => {
  await ensureWorkspace();
  await writeWorkspaceFile(IDENTITY, "# IDENTITY.md\n\n- **Name:** Example\n");
  const bootstrapPath = workspacePath(BOOTSTRAP);
  const run = workspaceFilesystem.runWorkspaceFilesystemOperation;
  vi.spyOn(workspaceFilesystem, "runWorkspaceFilesystemOperation").mockImplementation(
    async (operation, guard) => {
      if (operation.kind === "remove" && operation.name === BOOTSTRAP) {
        throw Object.assign(new Error("not a directory"), { code: "ENOTDIR" });
      }
      return run(operation, guard);
    },
  );
  await ensureWorkspace();
  await fs.access(bootstrapPath);
  expect((await readWorkspaceState(tempDir)).setupCompletedAt).toMatch(TIMESTAMP);
});

it("preserves concurrent setup while refusing ambiguous bootstrap remnants", async () => {
  const agentsPath = workspacePath(AGENTS);
  await fs.writeFile(agentsPath, "custom agents instructions\n", "utf8");
  await mergeWorkspaceSetupState(tempDir, SEEDED);
  const realAccess = fs.access.bind(fs);
  let completed = false;
  vi.spyOn(fs, "access").mockImplementation(async (filePath, mode) => {
    if (!completed && filePath === agentsPath) {
      completed = true;
      await mergeWorkspaceSetupState(tempDir, { setupCompletedAt: COMPLETED.setupCompletedAt });
    }
    return await realAccess(filePath, mode);
  });
  await expectWorkspaceVanished(ensureWorkspace());
  expect(completed).toBe(true);
  expect((await readWorkspaceState(tempDir)).setupCompletedAt).toBe(COMPLETED.setupCompletedAt);
  for (const filename of [SOUL, IDENTITY, USER, HEARTBEAT]) {
    await expectPathMissing(workspacePath(filename));
  }
});

registerWorkspaceBootstrapTests();

it.each([
  ["generated", "corrupt", "0".repeat(64)],
  ["customized", "missing", undefined],
] as const)(
  "checks %s survival evidence with a %s AGENTS.md hash",
  async (content, _kind, hash) => {
    await ensureWorkspace();
    await fs.rm(workspacePath(BOOTSTRAP));
    if (content === "customized") {
      await writeWorkspaceFile(AGENTS, "custom instructions\n");
    }
    const snapshot = await readWorkspaceStateSnapshot(tempDir);
    const generatedHashes = new Map(snapshot.attestation!.generatedHashes);
    generatedHashes.delete(AGENTS);
    if (hash) {
      generatedHashes.set(AGENTS, hash);
    }
    await attest(generatedHashes);
    if (content === "customized") {
      await expect(ensureWorkspace()).resolves.toMatchObject({ dir: tempDir });
      expect(await readWorkspaceFile(AGENTS)).toBe("custom instructions\n");
    } else {
      await expectWorkspaceVanished(ensureWorkspace());
    }
  },
);

it("creates only the directory for runtime-managed-implicit provisioning (#92015)", async () => {
  const targetDir = testState!.path("implicit-parent/implicit-acp-workspace");
  await expect(
    ensureWorkspace(true, { dir: targetDir, provisioning: "runtime-managed-implicit" }),
  ).resolves.toMatchObject({ dir: targetDir, bootstrapPending: false });
  await fs.access(targetDir);
  for (const name of [AGENTS, BOOTSTRAP, ".git"]) {
    await expectPathMissing(path.join(targetDir, name));
  }
  expect((await workspaceState.readWorkspaceStateSnapshot(targetDir)).setupExists).toBe(false);
});

it("preserves and refuses a regular file at the workspace root", async () => {
  const dir = testState!.path("file-workspace");
  await fs.writeFile(dir, "Authored content\n");
  await expect(ensureAgentWorkspace({ dir })).rejects.toThrow();
  expect(await fs.readFile(dir, "utf8")).toBe("Authored content\n");
});

it.each(["committed", "failed", "retired-before-commit", "retired-after-commit"] as const)(
  "waits for the completion write before bootstrap cleanup: %s",
  async (outcome) => {
    await ensureWorkspace();
    const bootstrapPath = workspacePath(BOOTSTRAP);
    await writeWorkspaceFile(USER, "A configured user.\n");
    const gate = workspaceGate();
    const realMerge = workspaceState.mergeWorkspaceSetupState;
    vi.spyOn(workspaceState, "mergeWorkspaceSetupState").mockImplementation(async (...args) => {
      await gate.enter();
      if (outcome === "failed") {
        throw new Error("completion write failed");
      }
      const result = await realMerge(...args);
      if (outcome === "retired-after-commit") {
        gate.current = false;
      }
      return result;
    });
    const pending = ensureWorkspace(true, { guard: gate });
    const markSettled = vi.fn();
    void pending.then(markSettled, markSettled);
    try {
      await withTestTimeout(gate.entered.promise, 5_000, "Completion write was not reached");
      await checkpoint();
      expect(markSettled).not.toHaveBeenCalled();
      await fs.access(bootstrapPath);
      gate.current = outcome !== "retired-before-commit";
      gate.release.resolve();
      if (outcome === "committed") {
        await expect(pending).resolves.toMatchObject({ bootstrapPending: false });
        await expectPathMissing(bootstrapPath);
      } else {
        await expect(pending).rejects.toThrow(
          outcome === "failed" ? "completion write failed" : "workspace owner retired",
        );
        await fs.access(bootstrapPath);
      }
      expect(Boolean((await readWorkspaceState(tempDir)).setupCompletedAt)).toBe(
        outcome === "committed" || outcome === "retired-after-commit",
      );
    } finally {
      gate.release.resolve();
      await Promise.allSettled([pending]);
    }
  },
);

registerWorkspacePreparationTests({
  getFixture: getWorkspaceTestFixture,
  expectBootstrapSeeded,
  expectCompletedWithoutBootstrap,
  expectPathMissing,
});

function gitTestEnvironment(): NodeJS.ProcessEnv {
  const { state } = getWorkspaceTestFixture();
  return {
    PATH: process.env.PATH,
    SystemRoot: process.env.SystemRoot,
    WINDIR: process.env.WINDIR,
    PATHEXT: process.env.PATHEXT,
    COMSPEC: process.env.COMSPEC,
    HOME: state.home,
    USERPROFILE: state.home,
    TMPDIR: state.root,
    TEMP: state.root,
    TMP: state.root,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: devNull,
    GIT_TERMINAL_PROMPT: "0",
  };
}

it.for(["success", "failure", "retired", "retired-before-spawn"] as const)(
  "settles admitted Git work: %s",
  async (outcome, { signal }) => {
    const { state } = getWorkspaceTestFixture();
    const dir = state.path(`git-${outcome}`);
    const gate = workspaceGate("workspace owner retired during Git initialization");
    const baseEnv = gitTestEnvironment();
    const realGit = resolveExecutablePath("git", { env: baseEnv });
    expect(realGit).toBeDefined();
    await drainGlobalSingletonLifecycleState("restart", { retainSharedState: true });
    let attempts = 0;
    let childPid: number | undefined;
    let childCwd: string | undefined;
    let connection: Socket | undefined;
    const listener = await reserveTestPortListener({
      offsets: [0],
      signal,
      createListener: () =>
        createServer((socket) => {
          connection = socket;
          let message = "";
          socket.setEncoding("utf8");
          socket.on("data", (data) => {
            message += data.toString();
            if (!message.includes("\n")) {
              return;
            }
            socket.removeAllListeners("data");
            const started = JSON.parse(message) as { pid: number; cwd: string };
            childPid = started.pid;
            childCwd = started.cwd;
            attempts++;
            void gate.enter().then(() => socket.end());
          });
        }),
    });
    const bin = state.path("git-bin");
    await fs.mkdir(bin);
    const script = path.join(bin, "git.cjs");
    await fs.writeFile(
      script,
      `const { spawnSync } = require("node:child_process");
const run = () => {
  const result = spawnSync(${JSON.stringify(realGit)}, process.argv.slice(2), {
    env: ${JSON.stringify(baseEnv)}, stdio: "inherit"
  });
  process.exit(result.status ?? 1);
};
if (process.argv[2] !== "init") run();
const socket = require("node:net").connect(${listener.claim.port}, "127.0.0.1", () => {
  socket.write(JSON.stringify({ pid: process.pid, cwd: process.cwd() }) + "\\n");
});
socket.on("end", () => ${outcome === "failure" ? "process.exit(1)" : "run()"});
socket.resume();
`,
    );
    const quote = (value: string) => "'" + value.replaceAll("'", "'\\''") + "'";
    await fs.writeFile(
      path.join(bin, process.platform === "win32" ? "git.cmd" : "git"),
      process.platform === "win32"
        ? `@"${process.execPath}" "${script}" %*\r\n`
        : `#!/bin/sh\nexec ${quote(process.execPath)} ${quote(script)} "$@"\n`,
      { mode: 0o755 },
    );
    vi.stubEnv("PATH", bin + path.delimiter + (baseEnv.PATH ?? ""));
    if (outcome === "retired-before-spawn") {
      const run = workspaceFilesystem.runWorkspaceFilesystemOperation;
      vi.spyOn(workspaceFilesystem, "runWorkspaceFilesystemOperation").mockImplementation(
        (operation, guard) => {
          if (operation.kind === "git-init") {
            void filesystemBlock.arm(dir, 1).then(() => gate.entered.resolve());
          }
          return run(operation, guard);
        },
      );
    }
    const first = ensureWorkspace(true, { dir, guard: gate });
    void first.catch(() => undefined);
    let follower: ReturnType<typeof ensureAgentWorkspace> | undefined;
    try {
      await withinTest(
        awaitGateBeforeSettlement(
          gate.entered.promise,
          first,
          "Git initialization was not reached",
        ),
        signal,
      );
      if (outcome !== "retired-before-spawn") {
        expect(childCwd).toBe(dir);
        expect(() => process.kill(childPid!, 0)).not.toThrow();
      }
      follower = ensureAgentWorkspace({
        dir,
        guard: {
          beforeLegacyApply: () => {
            if (childPid !== undefined) {
              expect(() => process.kill(childPid!, 0)).toThrow();
            }
          },
        },
      });
      void follower.catch(() => undefined);
      gate.current = outcome !== "retired" && outcome !== "retired-before-spawn";
      gate.release.resolve();
      filesystemBlock.release();
      if (!gate.current) {
        await expect(first).rejects.toBe(gate.retired);
      } else {
        await expect(first).resolves.toMatchObject({ bootstrapPending: true });
      }
      await expect(follower).resolves.toEqual({ dir, bootstrapPending: false });
      expect(attempts).toBe(outcome === "retired-before-spawn" ? 0 : 1);
      if (outcome === "success" || outcome === "retired") {
        const result = await runCommandWithTimeout([realGit!, "rev-parse", "--show-toplevel"], {
          cwd: dir,
          timeoutMs: 5_000,
          baseEnv,
        });
        expect(result.code).toBe(0);
        expect(await fs.realpath(result.stdout.trim())).toBe(await fs.realpath(dir));
      } else {
        await expectPathMissing(path.join(dir, ".git"));
        await expectBootstrapSeeded(dir);
      }
    } finally {
      gate.release.resolve();
      filesystemBlock.release();
      connection?.end();
      await Promise.allSettled([first, follower]);
      connection?.destroy();
      await listener.releaseListener();
      await listener.claim.release();
      await drainGlobalSingletonLifecycleState("restart", { retainSharedState: true });
    }
  },
);

describe.runIf(process.platform !== "win32" && process.getuid?.() !== 0)(
  "workspace permission failures",
  () => {
    afterEach(async () => {
      await fs.chmod(tempDir, 0o700);
    });

    it("reports unreadable instructions when the workspace can be listed but not searched", async () => {
      await fs.chmod(tempDir, 0o444);
      await expect(fs.readdir(tempDir)).resolves.toEqual([]);
      await expect(readWorkspaceFile(AGENTS)).rejects.toMatchObject({ code: "EACCES" });

      const files = await loadWorkspaceBootstrapFiles(tempDir, [AGENTS, USER]);
      expect(files).toMatchObject([
        { name: AGENTS, missing: false, content: expect.stringContaining("[UNREADABLE:") },
      ]);
    });

    it.each([
      [0o300, [AGENTS, MEMORY, USER]],
      [0o000, [AGENTS, MEMORY, USER]],
      [0o300, [AGENTS]],
    ] as const)(
      "retains present optional bootstrap entries when root mode is %s: %j",
      async (mode, present) => {
        for (const name of present) {
          await fs.writeFile(path.join(tempDir, name), `content:${name}`);
        }
        await fs.chmod(tempDir, mode);
        await expect(fs.readdir(tempDir)).rejects.toMatchObject({ code: "EACCES" });
        const files = await loadWorkspaceBootstrapFiles(tempDir, [AGENTS, MEMORY, USER]);
        expect(files.toSorted((a, b) => a.name.localeCompare(b.name))).toMatchObject(
          [...present].toSorted().map((name) => ({
            name,
            missing: false,
            content: mode === 0o300 ? `content:${name}` : expect.stringContaining("[UNREADABLE:"),
          })),
        );
      },
    );

    it.each(["skip-bootstrap", "onboarding", "surviving skills"] as const)(
      "rejects unlistable %s setup without changing content or state",
      async (kind) => {
        const bootstrap = kind !== "skip-bootstrap";
        if (!bootstrap) {
          await writeWorkspaceFile(MEMORY, "user memory");
        }
        await ensureWorkspace(bootstrap);
        const before = await readWorkspaceState(tempDir);
        const names = await fs.readdir(tempDir);
        const file = !bootstrap
          ? MEMORY
          : kind === "onboarding"
            ? BOOTSTRAP
            : "skills/local-skill/SKILL.md";
        if (kind === "surviving skills") {
          await replaceWorkspace({ [file]: "custom skill" });
        }
        if (kind === "onboarding") {
          expect(before.setupCompletedAt).toBeUndefined();
        }
        const content = await readWorkspaceFile(file);
        await fs.chmod(tempDir, bootstrap ? 0o300 : 0o100);
        await expect(ensureWorkspace(bootstrap)).rejects.toMatchObject({ code: "EACCES" });
        if (!bootstrap) {
          await fs.chmod(tempDir, 0o700);
          expect((await fs.readdir(tempDir)).toSorted()).toEqual(names.toSorted());
        }
        expect(await readWorkspaceFile(file)).toBe(content);
        expect(await readWorkspaceState(tempDir)).toEqual(before);
      },
    );
  },
);
