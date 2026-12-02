import { randomUUID } from "node:crypto";
import path from "node:path";
import type {
  AgentContext,
  InitializeRequest,
  InitializeResponse,
  AuthenticateRequest,
  AuthenticateResponse,
  CloseSessionRequest,
  CloseSessionResponse,
  ListSessionsRequest,
  ListSessionsResponse,
  LoadSessionRequest,
  LoadSessionResponse,
  NewSessionRequest,
  NewSessionResponse,
  ResumeSessionRequest,
  ResumeSessionResponse,
  SessionInfo,
  SetSessionConfigOptionRequest,
  SetSessionConfigOptionResponse,
  SetSessionModeRequest,
  SetSessionModeResponse,
} from "@agentclientprotocol/sdk";
import { readMetadataNumber } from "@openclaw/acp-core/meta";
import { createInMemorySessionStore, type AcpSessionStore } from "@openclaw/acp-core/session";
import type { AcpServerOptions } from "@openclaw/acp-core/types";
import { resolveIntegerOption } from "@openclaw/normalization-core/number-coercion";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import type { EventFrame } from "../../packages/gateway-protocol/src/index.js";
import type { GatewayClient } from "../gateway/client.js";
import type { SessionsListResult } from "../gateway/session-utils.js";
import { createFixedWindowBudget } from "../infra/fixed-window-rate-limit.js";
import { createLazyRuntimeModule } from "../shared/lazy-runtime.js";
import type { AcpEventLedger, AcpEventLedgerReplay } from "./event-ledger.js";
import type { AcpReplayBoundary } from "./event-ledger.types.js";
import { parseSessionMeta } from "./session-mapper.js";
import type { SessionSnapshot } from "./translator.presentation.js";
import type { AcpPendingApprovalRelay } from "./translator.prompt-state.js";
import { AcpTranslatorPromptStream } from "./translator.prompt-stream.js";
import { readGatewayReplayHistory, mergeSessionUpdates } from "./translator.replay.js";
import { AcpTranslatorSessionState } from "./translator.session-state.js";
import { AcpTranslatorSessionUpdates } from "./translator.session-updates.js";
import { ACP_AGENT_INFO } from "./types.js";

const ACP_LIST_SESSIONS_MAX_PAGE_SIZE = 100;
const ACP_LIST_SESSIONS_MAX_CURSOR_OFFSET = 10_000;

/** Maximum rows fetched to satisfy ACP session-list pagination plus next-page detection. */
const ACP_LIST_SESSIONS_MAX_FETCH_LIMIT =
  ACP_LIST_SESSIONS_MAX_CURSOR_OFFSET + ACP_LIST_SESSIONS_MAX_PAGE_SIZE + 1;

type ListSessionsCursor = {
  offset: number;
  cwd?: string;
};

function encodeListSessionsCursor(cursor: ListSessionsCursor): string {
  return Buffer.from(JSON.stringify({ v: 1, ...cursor }), "utf8").toString("base64url");
}

function decodeListSessionsCursor(value: string | null | undefined): ListSessionsCursor {
  if (value === null || value === undefined) {
    return { offset: 0 };
  }
  let parsed: unknown;
  try {
    const bytes = Buffer.from(value, "base64url");
    if (bytes.toString("base64url") !== value) {
      throw new Error("non-canonical base64url");
    }
    parsed = JSON.parse(bytes.toString("utf8"));
  } catch {
    throw new Error("Invalid ACP session list cursor.");
  }
  if (!isRecord(parsed)) {
    throw new Error("Invalid ACP session list cursor.");
  }
  if (parsed.v !== 1) {
    throw new Error("Unsupported ACP session list cursor.");
  }
  if (
    typeof parsed.offset !== "number" ||
    !Number.isSafeInteger(parsed.offset) ||
    parsed.offset < 0 ||
    parsed.offset > ACP_LIST_SESSIONS_MAX_CURSOR_OFFSET
  ) {
    throw new Error("Invalid ACP session list cursor offset.");
  }
  const cwd = normalizeOptionalString(parsed.cwd);
  const cursor = {
    offset: parsed.offset,
    ...(cwd ? { cwd } : {}),
  };
  if (encodeListSessionsCursor(cursor) !== value) {
    throw new Error("Invalid ACP session list cursor.");
  }
  return cursor;
}

function assertAbsoluteCwd(cwd: string, method: string): void {
  if (!path.isAbsolute(cwd)) {
    throw new Error(`ACP ${method} requires an absolute cwd.`);
  }
}

const SESSION_CREATE_RATE_LIMIT_DEFAULT_MAX_REQUESTS = 120;
const SESSION_CREATE_RATE_LIMIT_DEFAULT_WINDOW_MS = 10_000;

const loadAcpSdkModule = createLazyRuntimeModule(() => import("@agentclientprotocol/sdk"));

export class AcpGatewayAgent {
  private readonly sessionUpdates: AcpTranslatorSessionUpdates;
  private readonly promptStream: AcpTranslatorPromptStream;
  private readonly sessionStore: AcpSessionStore;
  private readonly sessionState: AcpTranslatorSessionState;
  private readonly sessionCreateRateLimiter: ReturnType<typeof createFixedWindowBudget>;
  readonly prompt: AcpTranslatorPromptStream["prompt"];
  readonly cancel: AcpTranslatorPromptStream["cancel"];
  private readonly ownedSessionStore: ReturnType<typeof createInMemorySessionStore> | undefined;
  private readonly approvalRelays = new Map<string, AcpPendingApprovalRelay>();
  private readonly log: (msg: string) => void;

  constructor(
    connection: Pick<AgentContext, "notify" | "request">,
    private readonly gateway: GatewayClient,
    private readonly opts: AcpServerOptions & {
      eventLedger: AcpEventLedger;
      sessionStore?: AcpSessionStore;
    },
  ) {
    this.log = opts.verbose ? (msg: string) => process.stderr.write(`[acp] ${msg}\n`) : () => {};
    // Injected stores remain caller-owned; only the agent-created registry follows shutdown.
    const sessionStore = (this.sessionStore =
      opts.sessionStore === undefined
        ? (this.ownedSessionStore = createInMemorySessionStore())
        : opts.sessionStore);
    this.sessionUpdates = new AcpTranslatorSessionUpdates({
      connection,
      eventLedger: opts.eventLedger,
      log: this.log,
    });
    const sessionState = (this.sessionState = new AcpTranslatorSessionState(
      gateway,
      this.sessionUpdates,
      this.log,
    ));
    this.promptStream = new AcpTranslatorPromptStream(
      connection,
      gateway,
      opts,
      sessionStore,
      this.sessionUpdates,
      sessionState,
      this.approvalRelays,
      this.log,
    );
    this.sessionCreateRateLimiter = createFixedWindowBudget({
      maxRequests: resolveIntegerOption(
        opts.sessionCreateRateLimit?.maxRequests,
        SESSION_CREATE_RATE_LIMIT_DEFAULT_MAX_REQUESTS,
        { min: 1 },
      ),
      windowMs: resolveIntegerOption(
        opts.sessionCreateRateLimit?.windowMs,
        SESSION_CREATE_RATE_LIMIT_DEFAULT_WINDOW_MS,
        { min: 1_000 },
      ),
    });
    this.prompt = this.promptStream.prompt.bind(this.promptStream);
    this.cancel = this.promptStream.cancel.bind(this.promptStream);
  }

  start(): void {
    this.log("ready");
  }

  async shutdown(): Promise<void> {
    const updatesClosed = this.sessionUpdates.stop();
    try {
      await this.promptStream.shutdown();
    } finally {
      await updatesClosed;
      this.ownedSessionStore?.dispose();
    }
  }

  handleGatewayReconnect(): void {
    this.promptStream.handleGatewayReconnect();
  }

  handleGatewayDisconnect(reason: string): void {
    this.promptStream.handleGatewayDisconnect(reason);
  }

  async handleGatewayEvent(evt: EventFrame): Promise<void> {
    await this.promptStream.handleGatewayEvent(evt);
  }

  async initialize(_params: InitializeRequest): Promise<InitializeResponse> {
    return {
      protocolVersion: (await loadAcpSdkModule()).PROTOCOL_VERSION,
      agentCapabilities: {
        loadSession: true,
        promptCapabilities: {
          image: true,
          audio: false,
          embeddedContext: true,
        },
        mcpCapabilities: {
          http: false,
          sse: false,
        },
        sessionCapabilities: {
          list: {},
          resume: {},
          close: {},
        },
      },
      agentInfo: ACP_AGENT_INFO,
      authMethods: [],
    };
  }

  readonly newSession = async (params: NewSessionRequest): Promise<NewSessionResponse> => {
    const sessionId = randomUUID();
    return { sessionId, ...(await this.openSession("new", sessionId, params)) };
  };

  readonly loadSession = (params: LoadSessionRequest): Promise<LoadSessionResponse> =>
    this.openSession("load", params.sessionId, params);

  readonly resumeSession = (params: ResumeSessionRequest): Promise<ResumeSessionResponse> =>
    this.openSession("resume", params.sessionId, params);

  private async openSession(
    mode: "new" | "load" | "resume",
    sessionId: string,
    params: NewSessionRequest | LoadSessionRequest | ResumeSessionRequest,
  ): Promise<LoadSessionResponse> {
    this.assertSupportedSessionSetup(params.mcpServers ?? []);
    if (mode !== "load") {
      assertAbsoluteCwd(params.cwd, `session/${mode}`);
    }
    const existing = mode === "new" ? undefined : this.sessionStore.getSession(sessionId);
    if (!existing) {
      this.enforceSessionCreateRateLimit(`${mode}Session`);
    }
    const meta = parseSessionMeta(params["_meta"]);
    const explicit =
      meta.sessionLabel ||
      meta.sessionKey ||
      this.opts.defaultSessionLabel ||
      this.opts.defaultSessionKey;
    const ledgerKey =
      mode === "new" ? undefined : await this.sessionUpdates.readLedgerSessionKey(sessionId);
    const fallbackKey =
      mode === "new" ? `acp-bridge:${sessionId}` : (existing?.sessionKey ?? ledgerKey ?? sessionId);
    const requestedKey =
      mode === "new" && !explicit
        ? fallbackKey
        : await this.resolveSessionKeyFromMeta({ meta, fallbackKey });
    let sessionKey = requestedKey;
    let current: AcpReplayBoundary | undefined;
    let history: Awaited<ReturnType<typeof readGatewayReplayHistory>> | undefined;
    if (mode === "new" && !explicit) {
      // The creation receipt binds an empty chat without a separate history read.
      const created = await this.gateway.request<{
        key: string;
        sessionId: string;
        entry?: { lifecycleRevision?: string };
      }>("sessions.create", { key: sessionKey, cwd: params.cwd });
      sessionKey = created.key ?? sessionKey;
      current = {
        gatewayHistoryThrough: null,
        gatewaySessionId: created.sessionId,
        gatewayLifecycleRevision: created.entry?.lifecycleRevision,
      };
    } else {
      history = await readGatewayReplayHistory(this.gateway, requestedKey, mode !== "load").catch(
        (err: unknown) => {
          this.log(`session transcript fallback for ${requestedKey}: ${String(err)}`);
          return undefined;
        },
      );
      current = history?.boundary;
      sessionKey = history?.key ?? requestedKey;
      if (mode === "resume" && !history?.key && !existing && !explicit && ledgerKey) {
        const resolved = await this.gateway.request<{ key?: string }>("sessions.resolve", {
          key: ledgerKey,
        });
        if (!resolved?.key) {
          throw new Error(`Session key not found: ${ledgerKey}`);
        }
        sessionKey = resolved.key;
      }
    }
    const sessionSnapshot =
      mode === "resume" && (!existing || sessionKey !== existing.sessionKey)
        ? await this.sessionState.getExistingSnapshot(sessionKey)
        : await this.sessionState.getSnapshot(sessionKey);
    let replay: AcpEventLedgerReplay = { complete: false, events: [] };
    let rerouted = false;
    if (mode !== "new") {
      const keys = new Set([sessionKey, requestedKey]);
      if (ledgerKey && !keys.has(ledgerKey)) {
        // A stored bridge alias may predate canonical Gateway keys. An explicit
        // route to a different conversation must not adopt that ledger's events.
        const resolved = await this.gateway.request<{ key?: string }>("sessions.resolve", {
          key: ledgerKey,
          allowMissing: true,
        });
        if (resolved?.key === sessionKey) {
          keys.add(ledgerKey);
        } else {
          rerouted = Boolean(explicit);
        }
      }
      const checkpointOnly = mode === "resume";
      if (ledgerKey && keys.has(ledgerKey)) {
        replay = await this.sessionUpdates.readLedgerReplay({
          sessionId,
          sessionKey: ledgerKey,
          checkpointOnly,
        });
      }
      if (!replay.complete && keys.has(sessionId)) {
        for (const key of keys) {
          replay = await this.sessionUpdates.readLedgerReplay({ sessionKey: key, checkpointOnly });
          if (replay.complete) {
            break;
          }
        }
      }
    }
    const previous = replay.checkpoints?.at(-1);
    if (
      (!history && replay.complete) ||
      ((rerouted || previous?.gatewaySessionId) && !current?.gatewaySessionId) ||
      (previous?.gatewayLifecycleRevision &&
        previous.gatewaySessionId === current?.gatewaySessionId &&
        !current?.gatewayLifecycleRevision)
    ) {
      throw new Error("Cannot verify the current Gateway conversation for replay.");
    }
    const replaced =
      (rerouted && !replay.sessionId) ||
      Boolean(
        previous?.gatewaySessionId &&
        (previous.gatewaySessionId !== current?.gatewaySessionId ||
          previous.gatewayLifecycleRevision !== current?.gatewayLifecycleRevision),
      );
    const checkpoint =
      current?.gatewaySessionId &&
      (replaced ||
        !previous?.gatewaySessionId ||
        previous.gatewayHistoryThrough !== current.gatewayHistoryThrough)
        ? current
        : undefined;
    const session = this.sessionStore.createSession({
      sessionId,
      sessionKey,
      ledgerSessionId: replay.sessionId ?? sessionId,
      cwd: params.cwd,
    });
    if (
      checkpoint ||
      !replay.complete ||
      replaced ||
      replay.sessionKey !== sessionKey ||
      replay.cwd !== params.cwd
    ) {
      await this.sessionUpdates.startLedgerSession(session, {
        complete: mode === "new" || Boolean(current?.gatewaySessionId) || replay.complete,
        reset: replaced,
        ifMissing: !replay.complete,
        boundary: checkpoint,
      });
    }
    if (mode === "load") {
      for (const update of mergeSessionUpdates(
        history?.messages ?? [],
        replaced ? undefined : replay,
      )) {
        await this.sessionUpdates.emit({ sessionId, update });
      }
    }
    this.log(`${mode}Session: ${sessionId} -> ${sessionKey}`);
    return this.publishSessionSnapshot(session, sessionSnapshot, mode === "new");
  }

  readonly listSessions = async (params: ListSessionsRequest): Promise<ListSessionsResponse> => {
    const requestedCwd = normalizeOptionalString(params.cwd);
    if (requestedCwd) {
      assertAbsoluteCwd(requestedCwd, "session/list");
    }
    const fallbackCwd = requestedCwd ?? process.cwd();
    const rawCursor = params.cursor;
    const cursor = decodeListSessionsCursor(rawCursor);
    if (rawCursor && cursor.cwd !== requestedCwd) {
      throw new Error("ACP session list cursor does not match the cwd filter.");
    }

    const requestedPageSize = readMetadataNumber(params["_meta"], ["limit", "pageSize"]);
    const pageSize = Math.min(
      ACP_LIST_SESSIONS_MAX_PAGE_SIZE,
      Math.max(1, Math.floor(requestedPageSize ?? ACP_LIST_SESSIONS_MAX_PAGE_SIZE)),
    );
    const start = cursor.offset;
    const end = start + pageSize;
    let fetchLimit = end + 1;
    let rows: SessionInfo[] = [];

    while (true) {
      const result = await this.gateway.request<SessionsListResult>("sessions.list", {
        limit: fetchLimit,
        includeDerivedTitles: true,
      });
      rows = result.sessions
        .filter((session) => {
          if (!requestedCwd) {
            return true;
          }
          return (
            (normalizeOptionalString(session.spawnedCwd) ??
              normalizeOptionalString(session.spawnedWorkspaceDir)) === requestedCwd
          );
        })
        .map((session) => this.sessionState.mapGatewaySession(session, fallbackCwd));
      if (
        rows.length > end ||
        result.hasMore !== true ||
        fetchLimit >= ACP_LIST_SESSIONS_MAX_FETCH_LIMIT
      ) {
        break;
      }
      fetchLimit = Math.min(fetchLimit * 2, ACP_LIST_SESSIONS_MAX_FETCH_LIMIT);
    }

    const page = rows.slice(start, end);
    const hasMore = rows.length > end;
    return {
      sessions: page,
      nextCursor: hasMore
        ? encodeListSessionsCursor({
            offset: end,
            ...(requestedCwd ? { cwd: requestedCwd } : {}),
          })
        : null,
    };
  };

  readonly closeSession = async (params: CloseSessionRequest): Promise<CloseSessionResponse> => {
    const session = this.requireSession(params.sessionId);
    await this.promptStream.cancelSessionWork(session);
    await this.promptStream.releaseSessionMessages(params.sessionId);
    this.sessionStore.deleteSession(params.sessionId);
    this.log(`closeSession: ${params.sessionId}`);
    return {};
  };

  readonly authenticate = async (_params: AuthenticateRequest): Promise<AuthenticateResponse> => {
    return {};
  };

  readonly setSessionMode = async (
    params: SetSessionModeRequest,
  ): Promise<SetSessionModeResponse> => {
    const session = this.requireSession(params.sessionId);
    if (!params.modeId) {
      return {};
    }
    try {
      await this.gateway.request("sessions.patch", {
        key: session.sessionKey,
        thinkingLevel: params.modeId,
      });
      this.log(`setSessionMode: ${session.sessionId} -> ${params.modeId}`);
      const sessionSnapshot = await this.sessionState.getSnapshot(session.sessionKey, {
        thinkingLevel: params.modeId,
      });
      await this.sessionState.sendSnapshotUpdate(session, sessionSnapshot, {
        includeControls: true,
        record: true,
      });
    } catch (err) {
      this.log(`setSessionMode error: ${String(err)}`);
      throw err instanceof Error ? err : new Error(String(err));
    }
    return {};
  };

  readonly setSessionConfigOption = async (
    params: SetSessionConfigOptionRequest,
  ): Promise<SetSessionConfigOptionResponse> => {
    const session = this.requireSession(params.sessionId);
    const sessionPatch = this.sessionState.resolveConfigPatch(params.configId, params.value);

    try {
      if (sessionPatch.patch) {
        await this.gateway.request("sessions.patch", {
          key: session.sessionKey,
          ...sessionPatch.patch,
        });
      }
      this.log(
        `setSessionConfigOption: ${session.sessionId} -> ${params.configId}=${params.value}`,
      );
      const sessionSnapshot = await this.sessionState.getSnapshot(
        session.sessionKey,
        sessionPatch.overrides,
      );
      await this.sessionState.sendSnapshotUpdate(session, sessionSnapshot, {
        includeControls: true,
        record: true,
      });
      return {
        configOptions: sessionSnapshot.configOptions,
      };
    } catch (err) {
      this.log(`setSessionConfigOption error: ${String(err)}`);
      throw err instanceof Error ? err : new Error(String(err));
    }
  };

  private async publishSessionSnapshot(
    session: Parameters<AcpTranslatorSessionState["sendSnapshotUpdate"]>[0],
    snapshot: SessionSnapshot,
    record: boolean,
  ): Promise<LoadSessionResponse> {
    await this.sessionState.sendSnapshotUpdate(session, snapshot, {
      includeControls: false,
      record,
    });
    await this.sessionUpdates.sendAvailableCommands(session, { record });
    const { configOptions, modes } = snapshot;
    return { configOptions, modes };
  }

  private requireSession(sessionId: string) {
    const session = this.sessionStore.getSession(sessionId);
    if (!session) {
      throw new Error(`Session ${sessionId} not found`);
    }
    return session;
  }

  private async resolveSessionKeyFromMeta(params: {
    meta: ReturnType<typeof parseSessionMeta>;
    fallbackKey: string;
  }): Promise<string> {
    // A per-session key outranks the server's default label.
    const requestedLabel =
      params.meta.sessionLabel ??
      (params.meta.sessionKey ? undefined : this.opts.defaultSessionLabel);
    const requestedKey = params.meta.sessionKey ?? this.opts.defaultSessionKey;
    const requireExisting =
      params.meta.requireExisting ?? this.opts.requireExistingSession ?? false;
    let sessionKey = requestedKey || params.fallbackKey;
    if (requestedLabel || (requestedKey && requireExisting)) {
      const resolved = await this.gateway.request<{ ok: true; key: string }>(
        "sessions.resolve",
        requestedLabel ? { label: requestedLabel } : { key: requestedKey },
      );
      if (!resolved?.key) {
        throw new Error(
          requestedLabel
            ? `Unable to resolve session label: ${requestedLabel}`
            : `Session key not found: ${requestedKey}`,
        );
      }
      sessionKey = resolved.key;
    }
    if (params.meta.resetSession ?? this.opts.resetSession ?? false) {
      await this.gateway.request("sessions.reset", { key: sessionKey });
    }
    return sessionKey;
  }

  private assertSupportedSessionSetup(mcpServers: ReadonlyArray<unknown>): void {
    if (mcpServers.length === 0) {
      return;
    }
    throw new Error(
      "ACP bridge mode does not support per-session MCP servers. Configure MCP on the OpenClaw gateway or agent instead.",
    );
  }

  private enforceSessionCreateRateLimit(
    method: "newSession" | "loadSession" | "resumeSession",
  ): void {
    const budget = this.sessionCreateRateLimiter.consume();
    if (budget.allowed) {
      return;
    }
    throw new Error(
      `ACP session creation rate limit exceeded for ${method}; retry after ${Math.ceil(budget.retryAfterMs / 1_000)}s.`,
    );
  }
}
