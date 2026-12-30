import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import type { IncomingMessage } from "node:http";
import os from "node:os";
import path from "node:path";
import { finished } from "node:stream/promises";
import { setTimeout as delay } from "node:timers/promises";
import { afterEach, beforeEach, expect, it, onTestFinished, vi } from "vitest";
import { mockStoppedWorkspaceContainer } from "../agents/sandbox/mount-plan.test-helpers.js";
import { insertRegistryWorktree } from "../agents/worktrees/registry.js";
import { resolveStateDir } from "../config/paths.js";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "../config/runtime-snapshot.js";
import type { InternalSessionEntry } from "../config/sessions/types.js";
import type { GatewayOperatorRolesConfig } from "../config/types.gateway.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import type { PluginGatewayAccessPolicy } from "../plugins/gateway-access-policy.types.js";
import { createEmptyPluginRegistry } from "../plugins/registry-empty.js";
import {
  captureActivePluginRegistrySnapshot,
  rollbackStagedPluginRegistry,
  stageActivePluginRegistry,
} from "../plugins/runtime.js";
import { createPluginRecord } from "../plugins/status.test-helpers.js";
import { closeOpenClawStateDatabaseByPathAsync } from "../state/openclaw-state-db-cache.js";
import { resolveOpenClawStateSqlitePath } from "../state/openclaw-state-db.paths.js";
import { prepareUserProfileCatalog } from "../state/user-profile-list.js";
import { mergeProfiles, setUserProfileRole } from "../state/user-profile-writes.worker.js";
import { ensureProfileForEmail } from "../state/user-profiles.js";
import { closeStateDatabaseForTest } from "../test-utils/database-cleanup.js";
import { captureEnv, setTestEnvValue } from "../test-utils/env.js";
import { inspectSessionWorkspace } from "../worker/workspace-inspection.js";
import { handleControlUiAssistantMediaRequest } from "./control-ui-assistant-media-http.js";
import { resolveHttpProfile } from "./http-auth-user-profile.js";
import {
  setOpenClawIdTunnelPrincipalLookup,
  type OpenClawIdTunnelPrincipal,
} from "./openclaw-id/tunnel-principal.js";
import { invalidateOperatorRolePolicy } from "./operator-role-policy.js";
import type { GatewayRequestContext } from "./server-methods/types.js";
import { makeMockHttpResponse } from "./test-http-response.js";
import { WORKSPACE_DOWNLOAD_CHUNK_BYTES } from "./workspace-file-limits.js";

type GatewayDeviceContext = Pick<
  GatewayRequestContext,
  "workerSessionPlacementService" | "workerEnvironmentService" | "nodeRegistry"
>;

const state = vi.hoisted(() => ({
  loaded: vi.fn(),
  retained: vi.fn(),
  config: undefined as OpenClawConfig | undefined,
  auth: vi.fn(),
  placements: vi.fn(),
  placementsAsync: vi.fn(),
  message: undefined as unknown,
}));
vi.mock("../config/sessions/session-transcript-anchor-read.js", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../config/sessions/session-transcript-anchor-read.js")>();
  const anchor = { entryId: "device-message", position: 1 };
  return {
    ...actual,
    readSessionTranscriptAnchorsAsync: (async (...args: unknown[]) => {
      if (!state.message) {
        return (actual.readSessionTranscriptAnchorsAsync as (...a: unknown[]) => unknown)(...args);
      }
      const current = { anchors: [anchor] };
      (args[3] as ((value: typeof current) => void) | undefined)?.(current);
      return current;
    }) as typeof actual.readSessionTranscriptAnchorsAsync,
  };
});
vi.mock("./session-transcript-readers.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./session-transcript-readers.js")>();
  return {
    ...actual,
    readSessionMessageByIdAsync: (async (...args: unknown[]) =>
      state.message
        ? { found: true, message: state.message }
        : (actual.readSessionMessageByIdAsync as (...a: unknown[]) => unknown)(
            ...args,
          )) as typeof actual.readSessionMessageByIdAsync,
  };
});
vi.mock("./session-utils-store-worker.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./session-utils-store-worker.js")>()),
  loadGatewaySessionEntryReadOnlyInWorker: async (params: { key: string }) =>
    state.loaded(params.key),
}));
vi.mock("../config/sessions/session-entry-read-facts.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../config/sessions/session-entry-read-facts.js")>()),
  readRetainedSessionEntryFacts: (_database: unknown, selection: unknown) =>
    state.retained(selection),
}));
vi.mock("../config/io.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../config/io.js")>()),
  getRuntimeConfig: () => state.config ?? {},
}));
vi.mock("./http-auth-utils.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./http-auth-utils.js")>()),
  authorizeControlUiReadRequestOrReply: state.auth,
}));
vi.mock("./session-worker-placement-context.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./session-worker-placement-context.js")>()),
  resolveSessionWorkerPlacementContext: () => ({
    workerSessionPlacementService: {
      getMany: state.placements,
      getManyAsync: state.placementsAsync,
    },
  }),
}));
const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
  "base64",
);
let temp: string;
let project: string;
let cfg: OpenClawConfig;
let entry: InternalSessionEntry;
let restoreEnv = () => {};
const sessionKey = "agent:main:dashboard:media";
const readScopes: GatewayOperatorRolesConfig["definitions"][string]["scopes"] = ["operator.read"];
const viewerRole = { sessions: { others: "view" }, agents: "*", scopes: readScopes } as const;

async function image(name = "image.png", root = project, contents: string | Buffer = PNG) {
  const source = path.join(root, name);
  await fs.mkdir(path.dirname(source), { recursive: true });
  await fs.writeFile(source, contents);
  return source;
}

function loadedSession(canonicalKey: string, agentId = "main") {
  return { cfg, agentId, canonicalKey, storePath: path.join(temp, "sessions.json"), entry };
}

async function managedWorkspace() {
  entry.sandbox = "required";
  entry.worktree = { id: randomUUID(), branch: "screenshots", repoRoot: temp };
  await insertRegistryWorktree(process.env, {
    ...entry.worktree,
    name: "screenshots",
    path: project,
    repoFingerprint: "test",
    baseRef: "main",
    ownerKind: "session",
    ownerId: sessionKey,
    createdAt: 0,
    lastActiveAt: 0,
  });
}

async function namedReader(
  email: string,
  definitions: GatewayOperatorRolesConfig["definitions"] = { viewer: viewerRole },
) {
  cfg.gateway = { roles: { default: "viewer", definitions } };
  const profile = ensureProfileForEmail(email);
  const catalog = await prepareUserProfileCatalog();
  onTestFinished(catalog.release);
  state.auth.mockResolvedValue({
    authMethod: "trusted-proxy",
    operatorScopes: readScopes,
    ...resolveHttpProfile(profile.id, cfg),
  });
  return profile;
}

async function placementStore() {
  const { createWorkerSessionPlacementStore } =
    await import("./worker-environments/placement-store.js");
  const placements = createWorkerSessionPlacementStore();
  state.placements.mockImplementation((ids: readonly string[]) => placements.getMany(ids));
  state.placementsAsync.mockImplementation((ids: readonly string[]) =>
    placements.getManyAsync(ids),
  );
  return placements;
}

function onOpen(
  source: string,
  run: (file: Awaited<ReturnType<typeof fs.open>>) => void | Promise<void>,
) {
  const open = fs.open;
  return vi.spyOn(fs, "open").mockImplementation(async (filePath, flags, mode) => {
    const file = await open(filePath, flags, mode);
    if (filePath === source) {
      await run(file);
    }
    return file;
  });
}

beforeEach(async () => {
  const env = captureEnv(["OPENCLAW_STATE_DIR"]);
  restoreEnv = () => env.restore();
  state.placements.mockReset().mockReturnValue(new Map());
  state.placementsAsync
    .mockReset()
    .mockImplementation(async (sessionIds: readonly string[]) => state.placements(sessionIds));
  temp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "assistant-image-policy-")));
  setTestEnvValue("OPENCLAW_STATE_DIR", path.join(temp, "state"));
  project = path.join(temp, "project");
  await fs.mkdir(project);
  cfg = {
    agents: { entries: { main: { workspace: path.join(temp, "agent") } } },
    tools: { fs: { workspaceOnly: true } },
  };
  state.config = cfg;
  entry = {
    sessionId: "session-one",
    updatedAt: 1,
    spawnedCwd: project,
    sessionRoot: project,
    permissionMode: "workspace",
  };
  state.loaded.mockImplementation((requestedKey: string) => loadedSession(requestedKey));
  state.retained.mockImplementation(({ sessionKeys }: { sessionKeys: string[] }) => ({
    entries: sessionKeys.map((key) => ({ sessionKey: key, entry })),
  }));
  state.auth.mockResolvedValue({
    authMethod: "token",
    operatorScopes: ["operator.admin", "operator.read"],
  });
});
afterEach(async () => {
  try {
    await closeStateDatabaseForTest();
    await fs.rm(temp, { recursive: true, force: true });
  } finally {
    setOpenClawIdTunnelPrincipalLookup(undefined);
    clearRuntimeConfigSnapshot();
    vi.restoreAllMocks();
    restoreEnv();
  }
});

async function request(
  source: string,
  options: {
    ticket?: string;
    allow?: boolean;
    bytes?: boolean;
    sessionKey?: string;
    agentId?: string;
    unscoped?: boolean;
    method?: "GET" | "POST";
    omitAgent?: boolean;
    range?: string;
    messageId?: string;
    context?: ReturnType<typeof deviceContext>;
  } = {},
) {
  const query = new URLSearchParams({
    source,
    ...(!options.unscoped && { sessionKey: options.sessionKey ?? sessionKey }),
    ...(!options.omitAgent && { agentId: options.agentId ?? "main" }),
    ...(!options.bytes && { meta: "1" }),
    ...(options.ticket && { mediaTicket: options.ticket }),
    ...(options.allow && { allow: "1" }),
    ...(options.messageId && { messageId: options.messageId }),
  });
  const response = makeMockHttpResponse();
  const chunks: Buffer[] = [];
  response.res.on("data", (chunk: Buffer) => chunks.push(Buffer.from(chunk)));
  const completed = finished(response.res);
  await handleControlUiAssistantMediaRequest(
    {
      url: `/__openclaw__/assistant-media?${query}`,
      method: options.method ?? (options.allow ? "POST" : "GET"),
      headers: options.range ? { range: options.range } : {},
      headersDistinct: options.range ? { range: [options.range] } : {},
    } as IncomingMessage,
    response.res,
    {
      config: cfg,
      agentId: "main",
      ...(options.context && { getGatewayRequestContext: () => options.context }),
    },
  );
  await completed;
  const bytes = Buffer.concat(chunks);
  const body = bytes.toString("utf8");
  return {
    ...response,
    bytes,
    payload: body.startsWith("{") ? (JSON.parse(body) as Record<string, unknown>) : null,
  };
}

type RequestOptions = NonNullable<Parameters<typeof request>[1]>;
async function expectMetadata(
  source: string,
  expected: Record<string, unknown>,
  options?: RequestOptions,
) {
  const response = await request(source, options);
  expect(response.payload).toMatchObject(expected);
  return response;
}
async function mediaTicket(source: string, options?: RequestOptions) {
  const { payload } = await expectMetadata(
    source,
    { available: true, mediaTicket: expect.any(String) },
    options,
  );
  return String(payload!.mediaTicket);
}
async function expectWithheld(source: string, options?: RequestOptions) {
  const denied = await request(source, options);
  expect(denied.res.statusCode).toBe(404);
  expect(denied.bytes).not.toEqual(PNG);
}
async function expectBytes(source: string, options: RequestOptions, bytes = PNG, mime?: string) {
  const served = await request(source, { ...options, bytes: true });
  expect(served.res.statusCode).toBe(200);
  expect(served.bytes).toEqual(bytes);
  if (mime) {
    expect(served.setHeader).toHaveBeenCalledWith("Content-Type", mime);
  }
  return served;
}

it("binds relative media tickets to the execution directory within the session root", async () => {
  const first = path.join(project, "first");
  const second = path.join(project, "second");
  await Promise.all([first, second].map((directory) => image("image.png", directory)));
  entry.spawnedCwd = first;
  const ticket = await mediaTicket("image.png");
  entry.spawnedCwd = second;
  expect((await request("image.png", { ticket, bytes: true })).res.statusCode).toBe(404);
  expect((await request("image.png")).payload).toMatchObject({ available: true });
  expect((await request("image.png", { unscoped: true })).res.statusCode).toBe(404);
});

it("reports expired relative scratch media in metadata and existing byte tickets", async () => {
  const relative = ".openclaw/tmp/proof/expired.png";
  const source = await image(relative);
  const ticket = await mediaTicket(relative);
  await fs.unlink(source);
  await expectMetadata(relative, {
    available: false,
    code: "artifact-file-expired",
    reason: "file expired (scratch cleaned after 24 h)",
    retryable: false,
  });
  const downloaded = await request(relative, { ticket, bytes: true });
  expect(downloaded.res.statusCode).toBe(410);
  expect(downloaded.bytes.toString()).toBe("file expired (scratch cleaned after 24 h)");
});

it.each(["metadata", "bytes"] as const)(
  "rechecks the execution directory after asynchronous relative %s preparation",
  async (operation) => {
    const source = await image();
    onOpen(source, () => {
      entry.spawnedCwd = path.join(project, "another-directory");
    });
    await expectWithheld("image.png", { bytes: operation === "bytes" });
  },
);

it("uses configured protection when there is no explicit session mode", async () => {
  delete entry.permissionMode;
  cfg.tools = { fs: { workspaceOnly: false } };
  const source = await image("outside.png", temp);
  await expectMetadata(source, { available: true });
  cfg.tools.fs!.workspaceOnly = true;
  await expectMetadata(source, { available: false, canAllow: true });
});

it.each([undefined, "required"] as const)(
  "offers and renews an exact-image administrator grant with sandbox %s without granting siblings",
  async (sandbox) => {
    entry.sandbox = sandbox;
    if (sandbox) {
      entry.permissionMode = "full";
    }
    const source = await image("outside.png", temp);
    const sibling = await image("sibling.png", temp);
    await expectMetadata(source, {
      available: false,
      code: "outside-allowed-folders",
      canAllow: true,
      retryable: false,
    });
    const ticket = await mediaTicket(source, { allow: true });
    await expectMetadata(source, { available: true }, { ticket });
    await expectMetadata(sibling, { available: false }, { ticket });
    await expectBytes(source, { ticket }, PNG, "image/png");
  },
);

it("does not let a reader grant outside access or renew an administrator's allowance", async () => {
  const source = await image("outside.png", temp);
  const ticket = await mediaTicket(source, { allow: true });
  state.auth.mockResolvedValue({ authMethod: "device-token", operatorScopes: ["operator.read"] });
  expect((await request(source)).payload).not.toHaveProperty("canAllow", true);
  expect((await request(source, { allow: true })).res.statusCode).toBe(403);
  await expectMetadata(source, { available: false }, { ticket });
});

it("rejects a replaced file and a replaced session when replaying an exact-image ticket", async () => {
  const source = await image("outside.png", temp);
  const ticket = await mediaTicket(source, { allow: true });
  await fs.rename(source, `${source}.old`);
  await fs.writeFile(source, PNG);
  expect((await request(source, { ticket, bytes: true })).res.statusCode).toBe(404);
  await expectMetadata(source, { available: false, canAllow: true }, { ticket });
  await fs.rm(source);
  await fs.rename(`${source}.old`, source);
  entry.sessionId = "replacement";
  expect((await request(source, { ticket, bytes: true })).res.statusCode).toBe(404);
});

it("does not grant an outside text file or a symlink escape under a protected project", async () => {
  const source = await image("outside.png", temp, "not an image");
  await expectMetadata(source, { available: false }, { allow: true });
  await fs.writeFile(source, PNG);
  const link = path.join(project, "link.png");
  await fs.symlink(source, link);
  await expectMetadata(link, { available: false, canAllow: true });
});

it("does not interpret execNode session paths as Gateway-local image paths", async () => {
  entry.execNode = "remote-workspace";
  const source = await image();
  await expectMetadata(source, { available: false, code: "blocked-local-file" });
});
function deviceContext(deviceRoot: string, online = { value: true }, folder = project) {
  const placement = {
    sessionId: entry.sessionId,
    state: "active",
    generation: 1,
    environmentId: "device-environment",
    activeOwnerEpoch: 1,
    remoteWorkspaceDir: folder,
  } as const;
  const commands: string[] = [];
  const hooks: {
    onCommand?: (command: { signal?: AbortSignal }) => Promise<void>;
    /** Behave like a device reader that drops a leading @ yet echoes the requested name. */
    olderReader?: boolean;
  } = {};
  const inspect = async (input: string | undefined) => {
    const parsed = input ? JSON.parse(input) : undefined;
    if (!hooks.olderReader || !parsed?.path?.startsWith("./@")) {
      return inspectSessionWorkspace(deviceRoot, input, () => {});
    }
    const output = JSON.parse(
      await inspectSessionWorkspace(
        deviceRoot,
        JSON.stringify({ ...parsed, path: parsed.path.slice(3) }),
        () => {},
      ),
    );
    const requested = parsed.path.slice(2);
    if (output.file) {
      output.file.path = requested;
      output.file.name = requested;
    }
    if (output.filename) {
      output.filename = requested;
    }
    return JSON.stringify(output);
  };
  return {
    commands,
    hooks,
    nodeRegistry: { get: () => (online.value ? { nodeId: "paired-device" } : undefined) },
    workerSessionPlacementService: {
      getMany: () => new Map([[entry.sessionId, placement]]),
      getManyAsync: async () => new Map([[entry.sessionId, placement]]),
    },
    workerEnvironmentService: {
      get: () => ({
        state: "attached",
        ownerEpoch: 1,
        attachedSessionIds: [entry.sessionId],
      }),
      startTunnel: async () => ({
        environmentId: placement.environmentId,
        ownerEpoch: 1,
        runWorkspaceCommand: async (command: { input?: string; signal?: AbortSignal }) => {
          commands.push(command.input ?? "");
          await hooks.onCommand?.(command);
          return {
            termination: "exit",
            code: 0,
            outputLimitExceeded: false,
            stdout: await inspect(command.input),
          };
        },
      }),
    },
  } as unknown as GatewayDeviceContext & { commands: string[]; hooks: typeof hooks };
}

it("reads device-folder media through the session's device, never the Gateway copy", async () => {
  entry.permissionMode = "full";
  entry.deviceFolder = { deviceId: "paired-device", path: project };
  const deviceRoot = path.join(temp, "device");
  await image("docs/mobile.png", deviceRoot);
  // The same path on the Gateway host is a different file that must never be served.
  const gatewayCopy = await image("docs/mobile.png", project, "gateway decoy");
  const online = { value: true };
  const context = deviceContext(deviceRoot, online);

  for (const source of ["docs/mobile.png", gatewayCopy]) {
    await expectMetadata(
      source,
      { available: true, mimeType: "image/png", sizeBytes: PNG.length },
      { context },
    );
    const served = await expectBytes(source, { context }, PNG, "image/png");
    expect(served.setHeader).toHaveBeenCalledWith(
      "Content-Disposition",
      expect.stringContaining("mobile.png"),
    );
  }
  const ranged = await request("docs/mobile.png", { bytes: true, context, range: "bytes=1-3" });
  expect(ranged.res.statusCode).toBe(206);
  expect(ranged.bytes).toEqual(PNG.subarray(1, 4));
  expect(context.commands.every((input) => !input.includes(project))).toBe(true);

  await expectMetadata(
    "docs/missing.png",
    { available: false, code: "file-not-found" },
    { context },
  );
  await expectMetadata(
    await image("outside.png", temp),
    { available: false, code: "blocked-local-file" },
    { context },
  );
  online.value = false;
  await expectMetadata(
    "docs/mobile.png",
    { available: false, code: "attachment-unavailable", reason: "Device offline", retryable: true },
    { context },
  );
  await expectWithheld("docs/mobile.png", { bytes: true, context });
});

it.each([
  ["a non-normalized absolute path", (root: string) => `${root}/./docs/mobile.png`, undefined],
  [
    "a Windows drive path with forward slashes",
    () => "C:/work/project/docs/mobile.png",
    "C:\\work\\project",
  ],
  [
    "a Windows path rooted on the device folder's drive",
    () => "\\work\\project\\docs\\mobile.png",
    "D:\\work\\project",
  ],
  [
    "a Windows UNC path",
    () => "\\\\server\\share\\project\\docs\\mobile.png",
    "\\\\server\\share\\project",
  ],
] as const)("redeems device-folder media tickets for %s", async (_name, reference, folder) => {
  entry.permissionMode = "full";
  const devicePath = folder ?? project;
  entry.deviceFolder = { deviceId: "paired-device", path: devicePath };
  const deviceRoot = path.join(temp, "device");
  await image("docs/mobile.png", deviceRoot);
  const context = deviceContext(deviceRoot, undefined, devicePath);
  const source = reference(project);
  const ticket = await mediaTicket(source, { context });
  // The Control UI requests bytes with the original reference and the returned ticket.
  await expectBytes(source, { ticket, context }, PNG, "image/png");
});

it("reads the literal @-prefixed device file, not its unprefixed sibling", async () => {
  entry.permissionMode = "full";
  entry.deviceFolder = { deviceId: "paired-device", path: project };
  const deviceRoot = path.join(temp, "device");
  await image("@report.png", deviceRoot);
  await image("report.png", deviceRoot, "sibling decoy");
  const context = deviceContext(deviceRoot);
  const source = `${project}/@report.png`;
  await expectMetadata(
    source,
    { available: true, mimeType: "image/png", sizeBytes: PNG.length },
    { context },
  );
  const ticket = await mediaTicket(source, { context });
  await expectBytes(source, { ticket, context }, PNG, "image/png");
});

it("refuses @-prefixed media an older device would resolve to its sibling", async () => {
  entry.permissionMode = "full";
  entry.deviceFolder = { deviceId: "paired-device", path: project };
  const deviceRoot = path.join(temp, "device");
  await image("@report.png", deviceRoot);
  await image("report.png", deviceRoot, Buffer.concat([PNG, Buffer.from("sibling")]));
  const context = deviceContext(deviceRoot);
  context.hooks.olderReader = true;
  const source = `${project}/@report.png`;
  const { payload } = await expectMetadata(
    source,
    {
      available: false,
      code: "attachment-unavailable",
      reason: expect.stringContaining("Update OpenClaw on the device"),
    },
    { context },
  );
  // Retrying the same device cannot help, so the response does not offer it.
  expect(payload).toHaveProperty("retryable", false);
  await expectWithheld(source, { bytes: true, context });
});

it("serves absolute media inside a device folder literally named ~, not its home sibling", async () => {
  entry.permissionMode = "full";
  entry.deviceFolder = { deviceId: "paired-device", path: project };
  const deviceRoot = path.join(temp, "device");
  await image("~/report.png", deviceRoot);
  await image("report.png", deviceRoot, Buffer.concat([PNG, Buffer.from("sibling")]));
  vi.stubEnv("HOME", deviceRoot);
  const context = deviceContext(deviceRoot);
  const source = `${project}/~/report.png`;
  const ticket = await mediaTicket(source, { context });
  await expectBytes(source, { ticket, context }, PNG, "image/png");
  expect(context.commands.map((input) => JSON.parse(input).path)).not.toContain("~/report.png");
});

it.skipIf(process.platform === "win32")(
  "reads a POSIX device file whose name starts with a backslash",
  async () => {
    entry.permissionMode = "full";
    entry.deviceFolder = { deviceId: "paired-device", path: project };
    const deviceRoot = path.join(temp, "device");
    await image("\\mobile.png", deviceRoot);
    const context = deviceContext(deviceRoot, undefined, project);
    const ticket = await mediaTicket("\\mobile.png", { context });
    await expectBytes("\\mobile.png", { ticket, context }, PNG, "image/png");
  },
);

it("reads a Windows device file URL exactly like its drive path", async () => {
  entry.permissionMode = "full";
  const folder = "C:\\work\\project";
  entry.deviceFolder = { deviceId: "paired-device", path: folder };
  const deviceRoot = path.join(temp, "device");
  await image("docs/mobile.png", deviceRoot);
  const context = deviceContext(deviceRoot, undefined, folder);
  const devicePaths = () =>
    context.commands.splice(0).map((input) => JSON.parse(input).path as string | undefined);
  await expectBytes("C:/work/project/docs/mobile.png", { context }, PNG, "image/png");
  const drive = devicePaths();
  await expectBytes("file:///C:/work/project/docs/mobile.png", { context }, PNG, "image/png");
  expect(devicePaths()).toEqual(drive);
});

it("keeps message-scoped downloads bound to the two original text references", async () => {
  state.auth.mockResolvedValue({ authMethod: "token", operatorScopes: ["operator.sessions.read"] });
  const originals = ["art/cover", "other/detail.png"];
  const combined = originals.join(" ");
  state.message = { role: "assistant", content: [{ type: "text", text: `MEDIA:${combined}` }] };
  onTestFinished(() => {
    state.message = undefined;
  });
  const options = { messageId: "device-message" };
  await image(combined);
  for (const source of originals) {
    await image(source);
    const ticket = await mediaTicket(source, options);
    await expectBytes(source, { ...options, ticket });
  }
  await expectWithheld(combined, options);
});

it("matches message-scoped device-folder media by the device's path rules", async () => {
  entry.permissionMode = "full";
  const folder = "C:\\work\\project";
  entry.deviceFolder = { deviceId: "paired-device", path: folder };
  const deviceRoot = path.join(temp, "device");
  await image("docs/mobile.png", deviceRoot);
  const context = deviceContext(deviceRoot, undefined, folder);
  // A session reader without standalone media access reads through the message only.
  state.auth.mockResolvedValue({ authMethod: "token", operatorScopes: ["operator.sessions.read"] });
  state.message = {
    role: "assistant",
    content: [{ type: "text", text: "Here it is.\nMEDIA:c:/work/project/docs/mobile.png" }],
  };
  onTestFinished(() => {
    state.message = undefined;
  });
  const ticket = await mediaTicket("docs/mobile.png", { context, messageId: "device-message" });
  await expectBytes(
    "docs/mobile.png",
    { ticket, context, messageId: "device-message" },
    PNG,
    "image/png",
  );
});

it("expands home-relative device-folder media on the device, not the Gateway", async () => {
  entry.permissionMode = "full";
  entry.deviceFolder = { deviceId: "paired-device", path: project };
  const deviceRoot = path.join(temp, "device");
  await image("docs/mobile.png", deviceRoot);
  // The device's home holds its folder; the Gateway's home is unrelated.
  vi.stubEnv("HOME", temp);
  onTestFinished(() => {
    vi.unstubAllEnvs();
  });
  const context = deviceContext(deviceRoot);
  const source = "~/device/docs/mobile.png";
  await expectMetadata(
    source,
    { available: true, mimeType: "image/png", sizeBytes: PNG.length },
    { context },
  );
  const ticket = await mediaTicket(source, { context });
  await expectBytes(source, { ticket, context }, PNG, "image/png");
  expect(context.commands.some((input) => input.includes('"~/device/docs/mobile.png"'))).toBe(true);
  // Parent steps stay for the device's own home expansion and containment check.
  await expectBytes(
    "~/../" + path.basename(temp) + "/device/docs/mobile.png",
    { context },
    PNG,
    "image/png",
  );
  await image("elsewhere.png", temp);
  await expectMetadata("~/elsewhere.png", { available: false }, { context });
  await expectWithheld("~/elsewhere.png", { bytes: true, context });
  // A message reader matches the same home-relative reference.
  state.auth.mockResolvedValue({ authMethod: "token", operatorScopes: ["operator.sessions.read"] });
  state.message = {
    role: "assistant",
    content: [{ type: "text", text: "Here it is.\nMEDIA:~/device/docs/mobile.png" }],
  };
  onTestFinished(() => {
    state.message = undefined;
  });
  const messageTicket = await mediaTicket(source, { context, messageId: "device-message" });
  await expectBytes(
    source,
    { ticket: messageTicket, context, messageId: "device-message" },
    PNG,
    "image/png",
  );
});

it("reads a literal tilde-prefixed name in the device folder, not the Gateway cwd", async () => {
  entry.permissionMode = "full";
  entry.deviceFolder = { deviceId: "paired-device", path: project };
  const deviceRoot = path.join(temp, "device");
  await image("~draft.png", deviceRoot);
  const context = deviceContext(deviceRoot);
  await expectMetadata(
    "~draft.png",
    { available: true, mimeType: "image/png", sizeBytes: PNG.length },
    { context },
  );
  const ticket = await mediaTicket("~draft.png", { context });
  await expectBytes("~draft.png", { ticket, context }, PNG, "image/png");
  // A message reader matches the same folder-relative name in an image block.
  state.auth.mockResolvedValue({ authMethod: "token", operatorScopes: ["operator.sessions.read"] });
  state.message = { role: "assistant", content: [{ type: "image", url: "~draft.png" }] };
  onTestFinished(() => {
    state.message = undefined;
  });
  const messageTicket = await mediaTicket("~draft.png", { context, messageId: "device-message" });
  await expectBytes(
    "~draft.png",
    { ticket: messageTicket, context, messageId: "device-message" },
    PNG,
    "image/png",
  );
});

// Windows treats both fixture spellings as one file.
it.skipIf(process.platform === "win32")(
  "keeps a POSIX backslash literal in home-relative media outside device folders",
  async () => {
    entry.permissionMode = "full";
    vi.stubEnv("HOME", temp);
    onTestFinished(() => {
      vi.unstubAllEnvs();
    });
    await image("pics/a\\b.png", temp);
    await image("pics/a/b.png", temp, Buffer.concat([PNG, Buffer.from("other")]));
    await expectBytes("~/pics/a\\b.png", {}, PNG, "image/png");
  },
);

it("reads home-relative media from a device folder below an @ directory", async () => {
  entry.permissionMode = "full";
  const folder = path.join(temp, "@team", "project");
  entry.deviceFolder = { deviceId: "paired-device", path: folder };
  await image("docs/mobile.png", folder);
  await image("@report.png", folder);
  await image("report.png", folder, Buffer.concat([PNG, Buffer.from("sibling")]));
  vi.stubEnv("HOME", temp);
  onTestFinished(() => {
    vi.unstubAllEnvs();
  });
  const context = deviceContext(folder, undefined, folder);
  for (const source of ["~/@team/project/docs/mobile.png", "~/@team/project/@report.png"]) {
    await expectMetadata(
      source,
      { available: true, mimeType: "image/png", sizeBytes: PNG.length },
      { context },
    );
    await expectBytes(source, { context }, PNG, "image/png");
  }
});

it("reads each device window once when streaming media", async () => {
  entry.permissionMode = "full";
  entry.deviceFolder = { deviceId: "paired-device", path: project };
  const deviceRoot = path.join(temp, "device");
  // Spans a second window so the stream continues past the probed one.
  const large = Buffer.concat([PNG, Buffer.alloc(WORKSPACE_DOWNLOAD_CHUNK_BYTES, 7)]);
  await image("docs/large.png", deviceRoot, large);
  const context = deviceContext(deviceRoot);
  await expectBytes("docs/large.png", { context }, large, "image/png");
  const windows = context.commands
    .map((input) => JSON.parse(input) as { operation?: string; offset?: number })
    .filter((command) => command.operation === "download" && command.offset !== undefined)
    .map((command) => command.offset);
  expect(windows).toEqual([0, WORKSPACE_DOWNLOAD_CHUNK_BYTES]);
});

it("cancels a pending device read when the client disconnects", async () => {
  entry.permissionMode = "full";
  entry.deviceFolder = { deviceId: "paired-device", path: project };
  const deviceRoot = path.join(temp, "device");
  await image("docs/mobile.png", deviceRoot);
  const context = deviceContext(deviceRoot);
  const ticket = await mediaTicket("docs/mobile.png", { context });
  const pending: AbortSignal[] = [];
  context.hooks.onCommand = async ({ signal }) => {
    if (!signal) {
      throw new Error("device read has no cancellation signal");
    }
    pending.push(signal);
    await new Promise((resolve) => {
      signal.addEventListener("abort", resolve, { once: true });
    });
    throw signal.reason;
  };
  const response = makeMockHttpResponse();
  const handled = handleControlUiAssistantMediaRequest(
    {
      url: `/__openclaw__/assistant-media?${new URLSearchParams({
        source: "docs/mobile.png",
        sessionKey,
        agentId: "main",
        mediaTicket: ticket,
      })}`,
      method: "GET",
      headers: {},
      headersDistinct: {},
    } as IncomingMessage,
    response.res,
    { config: cfg, agentId: "main", getGatewayRequestContext: () => context },
  );
  await vi.waitFor(() => expect(pending).toHaveLength(1));
  response.res.destroy();
  await expect(handled).resolves.toBe(true);
  expect(pending[0]!.aborted).toBe(true);
});

it("releases a backpressured device-folder response when the client disconnects", async () => {
  entry.permissionMode = "full";
  entry.deviceFolder = { deviceId: "paired-device", path: project };
  const deviceRoot = path.join(temp, "device");
  await image("docs/large.bin", deviceRoot, Buffer.alloc(4 * 512 * 1024, 7));
  const context = deviceContext(deviceRoot);
  const ticket = await mediaTicket("docs/large.bin", { context });
  // Nothing reads the response, so the first window fills its buffer.
  const response = makeMockHttpResponse({ highWaterMark: 1024 });
  const handled = handleControlUiAssistantMediaRequest(
    {
      url: `/__openclaw__/assistant-media?${new URLSearchParams({
        source: "docs/large.bin",
        sessionKey,
        agentId: "main",
        mediaTicket: ticket,
      })}`,
      method: "GET",
      headers: {},
      headersDistinct: {},
    } as IncomingMessage,
    response.res,
    { config: cfg, agentId: "main", getGatewayRequestContext: () => context },
  );
  await vi.waitFor(() => expect(response.res.writableNeedDrain).toBe(true));
  const reads = context.commands.length;
  response.res.destroy();
  await expect(handled).resolves.toBe(true);
  await delay(20);
  expect(context.commands.length).toBe(reads);
});

it("keeps device-folder Full Access off Gateway-local bytes without a device", async () => {
  entry.permissionMode = "full";
  entry.deviceFolder = { deviceId: "paired-device", path: project };
  const source = await image();
  for (const options of [{}, { allow: true }]) {
    await expectMetadata(source, { available: false }, options);
  }
  await expectWithheld(source, { bytes: true });
});

it("keeps repository Full Access and Allow from exposing the configured Gateway workspace", async () => {
  entry.permissionMode = "full";
  const source = await image("unrelated.png", path.join(temp, "agent"));
  const ticket = await mediaTicket(source);
  entry.repositoryWorkspaceId = "repository-workspace";
  delete entry.spawnedCwd;
  delete entry.sessionRoot;
  for (const options of [{}, { allow: true }]) {
    const denied = (await request(source, options)).payload;
    expect(denied).toMatchObject({ available: false, code: "blocked-local-file" });
    expect(denied).not.toHaveProperty("canAllow", true);
  }
  expect((await request(source, { bytes: true, ticket })).res.statusCode).toBe(404);
});
it("keeps protected project images separate from the unrelated configured agent workspace", async () => {
  const source = await image("unrelated.png", path.join(temp, "agent"));
  await expectMetadata(source, { available: false, canAllow: true });
});

it("rechecks full-to-workspace changes for existing byte tickets and metadata renewal", async () => {
  const source = await image("outside.png", temp);
  entry.permissionMode = "full";
  const ticket = await mediaTicket(source);
  entry.permissionMode = "workspace";
  expect((await request(source, { ticket, bytes: true })).res.statusCode).toBe(404);
  await expectMetadata(source, { available: false, canAllow: true }, { ticket });
});

it("recognizes real outside SVG images in workspace mode", async () => {
  const source = await image(
    "diagram.svg",
    temp,
    '<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><rect width="10" height="10"/></svg>',
  );
  const result = await expectMetadata(
    source,
    { available: true, mimeType: "image/svg+xml" },
    { allow: true },
  );
  const bytes = await expectBytes(
    source,
    { ticket: String(result.payload!.mediaTicket) },
    await fs.readFile(source),
  );
  expect(bytes.setHeader).toHaveBeenCalledWith(
    "content-security-policy",
    expect.stringContaining("sandbox"),
  );
});

it("denies incognito images to a named profile while preserving administrator access", async () => {
  const source = await image("private.png");
  entry.incognito = true;
  state.auth.mockResolvedValue({
    authMethod: "trusted-proxy",
    operatorScopes: ["operator.read"],
    authenticatedUserProfile: { profileId: "reader" },
  });
  expect((await request(source)).res.statusCode).toBe(404);
  state.auth.mockResolvedValue({ authMethod: "token", operatorScopes: ["operator.admin"] });
  await expectMetadata(source, { available: true });
});

it("preserves standalone media for administrators with an invited role and revokes their tickets", async () => {
  const adminScopes = ["operator.admin"] as const;
  const profile = await namedReader("admin@example.com", {
    viewer: { ...viewerRole, sessions: { others: "invited" }, scopes: [...adminScopes] },
  });
  state.auth.mockResolvedValue({
    authMethod: "trusted-proxy",
    operatorScopes: [...adminScopes],
    ...resolveHttpProfile(profile.id, cfg),
  });
  const source = await image("standalone.png", path.join(resolveStateDir(), "media"));
  const ticket = await mediaTicket(source, { unscoped: true });
  await expectBytes(source, { ticket, unscoped: true });

  cfg.gateway!.roles!.definitions.viewer!.scopes = readScopes;
  state.auth.mockResolvedValue({
    authMethod: "trusted-proxy",
    operatorScopes: readScopes,
    ...resolveHttpProfile(profile.id, cfg),
  });
  await expectWithheld(source, { unscoped: true });
  await expectWithheld(source, { ticket, bytes: true, unscoped: true });
});

it("keeps unscoped readers on the default static roots even when a query selects a full-access agent", async () => {
  cfg.tools = { fs: { workspaceOnly: false } };
  cfg.agents!.entries!.other = { workspace: project };
  const source = await image("private.png");
  state.auth.mockResolvedValue({ authMethod: "device-token", operatorScopes: ["operator.read"] });
  await expectMetadata(source, { available: false }, { unscoped: true, agentId: "other" });
  expect((await request(source, { unscoped: true, allow: true })).res.statusCode).toBe(403);
});

it("selects the scoped session's agent when its optional agent parameter is omitted", async () => {
  cfg.agents!.entries!.other = { workspace: project };
  state.loaded.mockImplementation((requestedKey: string) => ({
    ...loadedSession(requestedKey, "other"),
    storePath: path.join(temp, "other-sessions.json"),
  }));
  const source = await image();
  await expectMetadata(
    source,
    { available: true },
    { sessionKey: "agent:other:dashboard:media", omitAgent: true },
  );
});

it("does not accept GET consent or move an allowed image ticket to another session", async () => {
  const source = await image("outside.png", temp);
  await expectMetadata(source, { available: false }, { allow: true, method: "GET" });
  const ticket = await mediaTicket(source, { allow: true });
  expect(
    (await request(source, { ticket, bytes: true, sessionKey: `${sessionKey}-other` })).res
      .statusCode,
  ).toBe(404);
  expect((await request(source, { ticket, bytes: true, unscoped: true })).res.statusCode).toBe(404);
});

it("keeps Gateway-owned inbound images available in a repository session", async () => {
  entry.repositoryWorkspaceId = "remote-workspace";
  const id = "remote-session-upload.png";
  const source = `media://inbound/${id}`;
  await image(id, path.join(resolveStateDir(), "media", "inbound"));
  await expectBytes(source, { ticket: await mediaTicket(source) });
});
it("keeps merged-profile media tickets bound to the canonical person's current plugin access", async () => {
  const pluginId = "media-reader-access";
  const grant = new AbortController();
  const authorize = vi.fn<PluginGatewayAccessPolicy["authorize"]>(() => ({
    signal: grant.signal,
    assertCurrent: () => grant.signal.throwIfAborted(),
  }));
  const registry = createEmptyPluginRegistry();
  registry.plugins.push(createPluginRecord({ id: pluginId }));
  registry.gatewayAccessPolicies.push({ pluginId, source: "fixture", policy: { authorize } });
  const previous = captureActivePluginRegistrySnapshot();
  stageActivePluginRegistry(registry, null, "default");
  try {
    const canonical = ensureProfileForEmail("media-canonical@example.test");
    const profile = await namedReader("media-alias@example.test", {
      viewer: { ...viewerRole, accessPolicyPlugin: pluginId },
    });
    const source = await image("shared.png");
    const ticket = await mediaTicket(source);
    mergeProfiles(profile.id, canonical.id);
    expect((await request(source, { ticket, bytes: true })).bytes).toEqual(PNG);
    expect(authorize.mock.calls.at(-1)?.[0].profile.profileId).toBe(canonical.id);
    grant.abort();
    expect((await request(source, { ticket, bytes: true })).res.statusCode).toBe(404);
  } finally {
    rollbackStagedPluginRegistry(previous);
  }
});

it.each(["role assignment", "role definition"] as const)(
  "revalidates a named reader's saved media ticket after %s withdrawal",
  async (change) => {
    const profile = await namedReader("media-reader@example.test", {
      viewer: viewerRole,
      denied: { ...viewerRole, sessions: { others: "none" } },
    });
    const source = await image("shared.png");
    const ticket = await mediaTicket(source);
    if (change === "role assignment") {
      setUserProfileRole(profile.id, "denied");
      invalidateOperatorRolePolicy(profile.id);
    } else {
      cfg.gateway!.roles!.definitions.viewer = { ...viewerRole, sessions: { others: "none" } };
    }
    await fs.rename(source, `${source}.old`);
    await fs.writeFile(source, PNG);
    await expectWithheld(source, { ticket, bytes: true });
  },
);

it.each(
  (["session ceiling", "scope ceiling", "access policy", "device listing"] as const).flatMap(
    (change) =>
      (change === "device listing"
        ? (["before request", "during file preparation"] as const)
        : (["before request"] as const)
      ).map((when) => ({ change, when })),
  ),
)("rechecks an ID media ticket's $change $when", async ({ change, when }) => {
  const profile = await namedReader("id-media-reader@example.test", {
    viewer: viewerRole,
    localAdmin: { ...viewerRole, scopes: ["operator.admin"] },
  });
  setUserProfileRole(profile.id, "viewer");
  invalidateOperatorRolePolicy(profile.id);
  const localProfile = ensureProfileForEmail("independent-media-admin@example.test");
  setUserProfileRole(localProfile.id, "localAdmin");
  const localAuth = {
    authMethod: "trusted-proxy",
    operatorScopes: ["operator.admin"],
    ...resolveHttpProfile(localProfile.id, cfg),
  };
  let principal: OpenClawIdTunnelPrincipal | undefined = {
    kind: "member",
    peerKey: `iroh:${"a".repeat(64)}`,
    accountId: "media-member",
    role: "viewer",
    authority: { clawId: "media-claw", rootPub: "media-root", listedSeq: 1 },
  };
  setOpenClawIdTunnelPrincipalLookup(() => principal);
  setRuntimeConfigSnapshot(cfg);
  state.auth.mockResolvedValue({
    ...resolveHttpProfile(profile.id, cfg),
    authMethod: "trusted-proxy",
    operatorScopes: readScopes,
    operatorRolePolicy: viewerRole,
    openclawIdPrincipal: principal,
  });
  const source = await image("id-shared.png");
  const ticket = await mediaTicket(source);
  await expectBytes(source, { ticket });
  state.auth.mockResolvedValue(localAuth);
  const localTicket = await mediaTicket(source);
  let withdrawn = false;
  const withdraw = () => {
    withdrawn = true;
    if (change === "device listing") {
      principal = undefined;
    } else {
      cfg.gateway!.roles!.definitions.viewer =
        change === "session ceiling"
          ? { ...viewerRole, sessions: { others: "none" } }
          : change === "scope ceiling"
            ? { ...viewerRole, scopes: [] }
            : { ...viewerRole, accessPolicyPlugin: "unavailable-member-access" };
      setRuntimeConfigSnapshot(cfg);
    }
  };
  if (when === "before request") {
    withdraw();
  }
  using opened = onOpen(source, () => {
    if (when === "during file preparation") {
      withdraw();
    }
  });
  await expectWithheld(source, { ticket, bytes: true });
  expect(withdrawn).toBe(true);
  opened.mockRestore();
  await expectBytes(source, { ticket: localTicket });
});

it("keeps an owner device's media tickets independent of its linked local role", async () => {
  const localRole: GatewayOperatorRolesConfig["definitions"][string] = {
    ...viewerRole,
    scopes: [],
    sessions: { others: "none" },
  };
  const profile = await namedReader("owner-media-reader@example.test", {
    viewer: localRole,
  });
  localRole.accessPolicyPlugin = "unavailable-local-access";
  const principal: OpenClawIdTunnelPrincipal = {
    kind: "owner",
    peerKey: `iroh:${"b".repeat(64)}`,
    authority: { clawId: "media-claw", rootPub: "media-root", listedSeq: 1 },
  };
  setOpenClawIdTunnelPrincipalLookup(() => principal);
  setRuntimeConfigSnapshot(cfg);
  state.auth.mockResolvedValue({
    authMethod: "trusted-proxy",
    operatorScopes: ["operator.admin"],
    ...resolveHttpProfile(profile.id),
    openclawIdPrincipal: principal,
  });
  const source = await image("owner.png");
  await expectBytes(source, { ticket: await mediaTicket(source) });
});

it("withholds member media when attribution did not resolve a durable profile", async () => {
  cfg.gateway = { roles: { definitions: { viewer: viewerRole } } };
  const principal: OpenClawIdTunnelPrincipal = {
    kind: "member",
    peerKey: `iroh:${"c".repeat(64)}`,
    accountId: "unattributed-member",
    role: "viewer",
    authority: { clawId: "media-claw", rootPub: "media-root", listedSeq: 1 },
  };
  setOpenClawIdTunnelPrincipalLookup(() => principal);
  setRuntimeConfigSnapshot(cfg);
  state.auth.mockResolvedValue({
    authMethod: "trusted-proxy",
    operatorScopes: readScopes,
    operatorRolePolicy: viewerRole,
    openclawIdPrincipal: principal,
  });
  await expectWithheld(await image("unattributed.png"));
});

it.each(["metadata", "bytes"] as const)(
  "revalidates session reader access after asynchronous %s file preparation",
  async (operation) => {
    await namedReader("yielding-media-reader@example.test");
    const source = await image("shared.png");
    const ticket = await mediaTicket(source);
    onOpen(source, () => {
      entry.visibility = "draft";
    });
    await expectWithheld(source, {
      ticket,
      bytes: operation === "bytes",
    });
  },
);

it.each([
  ["dispatch", "metadata"],
  ["dispatch", "bytes"],
  ["database replacement", "bytes"],
] as const)(
  "withdraws Gateway-local media after %s during %s preparation",
  async (change, operation) => {
    const placements = await placementStore();
    entry.permissionMode = "full";
    const source = await image("gateway-only.png", temp);
    const metadata = await expectMetadata(source, { mediaTicket: expect.any(String) });
    expect(metadata.res.statusCode).toBe(200);
    const ticket = String(metadata.payload!.mediaTicket);
    const databasePath = resolveOpenClawStateSqlitePath();
    const originalInode =
      change === "database replacement" ? (await fs.stat(databasePath)).ino : undefined;
    let changed = false;
    let changeError: unknown;
    let preparedFile: Awaited<ReturnType<typeof fs.open>> | undefined;
    const openSpy = onOpen(source, async (file) => {
      if (preparedFile) {
        return;
      }
      preparedFile = file;
      try {
        if (change === "dispatch") {
          await placements.startDispatch({
            sessionId: entry.sessionId,
            sessionKey,
            agentId: "main",
            executionMode: "worker-turn",
          });
        } else {
          await closeOpenClawStateDatabaseByPathAsync(databasePath);
          await fs.rename(databasePath, `${databasePath}.retired`);
          const { createWorkerSessionPlacementStore } =
            await import("./worker-environments/placement-store.js");
          expect(await createWorkerSessionPlacementStore().getManyAsync([entry.sessionId])).toEqual(
            new Map(),
          );
          expect((await fs.stat(databasePath)).ino).not.toBe(originalInode);
        }
        changed = true;
      } catch (error) {
        changeError = error;
      }
    });
    try {
      const denied = await request(source, { ticket, bytes: operation === "bytes" });
      expect(changeError).toBeUndefined();
      expect(changed).toBe(true);
      if (change === "dispatch") {
        expect(placements.get(entry.sessionId)?.state).toBe("requested");
      }
      expect(preparedFile?.fd).toBe(-1);
      expect(entry.execNode).toBeUndefined();
      expect(denied.res.statusCode).toBe(404);
      expect(denied.bytes).not.toEqual(PNG);
    } finally {
      openSpy.mockRestore();
      await preparedFile?.close();
    }
  },
);

it("preserves legacy Full Access PDF attachments under the configured agent workspace", async () => {
  const name = "report.pdf";
  const content = "%PDF-1.7\nexisting report\n";
  entry.permissionMode = "full";
  const source = await image(name, path.join(temp, "agent"), content);
  await expectBytes(source, {}, Buffer.from(content), "application/pdf");
  const outside = await image(name, temp, content);
  expect((await request(outside, { bytes: true })).res.statusCode).toBe(404);
});

it.each(["tmpfs", "bind", "volume"] as const)(
  "does not read a worktree image hidden by a sandbox %s mount",
  async (kind) => {
    await managedWorkspace();
    cfg.agents!.defaults = {
      sandbox: {
        backend: "docker",
        docker:
          kind === "tmpfs"
            ? { tmpfs: ["/workspace/cache"] }
            : { binds: ["/unverified-engine-source:/workspace/cache:rw"] },
      },
    };
    await image("cache/screenshot.png");
    await mockStoppedWorkspaceContainer(project, "/workspace", [
      {
        Type: kind,
        Source: "/unverified-engine-source",
        Destination: "/workspace/cache",
        RW: true,
      },
    ]);
    for (const source of ["/workspace/cache/screenshot.png", "cache/screenshot.png"]) {
      await expectMetadata(source, { available: false });
      await expectWithheld(source, { bytes: true });
    }
  },
);

it("contains mapped managed sandbox images and revokes tickets when the workspace changes", async () => {
  await managedWorkspace();
  const worktree = entry.worktree!;
  cfg.agents!.defaults = { sandbox: { backend: "podman", docker: { workdir: "/project" } } };
  entry.spawnedCwd = path.join(project, "nested");
  await fs.mkdir(entry.spawnedCwd);
  const local = await image("screenshot.png");
  await mockStoppedWorkspaceContainer(project, "/project");
  const source = "/project/screenshot.png";
  const ticket = await mediaTicket(source);
  await expectBytes(source, { ticket });
  const relativeSource = "../screenshot.png";
  await expectBytes(relativeSource, { ticket: await mediaTicket(relativeSource) });
  await expectWithheld(local, { ticket, bytes: true });
  const outside = await image("outside.png", temp);
  await fs.symlink(outside, path.join(project, "escape.png"));
  for (const denied of ["/project/escape.png", "/project/../outside.png"]) {
    await expectMetadata(denied, { available: false });
    await expectWithheld(denied, { bytes: true });
  }
  {
    using _ = onOpen(local, () => {
      entry.worktree = { ...entry.worktree!, id: "replacement-worktree" };
    });
    await expectWithheld(source, { ticket, bytes: true });
  }
  await expectWithheld(source, { ticket, bytes: true });
  await expectMetadata(source, { available: false });
  entry.worktree = worktree;
  const renewed = await mediaTicket(source);
  await expectBytes(source, { ticket: renewed });
  cfg.agents!.defaults!.sandbox!.docker!.workdir = "/renamed";
  await expectWithheld(source, { ticket: renewed, bytes: true });
});
