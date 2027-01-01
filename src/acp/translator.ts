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
import type { AcpServerOptions, AcpSession } from "@openclaw/acp-core/types";
import { resolveIntegerOption } from "@openclaw/normalization-core/number-coercion";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import type { EventFrame } from "../../packages/gateway-protocol/src/index.js";
import { GatewayClientRequestError, type GatewayClient } from "../gateway/client.js";
import type { SessionsListResult } from "../gateway/session-utils.js";
import { createFixedWindowBudget } from "../infra/fixed-window-rate-limit.js";
import { createDeferredCore } from "../shared/deferred.js";
import { createLazyRuntimeModule } from "../shared/lazy-runtime.js";
import type { AcpEventLedger } from "./event-ledger.js";
import { parseSessionMeta } from "./session-mapper.js";
import type { SessionSnapshot } from "./translator.presentation.js";
import type { AcpPendingApprovalRelay } from "./translator.prompt-state.js";
import { AcpTranslatorPromptStream } from "./translator.prompt-stream.js";
import { readSessionReplayChunks } from "./translator.replay.js";
import { SessionSelectors } from "./translator.selectors.js";
import { AcpTranslatorSessionState } from "./translator.session-state.js";
import { AcpTranslatorSessionUpdates } from "./translator.session-updates.js";
import { ACP_AGENT_INFO } from "./types.js";

const ACP_LIST_SESSIONS_MAX_PAGE_SIZE = 100;
const ACP_LIST_SESSIONS_MAX_CURSOR_OFFSET = 10_000;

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
  private readonly selectors: SessionSelectors;
  private readonly closing = new WeakSet<AcpSession>();
  private readonly handoffs = new WeakMap<AcpSession, Promise<void>>();
  private readonly configuring = new WeakSet<AcpSession>();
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
    const sessionStore = (this.sessionStore =
      opts.sessionStore === undefined
        ? (this.ownedSessionStore = createInMemorySessionStore({
            onSessionRemoved: (sessionId) => void this.releaseSessionMessages(sessionId),
          }))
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
    this.selectors = new SessionSelectors(gateway);
    this.promptStream = new AcpTranslatorPromptStream(
      connection,
      gateway,
      opts,
      sessionStore,
      this.sessionUpdates,
      sessionState,
      this.selectors,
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
    this.prompt = async (params) => {
      const session = this.requireSession(params.sessionId, true);
      return this.promptStream.prompt(params, this.handoffs.get(session));
    };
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

  releaseSessionMessages(sessionId: string): Promise<void> {
    return this.promptStream.releaseSessionMessages(sessionId);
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
    this.assertSupportedSessionSetup(params.mcpServers);
    assertAbsoluteCwd(params.cwd, "session/new");
    this.enforceSessionCreateRateLimit("newSession");

    const sessionId = randomUUID();
    const meta = parseSessionMeta(params["_meta"]);
    const fallbackKey = `acp-bridge:${sessionId}`;
    const hasExplicitRouting = Boolean(
      meta.sessionKey ||
      meta.sessionLabel ||
      this.opts.defaultSessionKey ||
      this.opts.defaultSessionLabel,
    );
    let sessionKey = hasExplicitRouting
      ? await this.resolveSessionKeyFromMeta({ meta, fallbackKey })
      : fallbackKey;
    if (!hasExplicitRouting) {
      const created = await this.gateway.request<{ key?: string }>("sessions.create", {
        key: sessionKey,
        cwd: params.cwd,
      });
      sessionKey = created?.key ?? sessionKey;
    }

    const canCreateExplicit =
      !(meta.requireExisting ?? this.opts.requireExistingSession) &&
      !meta.sessionLabel &&
      Boolean(meta.sessionKey || (this.opts.defaultSessionKey && !this.opts.defaultSessionLabel));
    const session = await this.openSession(
      { sessionId, sessionKey, cwd: params.cwd },
      canCreateExplicit,
    );
    await this.sessionUpdates.startLedgerSession(session, { complete: true, reset: true });
    if (!hasExplicitRouting) {
      this.selectors.allowAgentSelection(session);
    }
    this.log(`newSession: ${session.sessionId} -> ${session.sessionKey}`);
    const sessionSnapshot = await this.sessionState.getSnapshot(session.sessionKey);
    const presentation = await this.publishSessionSnapshot(session, sessionSnapshot, true);
    return { sessionId: session.sessionId, ...presentation };
  };

  readonly loadSession = async (params: LoadSessionRequest): Promise<LoadSessionResponse> => {
    this.assertSupportedSessionSetup(params.mcpServers);
    if (this.sessionStore.hasSession(params.sessionId)) {
      this.selectors.pin(this.requireSession(params.sessionId));
    } else {
      this.enforceSessionCreateRateLimit("loadSession");
    }

    const meta = parseSessionMeta(params["_meta"]);
    const binding = await this.sessionUpdates.readLedgerSessionBinding({
      handle: params.sessionId,
    });
    const boundKey = binding?.sessionKey ?? params.sessionId;
    const sessionKey = await this.resolveSessionKeyFromMeta({ meta, fallbackKey: boundKey });
    const [sessionSnapshot, chunks] = await Promise.all([
      this.sessionState.getSnapshot(sessionKey),
      readSessionReplayChunks(this.gateway, sessionKey).catch(async (err: unknown) => {
        this.log(`session transcript read failed for ${sessionKey}: ${String(err)}`);
        throw (await loadAcpSdkModule()).RequestError.internalError(
          undefined,
          "Could not load this session's Gateway history. Reconnect to the Gateway and reload the session.",
        );
      }),
    ]);
    const session = await this.openSession({
      sessionId: params.sessionId,
      sessionKey,
      ledgerSessionId: binding?.sessionKey === sessionKey ? binding.sessionId : undefined,
      cwd: params.cwd,
    });
    if (sessionKey !== boundKey) {
      await this.sessionUpdates.startLedgerSession(session, { complete: false });
    }
    this.log(`loadSession: ${session.sessionId} -> ${session.sessionKey}`);
    for (const chunk of chunks) {
      await this.sessionUpdates.emit({
        sessionId: session.sessionId,
        update: {
          sessionUpdate: chunk.sessionUpdate,
          content: { type: "text", text: chunk.text },
          messageId: chunk.messageId,
        },
      });
    }
    return await this.publishSessionSnapshot(session, sessionSnapshot, false);
  };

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

  readonly resumeSession = async (params: ResumeSessionRequest): Promise<ResumeSessionResponse> => {
    this.assertSupportedSessionSetup(params.mcpServers ?? []);
    assertAbsoluteCwd(params.cwd, "session/resume");

    const existingSession = this.sessionStore.getSession(params.sessionId);
    if (existingSession) {
      this.selectors.pin(this.requireSession(params.sessionId));
    } else {
      this.enforceSessionCreateRateLimit("resumeSession");
    }

    const meta = parseSessionMeta(params["_meta"]);
    const hasExplicitRouting = Boolean(
      meta.sessionKey ||
      meta.sessionLabel ||
      this.opts.defaultSessionKey ||
      this.opts.defaultSessionLabel,
    );
    let fallbackKey = existingSession?.sessionKey ?? params.sessionId;
    if (!existingSession && !hasExplicitRouting) {
      const binding = await this.sessionUpdates.readLedgerSessionBinding({
        sessionId: params.sessionId,
      });
      if (binding) {
        const resolved = await this.gateway.request<{ ok: true; key: string }>("sessions.resolve", {
          key: binding.sessionKey,
        });
        if (!resolved?.key) {
          throw new Error(`Session key not found: ${binding.sessionKey}`);
        }
        fallbackKey = resolved.key;
      }
    }
    const sessionKey = await this.resolveSessionKeyFromMeta({
      meta,
      fallbackKey,
    });

    const shouldRequireGatewaySession =
      !existingSession || sessionKey !== existingSession.sessionKey;
    const sessionSnapshot = shouldRequireGatewaySession
      ? await this.sessionState.getExistingSnapshot(sessionKey)
      : await this.sessionState.getSnapshot(sessionKey);

    const session = await this.openSession({
      sessionId: params.sessionId,
      sessionKey,
      ledgerSessionId: shouldRequireGatewaySession ? undefined : existingSession.ledgerSessionId,
      cwd: params.cwd,
    });
    await this.sessionUpdates.startLedgerSession(session, { complete: false });
    this.log(`resumeSession: ${session.sessionId} -> ${session.sessionKey}`);
    return await this.publishSessionSnapshot(session, sessionSnapshot, false);
  };

  readonly closeSession = async (params: CloseSessionRequest): Promise<CloseSessionResponse> => {
    const session = this.requireSession(params.sessionId, true);
    this.closing.add(session);
    this.selectors.pin(session);
    try {
      await this.promptStream.cancelSessionWork(session);
      await this.promptStream.releaseSessionMessages(params.sessionId);
      this.sessionStore.deleteSession(params.sessionId);
    } finally {
      this.closing.delete(session);
    }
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
    this.configuring.add(session);
    try {
      await this.gateway.request("sessions.patch", {
        key: session.sessionKey,
        thinkingLevel: params.modeId,
      });
      this.assertOpen(session);
      this.log(`setSessionMode: ${session.sessionId} -> ${params.modeId}`);
      const sessionSnapshot = await this.sessionState.getSnapshot(session.sessionKey, {
        thinkingLevel: params.modeId,
      });
      await this.publishControls(session, sessionSnapshot);
    } catch (err) {
      this.log(`setSessionMode error: ${String(err)}`);
      throw err instanceof Error ? err : new Error(String(err));
    } finally {
      this.configuring.delete(session);
    }
    return {};
  };

  readonly setSessionConfigOption = async (
    params: SetSessionConfigOptionRequest,
  ): Promise<SetSessionConfigOptionResponse> => {
    const session = this.requireSession(params.sessionId);
    this.configuring.add(session);
    const handoff = params.configId === "agent" ? createDeferredCore() : undefined;
    if (handoff) {
      this.handoffs.set(session, handoff.promise);
    }
    try {
      const { configId, value } = params;
      const sessionPatch =
        configId === "agent"
          ? { overrides: {}, patch: undefined }
          : this.sessionState.resolveConfigPatch(configId, value);
      if (configId === "agent" || configId === "model") {
        const switchAgent = await this.selectors.validate(session, configId, value);
        this.assertOpen(session);
        if (switchAgent) {
          this.enforceSessionCreateRateLimit("newSession");
          const key = `agent:${value}:acp-bridge:${randomUUID()}`;
          const created = await this.gateway.request<{ key: string }>("sessions.create", {
            agentId: value,
            key,
            cwd: session.cwd,
          });
          this.assertOpen(session);
          if (created?.key !== key) {
            throw new Error("Gateway did not create the requested agent session");
          }
          await this.openSession(
            {
              sessionId: session.sessionId,
              sessionKey: key,
              cwd: session.cwd,
            },
            false,
            session,
          );
          this.assertOpen(session);
          await this.sessionUpdates.startLedgerSession(session, { complete: true, reset: true });
        }
      }
      handoff?.resolve();
      if (sessionPatch.patch) {
        await this.gateway.request("sessions.patch", {
          key: session.sessionKey,
          ...sessionPatch.patch,
        });
      }
      this.assertOpen(session);
      this.log(
        `setSessionConfigOption: ${session.sessionId} -> ${params.configId}=${params.value}`,
      );
      const sessionSnapshot = await this.sessionState.getSnapshot(
        session.sessionKey,
        sessionPatch.overrides,
      );
      await this.publishControls(session, sessionSnapshot);
      return {
        configOptions: sessionSnapshot.configOptions,
      };
    } catch (err) {
      this.log(`setSessionConfigOption error: ${String(err)}`);
      throw err instanceof Error ? err : new Error(String(err));
    } finally {
      handoff?.resolve();
      this.handoffs.delete(session);
      this.configuring.delete(session);
    }
  };

  private async publishControls(session: AcpSession, snapshot: SessionSnapshot) {
    this.assertOpen(session);
    await this.selectors.refresh(session, snapshot);
    this.assertOpen(session);
    await this.sessionState.sendSnapshotUpdate(session, snapshot, {
      includeControls: true,
      record: true,
    });
  }

  private async publishSessionSnapshot(
    session: AcpSession,
    snapshot: SessionSnapshot,
    record: boolean,
  ): Promise<LoadSessionResponse> {
    await this.selectors.refresh(session, snapshot);
    await this.sessionState.sendSnapshotUpdate(session, snapshot, {
      includeControls: false,
      record,
    });
    await this.sessionUpdates.sendAvailableCommands(session, { record });
    const { configOptions, modes } = snapshot;
    return { configOptions, modes };
  }

  private assertOpen(session: AcpSession) {
    if (this.closing.has(session) || this.sessionStore.getSession(session.sessionId) !== session) {
      throw new Error("Session closed during configuration");
    }
  }

  private requireSession(sessionId: string, allowConfiguring = false) {
    const session = this.sessionStore.getSession(sessionId);
    if (!session) {
      throw new Error(`Session ${sessionId} not found`);
    }
    this.assertOpen(session);
    if (!allowConfiguring && this.configuring.has(session)) {
      throw new Error("Session configuration change in progress");
    }
    return session;
  }

  private async openSession(
    params: Parameters<AcpSessionStore["createSession"]>[0] & { sessionId: string },
    canCreateExplicit = false,
    rebind?: AcpSession,
  ) {
    try {
      await this.promptStream.subscribeSessionMessages(params.sessionId, params.sessionKey);
    } catch (err) {
      if (
        !canCreateExplicit ||
        !(err instanceof GatewayClientRequestError) ||
        err.gatewayCode !== "INVALID_REQUEST" ||
        !/^Session ".+" was not found\.$/u.test(err.message)
      ) {
        throw err;
      }
      await this.gateway.request("sessions.create", { key: params.sessionKey });
      await this.promptStream.subscribeSessionMessages(params.sessionId, params.sessionKey);
    }
    try {
      if (rebind) {
        this.assertOpen(rebind);
      }
      return this.sessionStore.createSession(params);
    } catch (err) {
      await this.promptStream.releaseSessionMessages(params.sessionId);
      throw err;
    }
  }

  private async resolveSessionKeyFromMeta(params: {
    meta: ReturnType<typeof parseSessionMeta>;
    fallbackKey: string;
  }): Promise<string> {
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
