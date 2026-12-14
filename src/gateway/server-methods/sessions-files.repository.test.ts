import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { setImmediate } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, expect, it, onTestFinished, vi } from "vitest";
import { createNoisyPngBuffer } from "../../../test/helpers/image-fixtures.js";
import { resolveLocalPathToCwd, selectReadPath } from "../../agents/sessions/tools/path-utils.js";
import * as worktreeGit from "../../agents/worktrees/git.js";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "../../config/runtime-snapshot.js";
import { resolveDefaultSessionStorePath } from "../../config/sessions/paths.js";
import { upsertSessionEntryCore } from "../../config/sessions/session-accessor.js";
import { replaceSessionEntry } from "../../config/sessions/session-accessor.sqlite-entry.js";
import { memorySessionActorOwners } from "../../config/sessions/session-actor-memory-owner.js";
import type { withSessionTranscriptDeltaReader } from "../../config/sessions/session-transcript-delta-read.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { NodeWorkerWorkspaceRuntime } from "../../node-host/node-worker-workspace.js";
import { runSessionMutation } from "../../sessions/session-controller.lifecycle.js";
import { createDeferredCore } from "../../shared/deferred.js";
import { closeOpenClawAgentDatabasesAsync } from "../../state/openclaw-agent-db.js";
import { resolveIncognitoOpenClawAgentSqlitePath } from "../../state/openclaw-agent-db.paths.js";
import { closeOpenClawStateDatabaseByPathAsync } from "../../state/openclaw-state-db.js";
import { createSessionRepositoryWorkspaceStore } from "../../state/session-repository-workspaces.js";
import { withEnvAsync } from "../../test-utils/env.js";
import { execNodeEvalSync } from "../../test-utils/node-process.js";
import {
  NODE_WORKSPACE_DRAIN_COMMAND,
  parseNodeWorkerWorkspaceExecInput,
} from "../../worker/node-workspace-protocol.js";
import { WORKSPACE_INSPECTION_COMMAND } from "../../worker/workspace-inspection-protocol.js";
import { nodeWorkerGatewayNamespace } from "../worker-environments/node-worker-gateway-namespace.js";
import {
  BUILD,
  createManager,
  environment,
  transport,
  workspaceTransfer,
} from "../worker-environments/node-worker-tunnel.test-support.js";
import { bindRepositoryDiskForTest } from "../worker-environments/repository-disk-authority.test-support.js";
import { stageSessionRepositoryCheckpoint } from "../worker-environments/session-repository-checkpoints.js";
import type { WorkerWorkspaceCommand } from "../worker-environments/tunnel-contract.js";
import { captureWorkspaceManifest } from "../worker-environments/workspace-manifest-worker.js";
import { serializeWorkerWorkspaceManifest } from "../worker-environments/workspace-manifest.js";
import { WORKSPACE_PREVIEW_MAX_BYTES } from "../workspace-file-limits.js";
import { downloadRepositoryArtifact } from "./session-repository-artifacts.js";
import { loadSessionDiff } from "./sessions-diff.js";
import { sessionsFilesHandlers } from "./sessions-files.js";
import {
  assistantToolCall,
  createSessionFilesHandlerInvoker,
  createSessionFilesClient,
  createSessionFileDownloadClient,
  openSessionFileDownload,
  createWorkspaceFixture,
  hashContent,
  removeWorkspaceFixture,
} from "./sessions-files.test-support.js";

const mocks = vi.hoisted(() => ({
  workspace: vi.fn(),
  store: vi.fn(),
  open: vi.fn(),
  visibleMessages: [] as unknown[],
}));
vi.mock("../../agents/agent-scope.js", async (original) => ({
  ...(await original<typeof import("../../agents/agent-scope.js")>()),
  resolveAgentWorkspaceDir: mocks.workspace,
}));
vi.mock("../../state/session-repository-workspaces.js", async (original) => ({
  ...(await original<typeof import("../../state/session-repository-workspaces.js")>()),
  getSessionRepositoryWorkspaceStore: mocks.store,
}));
vi.mock("./open-path.js", async (original) => ({
  ...(await original<typeof import("./open-path.js")>()),
  execOpenPath: mocks.open,
}));
// mock-isolation: Repository file tests supply transcript pages directly; exercise workspace policy without SQLite history.
vi.mock("../../config/sessions/session-transcript-delta-read.js", async () => {
  const { visibleMessageEvent } = await import("./sessions-files.test-support.js");
  return {
    withSessionTranscriptDeltaReader: ((_scope, consume) =>
      consume({
        visible: async () =>
          mocks.visibleMessages.length === 0
            ? { kind: "missing" }
            : {
                kind: "page",
                cursor: "visible-messages-final",
                events: mocks.visibleMessages.map(visibleMessageEvent),
                hasMore: false,
                serializedBytes: 100,
              },
        raw: async () => {
          throw new Error("File browsing must consume visible transcript pages");
        },
        replayGroups: async () => {
          throw new Error("File browsing must consume visible transcript pages");
        },
      })) satisfies typeof withSessionTranscriptDeltaReader,
  };
});

const invoke = createSessionFilesHandlerInvoker(sessionsFilesHandlers);
const files = createSessionFilesClient(invoke, () => ({ sessionKey, context }));
let sessionKey = "agent:main:repository";
const gatewayDeviceId = "repository-gateway";
const identity = {
  gatewayNamespace: nodeWorkerGatewayNamespace(gatewayDeviceId),
  environmentId: "test-environment",
  sessionId: "test-session",
  generation: 1,
};
let gatewayRoot: string;
let nodeRoot: string;
let workspace: string;
let store: ReturnType<typeof createSessionRepositoryWorkspaceStore>;
let source: Awaited<ReturnType<typeof store.create>>;
let runtime: NodeWorkerWorkspaceRuntime;
let generation: number;
let active: boolean;
let onTunnel: (() => void | Promise<void>) | undefined;
let onResult: (() => void) | undefined;
let sessionId: string;
let lifecycleRevision: string;
let archivedAt: number | undefined;
let deviceConnected: boolean;
let placementDir: string | undefined;
let deviceFolderPath: string | undefined;
// Device activity tests bind a device folder outside private worker storage, as the tunnel does.
const bindDeviceFolder = () => {
  deviceFolderPath = fs.realpathSync.native(fs.mkdtempSync(path.join(nodeRoot, "device-folder-")));
  workspace = deviceFolderPath;
};
let run: ReturnType<
  typeof vi.fn<(command: WorkerWorkspaceCommand) => ReturnType<NodeWorkerWorkspaceRuntime["exec"]>>
>;
let context: ReturnType<typeof requestContext>;

function git(...args: string[]): string {
  return execFileSync("git", ["-C", workspace, ...args], { encoding: "utf8" }).trim();
}

const workspaceFile = (name: string) => path.join(workspace, name);
const readFile = (name: string) => fs.readFileSync(workspaceFile(name), "utf8");
const writeFile = (name: string, content: string | Buffer) =>
  fs.writeFileSync(workspaceFile(name), content);
const capture = (baseCommit = source.baseCommit) =>
  captureWorkspaceManifest({ root: workspace, baseCommit });
const edit = (content = "saved\n", expectedHash = hashContent("before\n")) => ({
  path: "changed.txt",
  content,
  expectedHash,
});
const createRepository = (url: string) =>
  store.create({ agentId: "main", sessionKey, url, assertCurrent() {} });
async function publishCheckpoint(base: Awaited<ReturnType<typeof capture>>, current = base) {
  const staged = await stageSessionRepositoryCheckpoint({
    store,
    workspaceId: source.workspaceId,
    expectedRevision: source.revision,
    stagingRoot: workspace,
    baseManifestRaw: serializeWorkerWorkspaceManifest(base.manifest),
    currentManifestRaw: serializeWorkerWorkspaceManifest(current.manifest),
    baseManifestRef: base.manifestRef,
    currentManifestRef: current.manifestRef,
    assertCurrent() {},
  });
  source = await staged.publish();
}
async function bindBase(baseCommit: string, baseManifestHash: string) {
  source = await store.bindBase({
    workspaceId: source.workspaceId,
    expectedRevision: source.revision,
    baseCommit,
    baseManifestHash,
    assertCurrent() {},
  });
}

function requestContext() {
  return {
    logGateway: createSubsystemLogger("test/repository-files"),
    getRuntimeConfig: () => ({ agents: { entries: { main: {} } } }),
    workerRepositoryWorkspaceMutationService: {
      mutate: async <T>(params: {
        assertCurrent: () => void;
        mutate: (assertCurrent: () => void) => Promise<{ changed: boolean; value: T }>;
      }): Promise<T> => (await params.mutate(params.assertCurrent)).value,
    },
    nodeRegistry: {
      get: (nodeId: string) => (deviceConnected && nodeId === "paired-device" ? {} : undefined),
    },
    workerSessionPlacementService: {
      getMany: () =>
        new Map([
          [
            identity.sessionId,
            {
              sessionId: identity.sessionId,
              sessionKey,
              agentId: "main",
              state: active ? "active" : "reclaimed",
              generation,
              environmentId: identity.environmentId,
              activeOwnerEpoch: 1,
              remoteWorkspaceDir: placementDir ?? workspace,
            },
          ],
        ]),
    },
    workerEnvironmentService: {
      get: () => ({ state: "attached", ownerEpoch: 1, attachedSessionIds: [identity.sessionId] }),
      startTunnel: async () => {
        await onTunnel?.();
        return { environmentId: identity.environmentId, ownerEpoch: 1, runWorkspaceCommand: run };
      },
    },
  };
}

beforeEach(async () => {
  sessionKey = "agent:main:repository";
  vi.clearAllMocks();
  gatewayRoot = createWorkspaceFixture("repository-files-gateway-");
  vi.stubEnv("OPENCLAW_STATE_DIR", gatewayRoot);
  nodeRoot = createWorkspaceFixture("repository-files-node-");
  generation = 1;
  active = true;
  sessionId = identity.sessionId;
  lifecycleRevision = "original";
  archivedAt = undefined;
  deviceConnected = true;
  placementDir = undefined;
  deviceFolderPath = undefined;
  onTunnel = undefined;
  onResult = undefined;
  runtime = new NodeWorkerWorkspaceRuntime({
    root: path.join(nodeRoot, "runtime"),
    env: { PATH: process.env.PATH, HOME: nodeRoot },
  });
  workspace = (await runtime.exec({ ...identity, argv: ["git", "init", "-q", "-b", "main"] }))
    .workspaceDir;
  git("config", "user.name", "Repository Test");
  git("config", "user.email", "repository@example.test");
  git("config", "commit.gpgsign", "false");
  writeFile("README", "untouched source\n");
  writeFile("changed.txt", "before\n");
  git("add", ".");
  git("commit", "-qm", "base");
  store = createSessionRepositoryWorkspaceStore({ path: path.join(gatewayRoot, "state.sqlite") });
  source = await createRepository("https://example.test/repository.git");
  const base = await capture(git("rev-parse", "HEAD"));
  await bindBase(base.manifest.baseCommit!, base.manifestRef);
  await publishCheckpoint(base);
  mocks.store.mockReturnValue(store);
  mocks.workspace.mockReturnValue(gatewayRoot);
  context = requestContext();
  setRuntimeConfigSnapshot(context.getRuntimeConfig());
  await persistSessionEntry();
  run = vi.fn(async (command: WorkerWorkspaceCommand) => {
    command.assertCurrent?.();
    const input = parseNodeWorkerWorkspaceExecInput(
      JSON.stringify({
        ...identity,
        ...(deviceFolderPath ? { deviceFolder: deviceFolderPath } : {}),
        argv: command.argv,
        input: command.input,
      }),
    );
    const result = await runtime.exec(input);
    onResult?.();
    return result;
  });
});

afterEach(async () => {
  await closeOpenClawStateDatabaseByPathAsync(path.join(gatewayRoot, "state.sqlite"));
  await closeOpenClawAgentDatabasesAsync(gatewayRoot);
  clearRuntimeConfigSnapshot();
  vi.unstubAllEnvs();
  removeWorkspaceFixture(nodeRoot);
  removeWorkspaceFixture(gatewayRoot);
});

async function persistSessionEntry() {
  await upsertSessionEntryCore(
    { agentId: "main", sessionKey },
    {
      sessionId,
      repositoryWorkspaceId: source.workspaceId,
      lifecycleRevision,
      archivedAt,
      updatedAt: Date.now(),
    },
  );
}

it.skipIf(process.platform === "win32")(
  "streams retained repository bytes through the Gateway spawn broker",
  async () => {
    const base = await capture();
    const bytes = Buffer.from("retained repository download through the real broker\n");
    writeFile("retained.txt", bytes);
    await publishCheckpoint(base, await capture());
    const download = await downloadRepositoryArtifact(
      { kind: "stored", repository: source, store, assertCurrent() {}, [Symbol.dispose]() {} },
      "retained.txt",
    );
    if (download.status !== "ok") {
      throw new Error("Retained repository file is unavailable");
    }
    const moduleUrl = (relative: string) => pathToFileURL(path.resolve(relative)).href;
    const output = execNodeEvalSync(
      `
        import {createSpawnBrokerHost} from ${JSON.stringify(moduleUrl("src/process/spawn-broker/host.ts"))};
        import {runWithSpawnBroker} from ${JSON.stringify(moduleUrl("src/process/spawn-broker/context.ts"))};
        import {streamRepositoryArtifact} from ${JSON.stringify(moduleUrl("src/gateway/server-methods/session-repository-artifacts.ts"))};
        const broker = createSpawnBrokerHost();
        await broker.ready();
        try {
          await runWithSpawnBroker(broker, async () => {
            const chunks = [];
            const access = {
              repository: ${JSON.stringify(source)},
              store: {artifactPath: () => ${JSON.stringify(store.artifactPath(source.workspaceId))}},
              assertCurrent() {},
            };
            for await (const chunk of streamRepositoryArtifact(
              access, ${JSON.stringify(download.identity)}, 0, ${bytes.length}, new AbortController().signal
            )) chunks.push(chunk);
            process.stdout.write(Buffer.concat(chunks));
          });
        } finally {
          await broker.close();
        }
      `,
      { imports: [moduleUrl("scripts/tsx.mjs")], timeout: 15_000 },
    );
    expect(Buffer.from(output)).toEqual(bytes);
  },
);

it("refuses stored file fallback when the repository belongs to a retained disk", async () => {
  source = await bindRepositoryDiskForTest(source, sessionId, store.path);
  active = false;
  for (const operation of ["list", "get", "download"] as const) {
    await expect(
      files.request(operation, operation === "list" ? undefined : "changed.txt"),
    ).rejects.toThrow("repository disk is unavailable");
  }
  expect(run).not.toHaveBeenCalled();
  expect(mocks.workspace).not.toHaveBeenCalled();
});

it("keeps incognito repository downloads alive after their RPC planning borrow ends", async () => {
  using connection = createSessionFileDownloadClient();
  const baseCommit = source.baseCommit!;
  const baseManifestHash = source.baseManifestHash!;
  sessionKey = "agent:main:dashboard:incognito-repository-download";
  source = await createRepository("https://example.test/private.git");
  await bindBase(baseCommit, baseManifestHash);
  const storePath = resolveIncognitoOpenClawAgentSqlitePath({ agentId: "main" });
  onTestFinished(() =>
    memorySessionActorOwners.closeDatabase({ agentId: "main", path: storePath }),
  );
  await replaceSessionEntry(
    { sessionKey, storePath },
    {
      sessionId,
      updatedAt: 1,
      incognito: true,
      repositoryWorkspaceId: source.workspaceId,
      lifecycleRevision,
    },
  );
  const download = await files.ok("download", "README", undefined, connection);
  const fetched = await connection.fetch(download.url);
  expect(fetched.response.statusCode).toBe(200);
  expect(Buffer.from(fetched.body as Uint8Array).toString()).toBe("untouched source\n");
  memorySessionActorOwners.closeDatabase({ agentId: "main", path: storePath });
  expect((await connection.fetch(download.url)).response.statusCode).toBe(404);
});

it("downloads original live repository bytes in bounded windows and rejects stale placement", async () => {
  using connection = createSessionFileDownloadClient();
  const bytes = Buffer.alloc(8 * 1024 * 1024 + 3, 0xff);
  writeFile("binary.zip", bytes);
  const download = await files.ok("download", "binary.zip", undefined, connection);
  expect(download.filename).toBe("binary.zip");
  expect(run.mock.calls.every(([command]) => JSON.parse(command.input!).offset === undefined)).toBe(
    true,
  );
  const nextWindow = createDeferredCore();
  onTestFinished(() => nextWindow.resolve());
  const readWindow = run.getMockImplementation()!;
  run.mockImplementation(async (command) => {
    const { offset } = JSON.parse(command.input!);
    if (offset > 0) {
      await nextWindow.promise;
    }
    return readWindow(command);
  });
  const response = await openSessionFileDownload(connection.client, download.url);
  expect(response.status).toBe(200);
  const reader = response.body!.getReader();
  const first = await reader.read();
  expect(first.value!.length).toBeGreaterThan(0);
  expect(Buffer.from(first.value!).equals(bytes.subarray(0, first.value!.length))).toBe(true);
  nextWindow.resolve();
  const chunks = [first.value!];
  for (let next = await reader.read(); !next.done; next = await reader.read()) {
    chunks.push(next.value);
  }
  expect(Buffer.concat(chunks).equals(bytes)).toBe(true);
  const windows = await Promise.all(run.mock.results.map((call) => call.value));
  expect(windows.every((result) => Buffer.byteLength(result.stdout) < 2 * 1024 * 1024)).toBe(true);
  for (const filePath of [
    "../outside",
    "/etc/passwd",
    path.join(nodeRoot, ".openclaw/tmp/report.txt"),
  ]) {
    expect(await files.error("download", filePath, undefined, connection)).toMatchObject({
      details: { type: "session_file_not_found", reason: "outside_session_boundary" },
    });
  }
  onResult = () => {
    generation++;
  };
  expect((await connection.fetch(download.url)).response.statusCode).toBe(404);
  expect(mocks.workspace).not.toHaveBeenCalled();
});

it("browses, previews, edits and diffs only the live repository without a Gateway checkout", async () => {
  const list = await files.ok("list");
  const listedPaths = list.browser.entries.map((entry: { path: string }) => entry.path);
  expect(listedPaths).toContain("README");
  expect(listedPaths).not.toContain("package.json");
  expect(list.root).toBeUndefined();
  const before = await files.ok("get", "changed.txt");
  expect(before.source).toEqual({ workspaceId: source.workspaceId, root: null, fileRoot: null });
  const content = "x".repeat(192 * 1024);
  await files.ok("set", { ...edit(content, before.file.hash), expectedSource: before.source });
  const saved = await files.ok("get", "changed.txt");
  expect(saved.file).toMatchObject({ content, hash: hashContent(content) });
  expect(saved.root).toBeUndefined();
  expect(saved.source).toEqual(before.source);
  await expect(
    files.request("set", {
      ...edit("wrong repository", saved.file.hash),
      expectedSource: { ...before.source, workspaceId: "different-repository" },
    }),
  ).rejects.toMatchObject({ error: { details: { type: "session_file_source_changed" } } });
  expect((await files.ok("get", "changed.txt")).file.content).toBe(content);
  const stale = await files.error("set", edit("stale", before.file.hash));
  expect(stale.details.type).toBe("session_file_conflict");
  writeFile("changed.txt", "after\n");
  git("add", ".");
  git("commit", "-qm", "session change");
  writeFile("second.txt", "second edit\n");
  const diff = await loadSessionDiff({ sessionKey }, context as never);
  expect(diff.root).toBeUndefined();
  expect(diff.files).toMatchObject([
    { path: "changed.txt", patch: expect.stringContaining("+after") },
    { path: "second.txt", patch: expect.stringContaining("+second edit") },
  ]);
  const summary = await loadSessionDiff({ sessionKey, summaryOnly: true }, context as never);
  expect(summary.root).toBeUndefined();
  expect(summary.files).toEqual([
    { path: "changed.txt", status: "modified", additions: 1, deletions: 1 },
    { path: "second.txt", status: "added", additions: 1, deletions: 0, untracked: true },
  ]);
  expect(summary.additions).toBe(2);
  expect(summary.deletions).toBe(1);
  expect(summary.commits).toBeUndefined();
  expect(await files.ok("reveal")).toMatchObject({
    ok: false,
    error: expect.stringContaining("no Gateway checkout"),
  });
  expect(mocks.open).not.toHaveBeenCalled();
  expect(mocks.workspace).not.toHaveBeenCalled();
});

it.each(["tunnel", "result"])("rejects a replaced placement after %s work", async (phase) => {
  const replace = () => {
    generation++;
  };
  if (phase === "tunnel") {
    onTunnel = replace;
  } else {
    onResult = replace;
  }
  await expect(files.request("get", "README")).rejects.toThrow("placement changed");
  expect(mocks.workspace).not.toHaveBeenCalled();
});

it.each(["reset", "archive", "lifecycle revision"])(
  "rejects a session %s before dispatching an editor write",
  async (change) => {
    onTunnel = async () => {
      if (change === "reset") {
        sessionId = "replacement";
      } else if (change === "archive") {
        archivedAt = Date.now();
      } else {
        lifecycleRevision = `${lifecycleRevision}-next`;
      }
      await persistSessionEntry();
    };
    await expect(files.request("set", edit("unowned"))).rejects.toMatchObject({
      name: "SessionMutationAuthorizationChangedError",
      error: {
        code: "FORBIDDEN",
        message: "Session workspace changed during file access",
      },
    });
    expect(run).not.toHaveBeenCalled();
    expect(readFile("changed.txt")).toBe("before\n");
  },
);

it("reads a live repository document's assets beside its literal @ directory", async () => {
  fs.mkdirSync(workspaceFile("@team"));
  fs.mkdirSync(workspaceFile("team"));
  writeFile("@team/index.html", '<link rel="stylesheet" href="style.css">');
  writeFile("@team/style.css", "body { color: teal; }\n");
  writeFile("team/style.css", "body { color: red; }\n");
  const listed = await files.ok("list", { path: "./@team" });
  const document = listed.browser.entries.find(
    (entry: { name: string }) => entry.name === "index.html",
  )!.path;
  expect(document).toBe("./@team/index.html");
  const { assets } = await files.ok("assets", { path: document, refs: ["style.css"] });
  expect(assets).toEqual([
    expect.objectContaining({ content: Buffer.from("body { color: teal; }\n").toString("base64") }),
  ]);
});

it.runIf(process.platform !== "win32")(
  "reads a live repository document's assets beside its literal backslash directory",
  async () => {
    fs.mkdirSync(workspaceFile("docs\\archive"));
    fs.mkdirSync(workspaceFile("docs/archive"), { recursive: true });
    writeFile("docs\\archive/index.html", '<link rel="stylesheet" href="style.css">');
    writeFile("docs\\archive/style.css", "body { color: teal; }\n");
    writeFile("docs/archive/style.css", "body { color: red; }\n");
    const document = (await files.ok("get", "docs\\archive/index.html")).file.workspacePath;
    expect(document).toBe("docs\\archive/index.html");
    const { assets } = await files.ok("assets", { path: document, refs: ["style.css"] });
    expect(assets).toEqual([
      expect.objectContaining({
        content: Buffer.from("body { color: teal; }\n").toString("base64"),
      }),
    ]);
    writeFile("index.html", '<link rel="stylesheet" href="%5Cstyle.css">');
    writeFile("\\style.css", "body { color: navy; }\n");
    writeFile("style.css", "body { color: maroon; }\n");
    const root = await files.ok("assets", { path: "index.html", refs: ["%5Cstyle.css"] });
    expect(root.assets).toEqual([
      expect.objectContaining({
        ref: "%5Cstyle.css",
        content: Buffer.from("body { color: navy; }\n").toString("base64"),
      }),
    ]);
  },
);

it("searches stopped repository artifacts using equivalent sigma forms", async () => {
  const base = await capture();
  const retainedPath = "ΕΛΕΓΧΟΣ/README.md";
  fs.mkdirSync(workspaceFile("ΕΛΕΓΧΟΣ"));
  writeFile(retainedPath, "retained Greek report\n");
  await publishCheckpoint(base, await capture());
  active = false;
  for (const search of ["Σ", "σ", "ς"]) {
    const found = await files.ok("list", { search });
    expect(found.browser.entries.map((entry: { path: string }) => entry.path)).toEqual([
      retainedPath,
    ]);
    expect(found.browser).not.toHaveProperty("truncated");
  }
  expect((await files.ok("get", retainedPath)).file.content).toBe("retained Greek report\n");
  expect(run).not.toHaveBeenCalled();
});

it.each(["second-München.txt", "second-Mu\u0308nchen.txt"])(
  "keeps stopped inspection limited to verified changed artifacts (%s)",
  async (storedName) => {
    const changedPaths = ["changed.txt", "oversized.txt", storedName];
    const oversizedBytes = Buffer.alloc(8 * 1024 * 1024 + 1, 97);
    const base = await capture();
    writeFile("changed.txt", "retained first\n");
    writeFile(storedName, "retained second\n");
    writeFile("oversized.txt", oversizedBytes);
    await publishCheckpoint(base, await capture());
    expect((await files.error("get", "oversized.txt")).details).toEqual({
      type: "session_file_too_large",
      maxPreviewBytes: WORKSPACE_PREVIEW_MAX_BYTES,
      path: "oversized.txt",
      size: oversizedBytes.length,
      source: { workspaceId: source.workspaceId, root: null, fileRoot: null },
    });
    expect(run).toHaveBeenCalledOnce();
    active = false;
    const originalGitRead = worktreeGit.runGitBuffered;
    using hostReads = vi.spyOn(worktreeGit, "runGitBuffered");
    const list = await files.ok("list");
    expect(list.browser.entries.map((entry: { path: string }) => entry.path)).toEqual(changedPaths);
    const search = storedName.normalize(storedName === storedName.normalize("NFC") ? "NFD" : "NFC");
    const found = await files.ok("list", { search });
    expect(found.browser.entries.map((entry: { path: string }) => entry.path)).toEqual([
      storedName,
    ]);
    const retained = await files.ok("get", storedName);
    expect(retained.file.content).toBe("retained second\n");
    expect(retained.file.hash).toBeUndefined();
    expect(retained.root).toBeUndefined();
    expect(retained.source).toEqual({
      workspaceId: source.workspaceId,
      root: null,
      fileRoot: null,
    });
    const blobsRead = () => hostReads.mock.calls.filter(([, args]) => args[1] === "--batch").length;
    using connection = createSessionFileDownloadClient();
    const download = await files.ok("download", "oversized.txt", undefined, connection);
    const fetched = await connection.fetch(download.url);
    expect(fetched.response.statusCode).toBe(200);
    expect(Buffer.from(fetched.body as Uint8Array).equals(oversizedBytes)).toBe(true);
    await files.error("download", "README", undefined, connection);
    await files.error("download", "../changed.txt", undefined, connection);
    const beforeOversized = blobsRead();
    expect(beforeOversized).toBeGreaterThan(0);
    expect(await files.error("get", "oversized.txt")).toEqual({
      code: "INVALID_REQUEST",
      message: "session file is too large to preview",
      details: {
        type: "session_file_too_large",
        path: "oversized.txt",
        maxPreviewBytes: WORKSPACE_PREVIEW_MAX_BYTES,
        size: oversizedBytes.length,
        source: retained.source,
      },
    });
    expect(blobsRead()).toBe(beforeOversized);
    await expect(files.request("get", "README")).rejects.toThrow("not a retained changed artifact");
    const diff = await loadSessionDiff({ sessionKey }, context as never);
    expect(diff.unavailableReason).toBe("workspace_stopped");
    expect(diff.files.map((file) => file.path)).toEqual(changedPaths);
    expect(run).toHaveBeenCalledOnce();
    expect(mocks.workspace).not.toHaveBeenCalled();

    hostReads.mockImplementation(async (...args) => {
      const result = await originalGitRead(...args);
      if (args[1][1] !== "--batch") {
        return result;
      }
      const stdout = Buffer.from(result.stdout);
      const contentStart = stdout.indexOf(0x0a) + 1;
      stdout[contentStart] = stdout[contentStart]! ^ 0xff;
      return { ...result, stdout };
    });
    await expect(files.request("get", storedName)).rejects.toThrow(
      "staged result payload is invalid",
    );
    hostReads.mockImplementation(async (...args) => {
      const result = await originalGitRead(...args);
      if (args[1][1] === "--batch") {
        lifecycleRevision = `${lifecycleRevision}-next`;
        await persistSessionEntry();
      }
      return result;
    });
    expect(await files.error("get", storedName)).toEqual({
      code: "FORBIDDEN",
      message: "Session workspace changed during file access",
    });
  },
);

it.each(["symlink", "hardlink"])(
  "does not expose an outside %s through remote preview or diff",
  async (kind) => {
    const outside = path.join(nodeRoot, "outside.txt");
    fs.writeFileSync(outside, "outside marker\n");
    if (kind === "symlink") {
      fs.symlinkSync(outside, path.join(workspace, "link.txt"));
    } else {
      fs.linkSync(outside, path.join(workspace, "link.txt"));
    }
    await files.error("get", "link.txt");
    await files.error("get", "../outside.txt");
    const diff = await loadSessionDiff({ sessionKey }, context as never);
    expect(JSON.stringify(diff)).not.toContain("outside marker");
  },
);

it("keeps a timed-out remote save owned until its physical write drains before Stop", async () => {
  const writing = createDeferredCore();
  const releaseWrite = createDeferredCore();
  const draining = createDeferredCore();
  const target = fs.realpathSync(path.join(workspace, "changed.txt"));
  const realRename = fs.promises.rename.bind(fs.promises);
  const renameSpy = vi.spyOn(fs.promises, "rename").mockImplementation(async (...args) => {
    if (args[1] === target) {
      writing.resolve();
      await releaseWrite.promise;
    }
    return await realRename(...args);
  });
  onTestFinished(() => renameSpy.mockRestore());
  const record = {
    ...environment(),
    environmentId: identity.environmentId,
    ownerEpoch: identity.generation,
    attachedSessionIds: [identity.sessionId],
  };
  const nodeTransport = transport();
  let physicalWrite: Promise<unknown> | undefined;
  nodeTransport.invoke = async (request) => {
    expect(request.isDispatchAuthorized()).toBe(true);
    request.onDispatchReady?.("editor-timeout-invoke");
    const input = parseNodeWorkerWorkspaceExecInput(JSON.stringify(request.params));
    if (input.argv[0] === WORKSPACE_INSPECTION_COMMAND) {
      const cancelled = new AbortController();
      physicalWrite = withEnvAsync({ FS_SAFE_NATIVE_MODE: "off" }, () =>
        runtime.exec(input, cancelled.signal),
      );
      void physicalWrite.catch(() => undefined);
      await writing.promise;
      cancelled.abort();
      return { ok: false, error: { code: "TIMEOUT", message: "node invoke timed out" } };
    }
    expect(input.argv).toEqual([NODE_WORKSPACE_DRAIN_COMMAND]);
    if (physicalWrite) {
      draining.resolve();
    }
    return { ok: true, payloadJSON: JSON.stringify(await runtime.exec(input, request.signal)) };
  };
  const manager = createManager(record, {
    gatewayDeviceId,
    getTransport: () => nodeTransport,
    workspaceTransfer: { ...workspaceTransfer(), prepareRepository: vi.fn(async () => {}) },
  });
  manager.bindWorkspaceBindingResolver(async () => ({
    source: {
      kind: "repository",
      baseCommit: source.baseCommit!,
      baseManifestRef: source.baseManifestHash!,
    },
    manifestRef: source.baseManifestHash!,
    remoteWorkspaceDir: workspace,
  }));
  const managerContext = {
    ...context,
    workerEnvironmentService: {
      ...context.workerEnvironmentService,
      startTunnel: () =>
        manager.start({
          executionMode: "remote-exec",
          environmentId: identity.environmentId,
          ownerEpoch: identity.generation,
          sessionId: identity.sessionId,
          deviceId: record.nodeDeviceId!,
          expectedBuild: BUILD,
        }),
    },
  };
  let saveSettled = false;
  const saving = files
    .request("set", edit(), managerContext)
    .then(
      () => undefined,
      (error: unknown) => error,
    )
    .finally(() => {
      saveSettled = true;
    });
  await draining.promise;
  let stopEntered = false;
  let contentAtStop: string | undefined;
  const stopping = runSessionMutation({
    scope: resolveDefaultSessionStorePath("main"),
    identities: [sessionKey, identity.sessionId],
    run: async () => {
      stopEntered = true;
      await manager.stop(identity.environmentId, identity.generation);
      contentAtStop = readFile("changed.txt");
      active = false;
    },
  });
  try {
    await setImmediate();
    expect(saveSettled).toBe(false);
    expect(stopEntered).toBe(false);
    expect(readFile("changed.txt")).toBe("before\n");
  } finally {
    releaseWrite.resolve();
    await Promise.allSettled([saving, stopping, physicalWrite]);
  }
  expect(await saving).toEqual(
    expect.objectContaining({ message: expect.stringContaining("TIMEOUT") }),
  );
  await stopping;
  expect(contentAtStop).toBe("saved\n");
  expect(manager.status(identity.environmentId)).toBe("stopped");
});

it("reads an existing device folder on its device, never the Gateway copy", async () => {
  using connection = createSessionFileDownloadClient();
  sessionKey = "agent:main:dashboard:device-folder-files";
  writeFile("notes.txt", "device notes\n");
  // The same relative path exists on the Gateway host with different bytes.
  fs.writeFileSync(path.join(gatewayRoot, "notes.txt"), "GATEWAY COPY\n");
  await upsertSessionEntryCore(
    { agentId: "main", sessionKey },
    {
      sessionId,
      deviceFolder: { deviceId: "paired-device", path: workspace },
      spawnedCwd: gatewayRoot,
      lifecycleRevision,
      updatedAt: Date.now(),
    },
  );

  const listed = await files.ok("list");
  expect(JSON.stringify(listed)).toContain("notes.txt");
  const opened = (await files.ok("get", "notes.txt")).file;
  expect(opened.content).toBe("device notes\n");
  // Device folders are read-only here, so the UI must not offer an edit.
  expect(opened.hash).toBeUndefined();
  // A listed @-prefixed name is literal, even beside its unprefixed sibling.
  writeFile("@report.txt", "literal at\n");
  writeFile("report.txt", "sibling\n");
  // Every spelling of the same top-level selection stays literal, including ones the reader expands.
  vi.stubEnv("HOME", path.dirname(workspace));
  const spellings = [
    "@report.txt",
    "./@report.txt",
    path.join(workspace, "@report.txt"),
    pathToFileURL(path.join(workspace, "@report.txt")).href,
    `~/${path.basename(workspace)}/@report.txt`,
  ];
  for (const spelling of spellings) {
    expect((await files.ok("get", spelling)).file.content).toBe("literal at\n");
  }
  const operations = () =>
    run.mock.calls.map(([command]) => JSON.parse(command.input!).operation as string);
  const prepareOnly = async (target: string) => {
    const before = run.mock.calls.length;
    await files.ok("download", target, undefined, connection);
    return operations().slice(before);
  };
  // Only an ambiguous top-level @ name pays one extra get to verify the opened file.
  expect(await prepareOnly("report.txt")).toEqual(["download"]);
  expect(await prepareOnly("@report.txt")).toEqual(["get", "download"]);
  const literal = await files.ok("download", "@report.txt", undefined, connection);
  expect(literal.filename).toBe("@report.txt");
  expect(Buffer.from((await connection.fetch(literal.url)).body as Uint8Array).toString()).toBe(
    "literal at\n",
  );
  // An older device reader echoes @report.txt but opens report.txt; refuse instead of serving it.
  const currentReader = run.getMockImplementation()!;
  run.mockImplementation(async (command) => {
    const input = JSON.parse(command.input!);
    if (typeof input.path !== "string" || !input.path.endsWith("@report.txt")) {
      return currentReader(command);
    }
    const result = await currentReader({
      ...command,
      input: JSON.stringify({ ...input, path: "report.txt" }),
    });
    const output = JSON.parse(result.stdout);
    if (output.file) {
      output.file.path = "@report.txt";
      output.file.name = "@report.txt";
    }
    if (output.filename) {
      output.filename = "@report.txt";
    }
    return { ...result, stdout: JSON.stringify(output) };
  });
  for (const spelling of spellings) {
    await expect(files.request("get", spelling)).rejects.toThrow("Update OpenClaw on the device");
    // Downloads may report the refusal as a rejection or an error response.
    const refusedDownload = await files.request("download", spelling, undefined, connection).then(
      (result) => JSON.stringify(result),
      (error: unknown) => String(error),
    );
    expect(refusedDownload).toContain("Update OpenClaw on the device");
  }
  run.mockImplementation(currentReader);
  const download = await files.ok("download", "notes.txt", undefined, connection);
  expect(download.filename).toBe("notes.txt");
  const fetched = await connection.fetch(download.url);
  expect(Buffer.from(fetched.body as Uint8Array).toString()).toBe("device notes\n");
  expect(await files.error("get", "../outside")).toMatchObject({
    details: { type: "session_file_not_found", reason: "outside_session_boundary" },
  });
  expect(run).toHaveBeenCalled();
  expect(mocks.workspace).not.toHaveBeenCalled();

  expect(
    (
      await files.error("set", {
        path: "notes.txt",
        content: "changed",
        expectedHash: hashContent("device notes\n"),
      })
    ).details,
  ).toMatchObject({ type: "device_folder_files_unavailable" });
  expect(readFile("notes.txt")).toBe("device notes\n");

  // The environment stays attached while its device reconnects; reads fail at once.
  deviceConnected = false;
  run.mockClear();
  await expect(files.request("get", "notes.txt")).rejects.toThrow("offline");
  expect(run).not.toHaveBeenCalled();
});

it("lists device-folder write and read activity resolved on the device", async () => {
  bindDeviceFolder();
  sessionKey = "agent:main:dashboard:device-folder-activity";
  writeFile("notes.txt", "device notes\n");
  writeFile("README.md", "device readme\n");
  fs.writeFileSync(path.join(gatewayRoot, "gateway-only.txt"), "GATEWAY COPY\n");
  await upsertSessionEntryCore(
    { agentId: "main", sessionKey },
    {
      sessionId,
      deviceFolder: { deviceId: "paired-device", path: workspace },
      spawnedCwd: gatewayRoot,
      lifecycleRevision,
      updatedAt: Date.now(),
    },
  );
  mocks.visibleMessages = [
    assistantToolCall("write", { path: path.join(workspace, "notes.txt"), content: "x" }),
    assistantToolCall("read", { path: "README.md" }),
    assistantToolCall("read", { path: path.join(gatewayRoot, "gateway-only.txt") }),
  ];
  try {
    const listed = await files.ok("list");
    expect(
      listed.files.map((file: { workspacePath?: string; kind: string; missing?: boolean }) => [
        file.workspacePath,
        file.kind,
        file.missing,
      ]),
    ).toEqual([
      ["notes.txt", "modified", false],
      ["README.md", "read", false],
    ]);
    const all = await files.ok("list", { path: "" });
    expect(JSON.stringify(all.entries ?? all)).toContain("notes.txt");
    expect(JSON.stringify(listed)).not.toContain("gateway-only");
    expect(mocks.workspace).not.toHaveBeenCalled();
  } finally {
    mocks.visibleMessages = [];
  }
});

it.each([
  ["current", "both siblings"],
  ["current", "plain only"],
  ["older", "both siblings"],
  ["older", "plain only"],
] as const)(
  "opens and downloads the file the read tool selected for device activity (%s reader, %s)",
  async (reader, variant) => {
    bindDeviceFolder();
    using connection = createSessionFileDownloadClient();
    sessionKey = `agent:main:dashboard:device-folder-activity-${reader}-${variant === "plain only" ? "plain" : "both"}`;
    if (reader === "older") {
      // An older device inspector strips a leading @ when resolving activity and exact reads.
      const currentReader = run.getMockImplementation()!;
      run.mockImplementation(async (command) => {
        const input = JSON.parse(command.input!);
        if (input.operation !== "list") {
          return typeof input.path === "string"
            ? currentReader({
                ...command,
                input: JSON.stringify({
                  ...input,
                  path: input.path.replace(/^\.\//, "").replace(/^@/, ""),
                }),
              })
            : currentReader(command);
        }
        const requested = new Map<string, string>();
        const strippedFiles = (input.files as { path: string; kind: string }[]).map((file) => {
          const stripped = file.path.startsWith("@") ? file.path.slice(1) : file.path;
          requested.set(stripped, file.path);
          return { path: stripped, kind: file.kind };
        });
        const result = await currentReader({
          ...command,
          input: JSON.stringify({ ...input, files: strippedFiles }),
        });
        const output = JSON.parse(result.stdout);
        for (const file of output.files ?? []) {
          file.path = requested.get(file.path) ?? file.path;
        }
        return { ...result, stdout: JSON.stringify(output) };
      });
    }
    writeFile("report.txt", "plain report\n");
    if (variant === "both siblings") {
      writeFile("@report.txt", "literal at\n");
    }
    writeFile("notes.txt", "device notes\n");
    const toolSelected = fs.readFileSync(resolveLocalPathToCwd("@report.txt", workspace), "utf8");
    expect(toolSelected).toBe(variant === "both siblings" ? "literal at\n" : "plain report\n");
    await upsertSessionEntryCore(
      { agentId: "main", sessionKey },
      {
        sessionId,
        deviceFolder: { deviceId: "paired-device", path: workspace },
        spawnedCwd: gatewayRoot,
        lifecycleRevision,
        updatedAt: Date.now(),
      },
    );
    mocks.visibleMessages = [
      assistantToolCall("read", { path: "x".repeat(4097) }),
      assistantToolCall("read", { path: "@report.txt" }),
      assistantToolCall("write", { path: "notes.txt", content: "x" }),
    ];
    const inputs = () =>
      run.mock.calls.map(
        ([command]) => JSON.parse(command.input!) as { operation: string; files?: unknown[] },
      );
    const bytes = async (target: string) => {
      const download = await files.ok("download", target, undefined, connection);
      return Buffer.from((await connection.fetch(download.url)).body as Uint8Array).toString();
    };
    try {
      const listed = await files.ok("list");
      const read = listed.files.find((file: { kind: string }) => file.kind === "read") as {
        path: string;
        missing?: boolean;
        workspacePath?: string;
      };
      expect(read).toBeDefined();
      if (reader === "older" && variant === "both siblings") {
        expect(read).toMatchObject({ path: "@report.txt", missing: true });
        expect(read.workspacePath).toBeUndefined();
      } else {
        expect((await files.ok("get", read.path)).file.content).toBe(toolSelected);
        expect(await bytes(read.path)).toBe(toolSelected);
      }
      expect(listed.files.find((file: { kind: string }) => file.kind === "modified")?.path).toBe(
        "notes.txt",
      );
      expect((await files.ok("get", "report.txt")).file.content).toBe("plain report\n");

      run.mockClear();
      expect((await files.ok("get", "notes.txt")).file.content).toBe("device notes\n");
      await files.ok("assets", { path: "notes.txt", refs: [] });
      expect(await bytes("notes.txt")).toBe("device notes\n");
      for (const input of inputs()) {
        expect(input.files ?? []).toEqual([]);
      }
      run.mockClear();
      await files.ok("list");
      expect(inputs().find((input) => input.operation === "list")?.files).toEqual([
        { path: "notes.txt", kind: "modified" },
        { path: "@report.txt", kind: "read" },
      ]);
    } finally {
      mocks.visibleMessages = [];
    }
  },
);

it("opens the file a live repository Read row lists when @ and plain siblings exist", async () => {
  writeFile("report.txt", "plain report\n");
  writeFile("@report.txt", "literal at\n");
  mocks.visibleMessages = [assistantToolCall("read", { path: "@report.txt" })];
  try {
    const listed = await files.ok("list");
    const read = listed.files.find((file: { kind: string }) => file.kind === "read") as {
      path: string;
      workspacePath?: string;
      missing?: boolean;
    };
    expect(read).toMatchObject({ missing: false });
    const listedTarget = fs.readFileSync(
      path.join(workspace, read.workspacePath ?? read.path),
      "utf8",
    );
    expect((await files.ok("get", read.path)).file.content).toBe(listedTarget);
  } finally {
    mocks.visibleMessages = [];
  }
});

it("keeps a valid @ fallback Read row in a device folder larger than one page", async () => {
  bindDeviceFolder();
  sessionKey = "agent:main:dashboard:device-folder-activity-large";
  writeFile("report.txt", "plain report\n");
  for (let index = 0; index < 300; index++) {
    writeFile(`filler-${String(index).padStart(3, "0")}.txt`, "x");
  }
  await upsertSessionEntryCore(
    { agentId: "main", sessionKey },
    {
      sessionId,
      deviceFolder: { deviceId: "paired-device", path: workspace },
      spawnedCwd: gatewayRoot,
      lifecycleRevision,
      updatedAt: Date.now(),
    },
  );
  mocks.visibleMessages = [assistantToolCall("read", { path: "@report.txt" })];
  try {
    const listed = await files.ok("list");
    expect(listed.browser.truncated).toBe(true);
    const read = listed.files.find((file: { kind: string }) => file.kind === "read") as {
      path: string;
      missing?: boolean;
    };
    expect(read).toMatchObject({ path: "report.txt", missing: false });
    expect((await files.ok("get", read.path)).file.content).toBe("plain report\n");
  } finally {
    mocks.visibleMessages = [];
  }
});

it("resolves device Read activity through the read tool's unique filename match", async () => {
  bindDeviceFolder();
  using connection = createSessionFileDownloadClient();
  sessionKey = "agent:main:dashboard:device-folder-activity-variants";
  writeFile("d\u2019accord.txt", "curly unique\n");
  writeFile("e'clair.txt", "straight sibling\n");
  writeFile("e\u2019clair.txt", "curly sibling\n");
  const tool = async (requested: string) =>
    selectReadPath(resolveLocalPathToCwd(requested, workspace), (candidate) =>
      fs.promises.access(candidate),
    );
  expect(await tool("d'accord.txt")).toMatchObject({ kind: "variant" });
  expect(await tool("e\u2018clair.txt")).toMatchObject({ kind: "ambiguous" });
  await upsertSessionEntryCore(
    { agentId: "main", sessionKey },
    {
      sessionId,
      deviceFolder: { deviceId: "paired-device", path: workspace },
      spawnedCwd: gatewayRoot,
      lifecycleRevision,
      updatedAt: Date.now(),
    },
  );
  mocks.visibleMessages = [
    assistantToolCall("read", { path: "d'accord.txt" }),
    assistantToolCall("read", { path: "e\u2018clair.txt" }),
  ];
  try {
    const listed = await files.ok("list");
    const unique = listed.files.find(
      (file: { path: string }) => file.path === "d\u2019accord.txt",
    ) as { path: string; missing?: boolean };
    expect(unique).toMatchObject({ missing: false });
    expect((await files.ok("get", unique.path)).file.content).toBe("curly unique\n");
    const download = await files.ok("download", unique.path, undefined, connection);
    expect(Buffer.from((await connection.fetch(download.url)).body as Uint8Array).toString()).toBe(
      "curly unique\n",
    );
    expect(unique).toMatchObject({ name: "d\u2019accord.txt" });
    expect(listed.files).toContainEqual(
      expect.objectContaining({ path: "e\u2018clair.txt", missing: true }),
    );
    expect((await files.ok("get", "e'clair.txt")).file.content).toBe("straight sibling\n");
    expect(await files.error("get", "d'accord.txt")).toMatchObject({
      details: { type: "session_file_not_found" },
    });

    // A sibling created after the read is a new current match: the row names the file it opens.
    writeFile("d'accord.txt", "created later\n");
    const relisted = await files.ok("list");
    const current = relisted.files.find(
      (file: { kind: string; path: string }) => file.kind === "read" && file.path.startsWith("d"),
    ) as { path: string; name: string; missing?: boolean };
    expect(current).toMatchObject({ path: "d'accord.txt", name: "d'accord.txt", missing: false });
    expect((await files.ok("get", current.path)).file.content).toBe("created later\n");
    expect((await files.ok("get", "d\u2019accord.txt")).file.content).toBe("curly unique\n");
    for (const row of relisted.files as { path: string; name: string; missing?: boolean }[]) {
      if (!row.missing) {
        expect(row.name).toBe(path.basename(row.path));
      }
    }
  } finally {
    mocks.visibleMessages = [];
  }
});

it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
  "keeps device folder browsing when a read activity path is inaccessible",
  async () => {
    bindDeviceFolder();
    sessionKey = "agent:main:dashboard:device-folder-activity-inaccessible";
    writeFile("README.md", "device readme\n");
    fs.mkdirSync(path.join(workspace, "private"));
    writeFile("private/report.txt", "secret\n");
    fs.chmodSync(path.join(workspace, "private"), 0o000);
    await upsertSessionEntryCore(
      { agentId: "main", sessionKey },
      {
        sessionId,
        deviceFolder: { deviceId: "paired-device", path: workspace },
        spawnedCwd: gatewayRoot,
        lifecycleRevision,
        updatedAt: Date.now(),
      },
    );
    mocks.visibleMessages = [assistantToolCall("read", { path: "private/report.txt" })];
    try {
      const listed = await files.ok("list");
      expect(listed.browser.entries.map((entry: { path: string }) => entry.path)).toContain(
        "README.md",
      );
      expect(listed.files).toContainEqual(
        expect.objectContaining({ path: "private/report.txt", missing: true }),
      );
    } finally {
      fs.chmodSync(path.join(workspace, "private"), 0o755);
      mocks.visibleMessages = [];
    }
  },
);

it("keeps the device folder page when expanded activity exceeds the inspection bound", async () => {
  bindDeviceFolder();
  sessionKey = "agent:main:dashboard:device-folder-activity-bound";
  writeFile("README.md", "device readme\n");
  const names = Array.from(
    { length: 4800 },
    (_, index) => `${String(index).padStart(5, "0")}-${"a".repeat(190)}.txt`,
  );
  fs.mkdirSync(path.join(workspace, "long"), { recursive: true });
  for (const name of names) {
    fs.writeFileSync(path.join(workspace, "long", name), "x");
  }
  await upsertSessionEntryCore(
    { agentId: "main", sessionKey },
    {
      sessionId,
      deviceFolder: { deviceId: "paired-device", path: workspace },
      spawnedCwd: gatewayRoot,
      lifecycleRevision,
      updatedAt: Date.now(),
    },
  );
  mocks.visibleMessages = names.map((name) => assistantToolCall("read", { path: `long/${name}` }));
  try {
    const listed = await files.ok("list");
    expect(listed.browser.entries.map((entry: { path: string }) => entry.path)).toEqual(
      expect.arrayContaining(["README.md", "long"]),
    );
    expect(listed.files.length).toBeGreaterThan(0);
    expect(listed.files.length).toBeLessThan(names.length);
    const searched = await files.ok("list", { search: "README" });
    expect(searched.browser.entries.map((entry: { path: string }) => entry.path)).toContain(
      "README.md",
    );
  } finally {
    mocks.visibleMessages = [];
  }
}, 120_000);

it("opens home-relative files in a device folder below an @ directory", async () => {
  using connection = createSessionFileDownloadClient();
  sessionKey = "agent:main:dashboard:device-folder-at-parent";
  placementDir = "/home/user/@team/project";
  await upsertSessionEntryCore(
    { agentId: "main", sessionKey },
    {
      sessionId,
      deviceFolder: { deviceId: "paired-device", path: placementDir },
      lifecycleRevision,
      updatedAt: Date.now(),
    },
  );
  writeFile("notes.txt", "device notes\n");
  writeFile("@report.txt", "literal at\n");
  writeFile("report.txt", "sibling\n");
  const currentReader = run.getMockImplementation()!;
  run.mockImplementation(async (command) => {
    const input = JSON.parse(command.input!);
    const home = /^~\/+@team\/project\//;
    return currentReader(
      typeof input.path === "string" && home.test(input.path)
        ? {
            ...command,
            input: JSON.stringify({ ...input, path: input.path.replace(home, "./") }),
          }
        : command,
    );
  });
  expect((await files.ok("get", "~/@team/project/notes.txt")).file.content).toBe("device notes\n");
  expect((await files.ok("get", "~/@team/project/@report.txt")).file.content).toBe("literal at\n");
  expect((await files.ok("get", "~//@team/project/@report.txt")).file.content).toBe("literal at\n");
  const download = await files.ok("download", "~/@team/project/notes.txt", undefined, connection);
  expect(Buffer.from((await connection.fetch(download.url)).body as Uint8Array).toString()).toBe(
    "device notes\n",
  );
});

it("opens a home-relative @ file on a Windows device whatever the folder's case", async () => {
  using connection = createSessionFileDownloadClient();
  sessionKey = "agent:main:dashboard:device-folder-windows-home-case";
  placementDir = "C:\\Users\\Alex\\Project";
  await upsertSessionEntryCore(
    { agentId: "main", sessionKey },
    {
      sessionId,
      deviceFolder: { deviceId: "paired-device", path: placementDir },
      lifecycleRevision,
      updatedAt: Date.now(),
    },
  );
  writeFile("@report.txt", "literal at\n");
  writeFile("report.txt", "sibling\n");
  const currentReader = run.getMockImplementation()!;
  run.mockImplementation(async (command) => {
    const input = JSON.parse(command.input!);
    const home = /^~[\\/]+project[\\/]/i;
    return currentReader(
      typeof input.path === "string" && home.test(input.path)
        ? {
            ...command,
            input: JSON.stringify({ ...input, path: input.path.replace(home, "./") }),
          }
        : command,
    );
  });
  expect((await files.ok("get", "~/project/@report.txt")).file.content).toBe("literal at\n");
  const download = await files.ok("download", "~/project/@report.txt", undefined, connection);
  expect(Buffer.from((await connection.fetch(download.url)).body as Uint8Array).toString()).toBe(
    "literal at\n",
  );
});

it("opens a home reference that leaves home for the device folder", async () => {
  using connection = createSessionFileDownloadClient();
  sessionKey = "agent:main:dashboard:device-folder-home-parent";
  placementDir = "/srv/project";
  await upsertSessionEntryCore(
    { agentId: "main", sessionKey },
    {
      sessionId,
      deviceFolder: { deviceId: "paired-device", path: placementDir },
      lifecycleRevision,
      updatedAt: Date.now(),
    },
  );
  writeFile("@report.txt", "literal at\n");
  writeFile("report.txt", "sibling\n");
  const home = "~/../../srv/project/";
  const currentReader = run.getMockImplementation()!;
  run.mockImplementation(async (command) => {
    const input = JSON.parse(command.input!);
    return currentReader(
      typeof input.path === "string" && input.path.startsWith(home)
        ? {
            ...command,
            input: JSON.stringify({ ...input, path: `./${input.path.slice(home.length)}` }),
          }
        : command,
    );
  });
  expect((await files.ok("get", `${home}@report.txt`)).file.content).toBe("literal at\n");
  fs.mkdirSync(workspaceFile("docs"));
  writeFile("docs/index.html", '<link rel="stylesheet" href="style.css">');
  writeFile("docs/style.css", "body { color: teal; }\n");
  const { assets } = await files.ok("assets", {
    path: `${home}docs/index.html`,
    refs: ["style.css"],
  });
  expect(assets).toEqual([
    expect.objectContaining({ content: Buffer.from("body { color: teal; }\n").toString("base64") }),
  ]);
  const download = await files.ok("download", `${home}@report.txt`, undefined, connection);
  expect(Buffer.from((await connection.fetch(download.url)).body as Uint8Array).toString()).toBe(
    "literal at\n",
  );
});

it("opens a home @ file in a device folder that contains home", async () => {
  using connection = createSessionFileDownloadClient();
  sessionKey = "agent:main:dashboard:device-folder-contains-home";
  placementDir = "/home";
  await upsertSessionEntryCore(
    { agentId: "main", sessionKey },
    {
      sessionId,
      deviceFolder: { deviceId: "paired-device", path: placementDir },
      lifecycleRevision,
      updatedAt: Date.now(),
    },
  );
  fs.mkdirSync(workspaceFile("alex"));
  writeFile("alex/@report.txt", "literal at\n");
  writeFile("alex/report.txt", "sibling\n");
  const currentReader = run.getMockImplementation()!;
  const homeReader = (target: string) => async (command: Parameters<typeof currentReader>[0]) => {
    const input = JSON.parse(command.input!);
    return currentReader(
      input.path === "~/@report.txt"
        ? { ...command, input: JSON.stringify({ ...input, path: target }) }
        : command,
    );
  };
  run.mockImplementation(homeReader("./alex/@report.txt"));
  expect((await files.ok("get", "~/@report.txt")).file.content).toBe("literal at\n");
  const download = await files.ok("download", "~/@report.txt", undefined, connection);
  expect(Buffer.from((await connection.fetch(download.url)).body as Uint8Array).toString()).toBe(
    "literal at\n",
  );
  fs.mkdirSync(workspaceFile("~team"));
  writeFile("~team/@report.txt", "team at\n");
  run.mockImplementation(async (command) => {
    const input = JSON.parse(command.input!);
    return currentReader(
      input.path === "~/../~team/@report.txt"
        ? { ...command, input: JSON.stringify({ ...input, path: "./~team/@report.txt" }) }
        : command,
    );
  });
  expect((await files.ok("get", "~/../~team/@report.txt")).file.content).toBe("team at\n");
  run.mockImplementation(homeReader("./alex/report.txt"));
  await expect(files.request("get", "~/@report.txt")).rejects.toThrow(
    "rename the file without the leading @",
  );
});

it("cancels a pending device-folder download window when the browser cancels", async () => {
  using connection = createSessionFileDownloadClient();
  sessionKey = "agent:main:dashboard:device-folder-cancel";
  await upsertSessionEntryCore(
    { agentId: "main", sessionKey },
    {
      sessionId,
      deviceFolder: { deviceId: "paired-device", path: workspace },
      lifecycleRevision,
      updatedAt: Date.now(),
    },
  );
  const bytes = Buffer.alloc(8 * 1024 * 1024 + 3, 0xee);
  writeFile("large.bin", bytes);
  const download = await files.ok("download", "large.bin", undefined, connection);
  const pending = createDeferredCore<AbortSignal | undefined>();
  const readWindow = run.getMockImplementation()!;
  run.mockImplementation(async (command) => {
    if (JSON.parse(command.input!).offset > 0) {
      pending.resolve(command.signal);
      await new Promise<void>((resolve) => {
        if (!command.signal) {
          setTimeout(resolve, 2_000);
          return;
        }
        command.signal.addEventListener("abort", () => resolve(), { once: true });
      });
      command.signal?.throwIfAborted();
    }
    return readWindow(command);
  });
  const response = await openSessionFileDownload(connection.client, download.url);
  expect(response.status).toBe(200);
  const reader = response.body!.getReader();
  expect((await reader.read()).value!.length).toBeGreaterThan(0);
  const signal = await pending.promise;
  await reader.cancel();
  // The device command waiting on the next window stops with the browser.
  await vi.waitFor(() => expect(signal?.aborted).toBe(true));
});

it("cancels device-folder download preparation when the browser leaves", async () => {
  using connection = createSessionFileDownloadClient();
  sessionKey = "agent:main:dashboard:device-folder-prepare-cancel";
  await upsertSessionEntryCore(
    { agentId: "main", sessionKey },
    {
      sessionId,
      deviceFolder: { deviceId: "paired-device", path: workspace },
      lifecycleRevision,
      updatedAt: Date.now(),
    },
  );
  writeFile("notes.txt", "device notes\n");
  const download = await files.ok("download", "notes.txt", undefined, connection);
  const pending = createDeferredCore<AbortSignal | undefined>();
  const readWindow = run.getMockImplementation()!;
  run.mockImplementation(async (command) => {
    pending.resolve(command.signal);
    await new Promise<void>((resolve) => {
      if (!command.signal) {
        setTimeout(resolve, 2_000);
        return;
      }
      command.signal.addEventListener("abort", () => resolve(), { once: true });
    });
    command.signal?.throwIfAborted();
    return readWindow(command);
  });
  const browser = new AbortController();
  const response = openSessionFileDownload(connection.client, download.url, {
    signal: browser.signal,
  }).catch(() => undefined);
  const signal = await pending.promise;
  browser.abort();
  await response;
  // The device command preparing the redeemed download stops with the browser.
  await vi.waitFor(() => expect(signal?.aborted).toBe(true));
});

it("opens equivalent home spellings and absolute-document assets in a device folder", async () => {
  sessionKey = "agent:main:dashboard:device-folder-literal";
  await upsertSessionEntryCore(
    { agentId: "main", sessionKey },
    {
      sessionId,
      deviceFolder: { deviceId: "paired-device", path: workspace },
      lifecycleRevision,
      updatedAt: Date.now(),
    },
  );
  // Equivalent home-relative spellings open the same file without an update prompt.
  fs.mkdirSync(workspaceFile("@team"));
  writeFile("@team/report.txt", "team\n");
  vi.stubEnv("HOME", path.dirname(workspace));
  expect(
    (await files.ok("get", `~/${path.basename(workspace)}/@team/./report.txt`)).file.content,
  ).toBe("team\n");
  // A POSIX backslash is part of the literal name, not a separator.
  writeFile("@team\\report.txt", "backslash name\n");
  expect((await files.ok("get", "@team\\report.txt")).file.content).toBe("backslash name\n");
  // Preview assets resolve beside an absolute in-folder document.
  fs.mkdirSync(workspaceFile("docs"));
  writeFile("docs/index.html", '<link rel="stylesheet" href="style.css">');
  writeFile("docs/style.css", "body { color: teal; }\n");
  const { assets } = await files.ok("assets", {
    path: workspaceFile("docs/index.html"),
    refs: ["style.css"],
  });
  expect(assets).toEqual([expect.objectContaining({ ref: "style.css", mimeType: "text/css" })]);
});

// Windows cannot create the literal backslash directory.
it.skipIf(process.platform === "win32")(
  "joins preview assets inside a literal backslash directory on a POSIX device",
  async () => {
    sessionKey = "agent:main:dashboard:device-folder-backslash-assets";
    await upsertSessionEntryCore(
      { agentId: "main", sessionKey },
      {
        sessionId,
        deviceFolder: { deviceId: "paired-device", path: workspace },
        lifecycleRevision,
        updatedAt: Date.now(),
      },
    );
    fs.mkdirSync(workspaceFile("docs\\archive"));
    fs.mkdirSync(workspaceFile("docs/archive"), { recursive: true });
    writeFile("docs\\archive/index.html", '<link rel="stylesheet" href="style.css">');
    writeFile("docs\\archive/style.css", "body { color: teal; }\n");
    writeFile("docs/archive/style.css", "body { color: red; }\n");
    for (const document of [
      "docs\\archive/index.html",
      workspaceFile("docs\\archive/index.html"),
    ]) {
      const { assets } = await files.ok("assets", { path: document, refs: ["style.css"] });
      expect(assets).toEqual([
        expect.objectContaining({
          ref: "style.css",
          content: Buffer.from("body { color: teal; }\n").toString("base64"),
        }),
      ]);
    }
  },
);

// Windows cannot create the literal backslash directory.
it.skipIf(process.platform === "win32")(
  "browses a literal backslash folder on a POSIX device, not its slash sibling",
  async () => {
    using connection = createSessionFileDownloadClient();
    sessionKey = "agent:main:dashboard:device-folder-backslash-list";
    await upsertSessionEntryCore(
      { agentId: "main", sessionKey },
      {
        sessionId,
        deviceFolder: { deviceId: "paired-device", path: workspace },
        lifecycleRevision,
        updatedAt: Date.now(),
      },
    );
    fs.mkdirSync(workspaceFile("docs\\archive"));
    fs.mkdirSync(workspaceFile("docs/archive"), { recursive: true });
    writeFile("docs\\archive/literal.txt", "literal folder\n");
    writeFile("docs/archive/sibling.txt", "slash sibling\n");
    const listed = await files.ok("list", { path: "docs\\archive" });
    expect(listed.browser.path).toBe("docs\\archive");
    expect(listed.browser.entries.map((entry: { path: string }) => entry.path)).toEqual([
      "docs\\archive/literal.txt",
    ]);
    fs.mkdirSync(workspaceFile("@team/docs\\archive"), { recursive: true });
    fs.mkdirSync(workspaceFile("@team/docs/archive"), { recursive: true });
    writeFile("@team/docs\\archive/literal.txt", "team literal folder\n");
    writeFile("@team/docs/archive/sibling.txt", "team slash sibling\n");
    const searched = await files.ok("list", { search: "literal" });
    expect(searched.browser.entries.map((entry: { path: string }) => entry.path)).toEqual(
      expect.arrayContaining(["docs\\archive/literal.txt", "./@team/docs\\archive/literal.txt"]),
    );
    for (const [selection, content] of [
      [listed.browser.entries[0].path, "literal folder\n"],
      ["./@team/docs\\archive/literal.txt", "team literal folder\n"],
    ] as const) {
      const opened = (await files.ok("get", selection)).file;
      expect(opened.content).toBe(content);
      const download = await files.ok("download", opened.workspacePath, undefined, connection);
      expect(
        Buffer.from((await connection.fetch(download.url)).body as Uint8Array).toString(),
      ).toBe(content);
    }
    // An older device reader lists the slash sibling instead; refuse rather than show it.
    const currentReader = run.getMockImplementation()!;
    run.mockImplementation(async (command) => {
      const input = JSON.parse(command.input!);
      return currentReader(
        input.operation === "list" && typeof input.path === "string"
          ? {
              ...command,
              input: JSON.stringify({ ...input, path: input.path.replaceAll("\\", "/") }),
            }
          : command,
      );
    });
    onTestFinished(() => {
      run.mockImplementation(currentReader);
    });
    for (const selection of ["docs\\archive", "@team/docs\\archive", "./@team/docs\\archive"]) {
      await expect(files.request("list", { path: selection })).rejects.toThrow(
        "Update OpenClaw on the device",
      );
    }
  },
);

it("opens a folder literally named ~ from browse and search, then downloads what get returned", async () => {
  using connection = createSessionFileDownloadClient();
  sessionKey = "agent:main:dashboard:device-folder-tilde";
  await upsertSessionEntryCore(
    { agentId: "main", sessionKey },
    {
      sessionId,
      deviceFolder: { deviceId: "paired-device", path: workspace },
      lifecycleRevision,
      updatedAt: Date.now(),
    },
  );
  vi.stubEnv("HOME", workspace);
  fs.mkdirSync(workspaceFile("~"));
  writeFile("~/report.txt", "tilde folder\n");
  writeFile("report.txt", "home sibling, longer\n");
  const bytes = async (target: string) => {
    const download = await files.ok("download", target, undefined, connection);
    return Buffer.from((await connection.fetch(download.url)).body as Uint8Array).toString();
  };
  const openAndDownload = async (selection: string) => {
    const opened = (await files.ok("get", selection)).file;
    return {
      content: opened.content,
      workspacePath: opened.workspacePath,
      saved: await bytes(opened.workspacePath),
    };
  };
  const tildeFile = {
    content: "tilde folder\n",
    workspacePath: "./~/report.txt",
    saved: "tilde folder\n",
  };
  const root = await files.ok("list");
  expect(root.browser.entries.map((entry: { path: string }) => entry.path)).toContain("./~");
  const browsed = await files.ok("list", { path: "./~" });
  expect(browsed.browser.path).toBe("./~");
  expect(browsed.browser.entries.map((entry: { path: string }) => entry.path)).toEqual([
    "./~/report.txt",
  ]);
  const searched = await files.ok("list", { search: "report" });
  const searchPaths = searched.browser.entries.map((entry: { path: string }) => entry.path);
  expect(searchPaths).toEqual(expect.arrayContaining(["./~/report.txt", "report.txt"]));
  for (const selection of [
    browsed.browser.entries[0].path,
    "./~/report.txt",
    workspaceFile("~/report.txt"),
  ]) {
    expect(await openAndDownload(selection)).toEqual(tildeFile);
  }
  expect(await openAndDownload("report.txt")).toEqual({
    content: "home sibling, longer\n",
    workspacePath: "report.txt",
    saved: "home sibling, longer\n",
  });
  // A true home reference still means the device's home.
  expect((await openAndDownload("~/report.txt")).saved).toBe("home sibling, longer\n");

  const currentReader = run.getMockImplementation()!;
  onTestFinished(() => {
    run.mockImplementation(currentReader);
  });
  // An older reader reports its canonical name unescaped; the Gateway still returns a reusable path.
  run.mockImplementation(async (command) => {
    const result = await currentReader(command);
    const output = JSON.parse(result.stdout);
    if (output.file?.workspacePath) {
      output.file.workspacePath = output.file.workspacePath.replace(/^\.\//, "");
    }
    for (const entry of output.browser?.entries ?? []) {
      entry.path = entry.path.replace(/^\.\//, "");
    }
    return { ...result, stdout: JSON.stringify(output) };
  });
  expect(
    (await files.ok("list", { search: "report" })).browser.entries.map(
      (entry: { path: string }) => entry.path,
    ),
  ).toEqual(expect.arrayContaining(["./~/report.txt", "report.txt"]));
  expect(await openAndDownload("./~/report.txt")).toEqual(tildeFile);
  // An older reader lists the home directory for ./~; refuse instead of showing it.
  run.mockImplementation(async (command) => {
    const input = JSON.parse(command.input!);
    const result = await currentReader(
      input.operation === "list" && input.path === "./~"
        ? { ...command, input: JSON.stringify({ ...input, path: "." }) }
        : command,
    );
    const output = JSON.parse(result.stdout);
    if (input.operation === "list" && input.path === "./~" && output.browser) {
      output.browser.path = "~";
    }
    return { ...result, stdout: JSON.stringify(output) };
  });
  await expect(files.request("list", { path: "./~" })).rejects.toThrow(
    "Update OpenClaw on the device",
  );
  // An older reader opens the entry but rereads it as home to download; refuse that too.
  run.mockImplementation(async (command) => {
    const input = JSON.parse(command.input!);
    return currentReader(
      input.operation === "download" && input.path === "./~/report.txt"
        ? { ...command, input: JSON.stringify({ ...input, path: "~/report.txt" }) }
        : command,
    );
  });
  const refused = await files.request("download", "./~/report.txt", undefined, connection).then(
    (result) => JSON.stringify(result),
    (error: unknown) => String(error),
  );
  expect(refused).toContain("Update OpenClaw on the device");

  run.mockImplementation(currentReader);
  expect(await openAndDownload("~/~/report.txt")).toEqual(tildeFile);
  run.mockImplementation(async (command) => {
    const input = JSON.parse(command.input!);
    const reread: Record<string, string> = {
      "~/~/report.txt": "~/report.txt",
      "./~/report.txt": "report.txt",
    };
    return currentReader(
      reread[input.path]
        ? { ...command, input: JSON.stringify({ ...input, path: reread[input.path] }) }
        : command,
    );
  });
  for (const selection of ["~/~/report.txt", "./~/report.txt"]) {
    await expect(files.request("get", selection)).rejects.toThrow("rename the folder named ~");
  }
  const homeRefused = await files.request("download", "~/~/report.txt", undefined, connection).then(
    (result) => JSON.stringify(result),
    (error: unknown) => String(error),
  );
  expect(homeRefused).toContain("rename the folder named ~");
});

it.skipIf(process.platform === "win32")(
  "keeps an encoded backslash in a POSIX device asset reference",
  async () => {
    sessionKey = "agent:main:dashboard:device-folder-encoded-asset";
    await upsertSessionEntryCore(
      { agentId: "main", sessionKey },
      {
        sessionId,
        deviceFolder: { deviceId: "paired-device", path: workspace },
        lifecycleRevision,
        updatedAt: Date.now(),
      },
    );
    fs.mkdirSync(workspaceFile("docs\\archive"));
    fs.mkdirSync(workspaceFile("docs/archive"), { recursive: true });
    writeFile("index.html", '<link rel="stylesheet" href="docs%5Carchive/style.css">');
    writeFile("docs\\archive/style.css", "body { color: teal; }\n");
    writeFile("docs/archive/style.css", "body { color: red; }\n");
    writeFile("\\style.css", "body { color: navy; }\n");
    const { assets } = await files.ok("assets", {
      path: "index.html",
      refs: ["docs%5Carchive/style.css", "%5Cstyle.css"],
    });
    expect(assets).toEqual([
      expect.objectContaining({
        ref: "docs%5Carchive/style.css",
        content: Buffer.from("body { color: teal; }\n").toString("base64"),
      }),
      expect.objectContaining({
        ref: "%5Cstyle.css",
        content: Buffer.from("body { color: navy; }\n").toString("base64"),
      }),
    ]);
  },
);

it("joins preview assets beside a device document opened by file URL", async () => {
  sessionKey = "agent:main:dashboard:device-folder-file-url-assets";
  await upsertSessionEntryCore(
    { agentId: "main", sessionKey },
    {
      sessionId,
      deviceFolder: { deviceId: "paired-device", path: workspace },
      lifecycleRevision,
      updatedAt: Date.now(),
    },
  );
  fs.mkdirSync(workspaceFile("docs"));
  writeFile("docs/index.html", '<link rel="stylesheet" href="style.css">');
  writeFile("docs/style.css", "body { color: teal; }\n");
  writeFile("style.css", "body { color: red; }\n");
  const document = pathToFileURL(workspaceFile("docs/index.html")).href;
  expect((await files.ok("get", document)).file.workspacePath).toBe("docs/index.html");
  const { assets } = await files.ok("assets", { path: document, refs: ["style.css"] });
  expect(assets).toEqual([
    expect.objectContaining({ content: Buffer.from("body { color: teal; }\n").toString("base64") }),
  ]);
});

it("reads device HTML media assets up to the asset limit like a local session, and after reconnect", async () => {
  using connection = createSessionFileDownloadClient();
  const png = createNoisyPngBuffer(370, 370);
  const oversized = createNoisyPngBuffer(700, 700);
  expect(png.length).toBeGreaterThan(WORKSPACE_PREVIEW_MAX_BYTES);
  expect(png.length).toBeLessThan(1024 * 1024);
  expect(oversized.length).toBeGreaterThan(1024 * 1024);
  const samples = Buffer.alloc(800);
  const wav = Buffer.concat([
    Buffer.from("RIFF"),
    Buffer.from(Uint32Array.of(36 + samples.length).buffer),
    Buffer.from("WAVEfmt "),
    Buffer.from(Uint32Array.of(16).buffer),
    Buffer.from(Uint16Array.of(1, 1).buffer),
    Buffer.from(Uint32Array.of(8000, 16000).buffer),
    Buffer.from(Uint16Array.of(2, 16).buffer),
    Buffer.from("data"),
    Buffer.from(Uint32Array.of(samples.length).buffer),
    samples,
  ]);
  const policy =
    "default-src 'none'; img-src 'self'; media-src 'self'; script-src 'self'; style-src 'self'; connect-src 'none'; font-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'";
  const html = `<!doctype html><html><head><meta http-equiv="Content-Security-Policy" content="${policy}"></head><body><img src="photo.png"><audio controls src="tone.wav"></audio><img src="poster.png"></body></html>`;
  const refs = ["photo.png", "tone.wav", "poster.png"];
  const expected = [
    { ref: "photo.png", mimeType: "image/png", content: png.toString("base64") },
    {
      ref: "tone.wav",
      mimeType: expect.stringMatching(/^audio\//u),
      content: wav.toString("base64"),
    },
    { ref: "poster.png", error: "too_large" },
  ];
  for (const root of [workspace, gatewayRoot]) {
    fs.mkdirSync(path.join(root, "docs"), { recursive: true });
    fs.writeFileSync(path.join(root, "docs/index.html"), html);
    fs.writeFileSync(path.join(root, "docs/photo.png"), png);
    fs.writeFileSync(path.join(root, "docs/tone.wav"), wav);
    fs.writeFileSync(path.join(root, "docs/poster.png"), oversized);
  }
  sessionKey = "agent:main:dashboard:local-html-media-assets";
  await upsertSessionEntryCore(
    { agentId: "main", sessionKey },
    { sessionId: "local-html-media", spawnedCwd: gatewayRoot, updatedAt: Date.now() },
  );
  const local = await files.ok("assets", { path: "docs/index.html", refs });
  expect(local.assets).toEqual(expected);

  sessionKey = "agent:main:dashboard:device-folder-html-media-assets";
  await upsertSessionEntryCore(
    { agentId: "main", sessionKey },
    {
      sessionId,
      deviceFolder: { deviceId: "paired-device", path: workspace },
      lifecycleRevision,
      updatedAt: Date.now(),
    },
  );
  expect((await files.ok("assets", { path: "docs/index.html", refs })).assets).toEqual(expected);
  const preview = await files.ok(
    "preview",
    { path: "docs/index.html", html },
    undefined,
    connection,
  );
  expect(preview.status).toBe("ready");
  const resource = new URL("photo.png", `http://preview.invalid${preview.sandboxPath}`).pathname;
  const fetched = await connection.fetch(resource);
  expect(fetched.response.statusCode).toBe(200);
  expect(Buffer.from(fetched.body as Uint8Array).equals(png)).toBe(true);

  deviceConnected = false;
  await expect(
    files.request("assets", { path: "docs/index.html", refs: ["photo.png"] }),
  ).rejects.toThrow("offline");
  deviceConnected = true;
  expect(
    (await files.ok("assets", { path: "docs/index.html", refs: ["photo.png"] })).assets,
  ).toEqual([expected[0]]);
  expect(fs.readFileSync(path.join(gatewayRoot, "docs/photo.png")).equals(png)).toBe(true);
});

it("stops a device HTML preview asset read when the browser cancels it", async () => {
  using connection = createSessionFileDownloadClient();
  sessionKey = "agent:main:dashboard:device-folder-preview-cancel";
  await upsertSessionEntryCore(
    { agentId: "main", sessionKey },
    {
      sessionId,
      deviceFolder: { deviceId: "paired-device", path: workspace },
      lifecycleRevision,
      updatedAt: Date.now(),
    },
  );
  const png = createNoisyPngBuffer(530, 530);
  expect(png.length).toBeGreaterThan(512 * 1024);
  expect(png.length).toBeLessThan(1024 * 1024);
  const policy =
    "default-src 'none'; img-src 'self'; script-src 'self'; style-src 'self'; connect-src 'none'; font-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'";
  const html = `<!doctype html><html><head><meta http-equiv="Content-Security-Policy" content="${policy}"></head><body><img src="photo.png"></body></html>`;
  writeFile("index.html", html);
  writeFile("photo.png", png);
  const preview = await files.ok("preview", { path: "index.html", html }, undefined, connection);
  expect(preview.status).toBe("ready");
  const pending = createDeferredCore<AbortSignal | undefined>();
  const readWindow = run.getMockImplementation()!;
  let laterWindows = 0;
  run.mockImplementation(async (command) => {
    if (JSON.parse(command.input!).offset > 0) {
      laterWindows++;
      pending.resolve(command.signal);
      await new Promise<void>((resolve) => {
        if (!command.signal) {
          setTimeout(resolve, 2_000);
          return;
        }
        command.signal.addEventListener("abort", () => resolve(), { once: true });
      });
      command.signal?.throwIfAborted();
    }
    return readWindow(command);
  });
  const browser = new AbortController();
  const resource = new URL("photo.png", `http://preview.invalid${preview.sandboxPath}`).pathname;
  const request = openSessionFileDownload(connection.client, resource, {
    signal: browser.signal,
  }).catch((error: unknown) => error);
  const signal = await pending.promise;
  browser.abort();
  await request;
  // The device command for the pending window stops with the browser; no window follows it.
  await vi.waitFor(() => expect(signal?.aborted).toBe(true));
  await setImmediate();
  expect(laterWindows).toBe(1);
  run.mockImplementation(readWindow);
  const fetched = await connection.fetch(resource);
  expect(fetched.response.statusCode).toBe(200);
  expect(Buffer.from(fetched.body as Uint8Array).equals(png)).toBe(true);
});

it("leaves device-folder link availability unknown without contacting the device", async () => {
  sessionKey = "agent:main:dashboard:device-folder-stat";
  await upsertSessionEntryCore(
    { agentId: "main", sessionKey },
    {
      sessionId,
      deviceFolder: { deviceId: "paired-device", path: workspace },
      lifecycleRevision,
      updatedAt: Date.now(),
    },
  );
  writeFile("notes.txt", "device notes\n");
  run.mockClear();
  const stat = await files.ok("stat", { files: [{ path: "notes.txt" }, { path: "gone.txt" }] });
  expect(stat.files).toEqual([
    { path: "notes.txt", status: "unknown" },
    { path: "gone.txt", status: "unknown" },
  ]);
  expect(run).not.toHaveBeenCalled();
  expect((await files.error("get", "gone.txt")).details.type).toBe("session_file_not_found");
  deviceConnected = false;
  expect((await files.ok("stat", { files: [{ path: "notes.txt" }] })).files).toEqual([
    { path: "notes.txt", status: "unknown" },
  ]);
});

it("joins preview assets beside a Windows device document path", async () => {
  sessionKey = "agent:main:dashboard:device-folder-windows-assets";
  placementDir = "C:\\work\\project";
  await upsertSessionEntryCore(
    { agentId: "main", sessionKey },
    {
      sessionId,
      deviceFolder: { deviceId: "paired-device", path: placementDir },
      lifecycleRevision,
      updatedAt: Date.now(),
    },
  );
  fs.mkdirSync(workspaceFile("docs"));
  writeFile("docs/index.html", '<link rel="stylesheet" href="style.css">');
  writeFile("docs/style.css", "body { color: teal; }\n");
  writeFile("style.css", "body { color: red; }\n");
  const { assets } = await files.ok("assets", { path: "docs\\index.html", refs: ["style.css"] });
  expect(assets).toEqual([
    expect.objectContaining({
      ref: "style.css",
      content: Buffer.from("body { color: teal; }\n").toString("base64"),
    }),
  ]);
});

it("keeps a home-relative document's linked assets in the device's home", async () => {
  sessionKey = "agent:main:dashboard:device-folder-home-assets";
  await upsertSessionEntryCore(
    { agentId: "main", sessionKey },
    {
      sessionId,
      deviceFolder: { deviceId: "paired-device", path: workspace },
      lifecycleRevision,
      updatedAt: Date.now(),
    },
  );
  vi.stubEnv("HOME", workspace);
  fs.mkdirSync(workspaceFile("docs"));
  fs.mkdirSync(workspaceFile("~/docs"), { recursive: true });
  writeFile("docs/index.html", '<link rel="stylesheet" href="style.css">');
  writeFile("docs/style.css", "body { color: teal; }\n");
  writeFile("~/docs/index.html", '<link rel="stylesheet" href="style.css">');
  writeFile("~/docs/style.css", "body { color: red; }\n");
  const css = async (document: string) =>
    (await files.ok("assets", { path: document, refs: ["style.css"] })).assets.map(
      (asset: { content: string }) => Buffer.from(asset.content, "base64").toString(),
    );
  expect(await css("~/docs/index.html")).toEqual(["body { color: teal; }\n"]);
  expect(await css("./~/docs/index.html")).toEqual(["body { color: red; }\n"]);
});
