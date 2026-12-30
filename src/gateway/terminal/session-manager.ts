import { randomUUID } from "node:crypto";
import { resolveTimeoutMs } from "../../config/timeout-defaults.js";
import {
  readMacWorkingDirectories,
  readProcessWorkingDirectories,
} from "../../infra/gateway-process-argv.js";
import { LruCache } from "../../infra/lru-cache.js";
import {
  ensureTerminalUploadCleanup,
  stageTerminalUpload,
  type TerminalUploadFile,
  type TerminalUploadResult,
} from "../../infra/terminal-file-upload.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { spawnTerminalPty } from "../../process/terminal-pty.js";
import {
  agentTerminalOwnerMatches,
  AgentTerminalSessionDrainTracker,
} from "./agent-session-drain.js";
import type { TerminalBackend } from "./backend.js";
import { composeTerminalIntroBanner } from "./intro-banner.js";
import { TerminalOutputController } from "./output-flow-control.js";
import { TerminalOutputRing } from "./output-ring.js";
import { TerminalConnectionIndex } from "./session-connection-index.js";
import {
  DEFAULT_MAX_DETACHED_SESSIONS,
  DEFAULT_MAX_SESSIONS,
  DEFAULT_SCROLLBACK_CHARS,
} from "./session-limits.js";
import type {
  AgentTerminalOwner,
  AgentTerminalSessionDrain,
  TerminalAgentActionOutcome,
  TerminalEventSink,
  TerminalExitReason,
  TerminalOpenOutcome,
  TerminalOpenRequest,
  TerminalPendingOpen,
  TerminalSession,
  TerminalSessionManagerOptions,
  TerminalOwner,
} from "./session-manager.types.js";
import {
  terminalAttachSummary,
  terminalSessionRecipientIds,
  terminalSessionSummary,
} from "./session-projection.js";
import {
  TERMINAL_EVENT_DATA,
  TERMINAL_EVENT_EXIT,
  type TerminalAttachSummary,
  type TerminalSessionSummary,
} from "./session-types.js";
export { DEFAULT_TERMINAL_DETACH_SECONDS } from "./session-limits.js";

const log = createSubsystemLogger("gateway/terminal");
const VIEWER_DISCONNECTED = "connection closed during open";

function killTerminalBackend(backend: TerminalBackend): void {
  try {
    backend.kill();
  } catch {}
}

function gatewayLocalTerminalBlockReason(options: TerminalSessionManagerOptions) {
  return options.disableGatewayLocalTerminals
    ? "Gateway-local terminals are disabled by deployment policy; contact the Gateway deployment administrator to enable them."
    : undefined;
}

export class TerminalSessionManager {
  private readonly sessions = new Map<string, TerminalSession>();
  private readonly restarts = new Map<string, Promise<TerminalOpenOutcome>>();
  private readonly closedRestarts: LruCache<true>;
  private readonly pendingOpens = new Map<TerminalPendingOpen, TerminalOwner>();
  private readonly agentSessionDrain = new AgentTerminalSessionDrainTracker();
  private readonly sessionConnections = new TerminalConnectionIndex<string>();
  private readonly pendingConnections = new TerminalConnectionIndex<TerminalPendingOpen>();
  private readonly emit: TerminalEventSink;
  private readonly getBufferedAmount: (connId: string) => number | undefined;
  private readonly spawn: typeof spawnTerminalPty;
  readonly gatewayLocalTerminalBlockReason: string | undefined;
  private readonly withOpenAdmission: TerminalSessionManagerOptions["withOpenAdmission"];
  private readonly maxSessions: number;
  private detachGraceMs: number;
  private readonly maxDetachedSessions: number;
  private readonly scrollbackChars: number;
  private opening = 0;
  private spawning = 0;

  constructor(options: TerminalSessionManagerOptions) {
    this.emit = options.emit;
    this.getBufferedAmount = options.getBufferedAmount ?? (() => undefined);
    this.spawn = options.spawn ?? spawnTerminalPty;
    this.gatewayLocalTerminalBlockReason = gatewayLocalTerminalBlockReason(options);
    this.withOpenAdmission = options.withOpenAdmission;
    this.maxSessions = options.maxSessions ?? DEFAULT_MAX_SESSIONS;
    this.closedRestarts = new LruCache(this.maxSessions);
    this.detachGraceMs = options.detachGraceMs ?? 0;
    this.maxDetachedSessions = options.maxDetachedSessions ?? DEFAULT_MAX_DETACHED_SESSIONS;
    this.scrollbackChars = options.scrollbackChars ?? DEFAULT_SCROLLBACK_CHARS;
  }

  get size(): number {
    return this.sessions.size;
  }

  async open(request: TerminalOpenRequest): Promise<TerminalOpenOutcome> {
    return this.withOpenAdmission
      ? await this.withOpenAdmission(request, (admitted) => this.openOnce(admitted))
      : await this.openOnce(request);
  }

  private async openOnce(request: TerminalOpenRequest): Promise<TerminalOpenOutcome> {
    const previous = request.previousSessionId;
    if (!previous) {
      return this.openAdmitted(request);
    }
    const existing = this.restarts.get(previous);
    if (existing) {
      const result = await existing;
      if (!result.ok) {
        if (
          request.owner.kind === "agent" &&
          result.code === "closed" &&
          result.message === VIEWER_DISCONNECTED &&
          !request.signal?.aborted
        ) {
          return this.openOnce(request);
        }
        return result;
      }
      const session = this.sessions.get(result.sessionId);
      if (
        !session ||
        session.agentId !== request.agentId ||
        (request.owner.kind === "agent"
          ? !agentTerminalOwnerMatches(session.owner, request.owner)
          : session.owner?.kind === "agent")
      ) {
        return { ok: false, code: "closed", message: "terminal session is no longer available" };
      }
      if (request.viewerConnId && session.unadoptedViewerConnId !== request.viewerConnId) {
        delete session.unadoptedViewerConnId;
      }
      return { ...result, reused: true };
    }
    if (this.sessions.has(previous) || this.closedRestarts.get(previous)) {
      return { ok: false, code: "closed", message: "terminal session cannot be reopened" };
    }
    const opening = this.openAdmitted(request);
    this.restarts.set(previous, opening);
    const result = await opening;
    if (!result.ok) {
      this.restarts.delete(previous);
    }
    return result;
  }

  private async openAdmitted(request: TerminalOpenRequest): Promise<TerminalOpenOutcome> {
    if (
      this.gatewayLocalTerminalBlockReason &&
      (request.executionHost !== "node" || !request.createBackend)
    ) {
      return {
        ok: false,
        code: "disabled",
        message: this.gatewayLocalTerminalBlockReason,
      };
    }
    if (request.signal?.aborted) {
      return { ok: false, code: "closed", message: this.openAbortMessage(request.signal) };
    }
    if (this.agentSessionDrain.isActive(request.owner, request.agentId)) {
      return { ok: false, code: "closed", message: "terminal session is closing" };
    }
    if (this.spawning >= this.maxSessions * 2) {
      return {
        ok: false,
        code: "limit",
        message: `terminal spawn limit reached (${this.maxSessions * 2})`,
      };
    }
    const sessionLimitReached = (): TerminalOpenOutcome => ({
      ok: false,
      code: "limit",
      message: `terminal session limit reached (${this.maxSessions})`,
    });
    if (this.sessions.size + this.opening >= this.maxSessions + this.idleAgentSessions().length) {
      return sessionLimitReached();
    }
    this.opening += 1;
    this.spawning += 1;
    let reservationActive = true;
    const releaseReservation = () => {
      if (!reservationActive) {
        return;
      }
      reservationActive = false;
      this.opening -= 1;
    };
    const pending: TerminalPendingOpen = {
      agentId: request.agentId,
      abort: (message) => {
        pending.abortMessage ??= message;
        releaseReservation();
      },
    };
    const abortPending = () => {
      pending.abort(this.openAbortMessage(request.signal));
    };
    request.signal?.addEventListener("abort", abortPending, { once: true });
    this.trackPendingOpen(request.owner, pending, request.viewerConnId);
    let backend: TerminalBackend;
    const spawn = this.spawn;
    try {
      backend = request.createBackend
        ? await request.createBackend()
        : await spawn({
            executionIntent: "gateway-internal",
            file: request.shell,
            args: request.args,
            cwd: request.cwd,
            env: request.env,
            cols: request.cols,
            rows: request.rows,
          });
    } catch (err) {
      this.spawning -= 1;
      releaseReservation();
      this.untrackPendingOpen(request.owner, pending, request.viewerConnId);
      request.signal?.removeEventListener("abort", abortPending);
      const message = err instanceof Error ? err.message : String(err);
      return { ok: false, code: "spawn_failed", message };
    }
    this.spawning -= 1;
    releaseReservation();
    request.signal?.removeEventListener("abort", abortPending);
    if (pending.abortMessage) {
      backend.onExit(() => this.untrackPendingOpen(request.owner, pending, request.viewerConnId));
      killTerminalBackend(backend);
      return { ok: false, code: "closed", message: pending.abortMessage };
    }
    this.untrackPendingOpen(request.owner, pending, request.viewerConnId);
    if (this.sessions.size >= this.maxSessions) {
      const victim = this.idleAgentSessions()[0];
      if (!victim) {
        killTerminalBackend(backend);
        return sessionLimitReached();
      }
      log.info(
        `evicted idle agent terminal session under pool pressure: id=${victim.id} agent=${victim.agentId} idleMs=${Date.now() - victim.lastActivityAtMs}`,
      );
      this.finalize(victim, "closed", {});
    }

    const sessionId = randomUUID();
    const buffer = new TerminalOutputRing(this.scrollbackChars);
    const output = new TerminalOutputController({
      backend,
      getConnIds: () => terminalSessionRecipientIds(session),
      getBufferedAmount: this.getBufferedAmount,
      record: (chunk) => buffer.push(chunk),
      emit: (connIds, data, seq) => {
        for (const connId of connIds) {
          this.emit(connId, TERMINAL_EVENT_DATA, {
            sessionId,
            seq,
            data,
          });
        }
      },
    });
    const session: TerminalSession = {
      id: sessionId,
      owner: request.owner,
      viewers: request.viewerConnId ? new Set([request.viewerConnId]) : new Set(),
      ...(request.owner.kind === "agent" && request.viewerConnId
        ? { unadoptedViewerConnId: request.viewerConnId }
        : {}),
      agentId: request.agentId,
      cwd: request.cwd,
      shell: request.shell,
      ...(request.title ? { title: request.title } : {}),
      backend,
      restartable: request.restartable === true,
      previousSessionId: request.previousSessionId,
      stageUpload: request.stageUpload ?? stageTerminalUpload,
      closed: false,
      createdAtMs: Date.now(),
      buffer,
      output,
      reaper: null,
      detachedAtMs: null,
      lastActivityAtMs: Date.now(),
    };
    this.sessions.set(session.id, session);
    if (request.owner.kind === "conn") {
      this.sessionConnections.add(request.owner.connId, session.id);
    }
    if (request.viewerConnId) {
      this.sessionConnections.add(request.viewerConnId, session.id);
    }
    if (request.owner.kind === "conn" || request.viewerConnId) {
      session.output.push(
        request.previousSessionId
          ? "\r\nGateway restarted. Any running command was interrupted. This is a new shell.\r\n\r\n"
          : composeTerminalIntroBanner(),
      );
    }

    backend.onData((chunk) => {
      if (!session.closed) {
        session.lastActivityAtMs = Date.now();
        session.output.push(chunk);
      }
    });
    backend.onExit((event) => {
      this.agentSessionDrain.observeExit(session);
      const signal = event.signal && event.signal !== 0 ? event.signal : null;
      this.finalize(
        session,
        event.error ? "error" : "process_exit",
        {
          exitCode: event.exitCode ?? null,
          signal,
          ...(event.error ? { error: event.error } : {}),
        },
        { backendExited: true },
      );
      this.agentSessionDrain.settleIfIdle(session.owner, session.agentId);
    });

    return {
      ok: true,
      sessionId: session.id,
      agentId: session.agentId,
      cwd: session.cwd,
      shell: session.shell,
    };
  }

  write(connId: string, sessionId: string, data: string): boolean {
    return this.updateSession(connId, sessionId, ["write", data]).ok;
  }

  writeAgent(
    owner: AgentTerminalOwner,
    sessionId: string,
    data: string,
  ): TerminalAgentActionOutcome {
    return this.updateSession(owner, sessionId, ["write", data]);
  }

  resize(connId: string, sessionId: string, cols: number, rows: number): boolean {
    return this.updateSession(connId, sessionId, ["resize", cols, rows]).ok;
  }

  resizeAgent(
    owner: AgentTerminalOwner,
    sessionId: string,
    cols: number,
    rows: number,
  ): TerminalAgentActionOutcome {
    return this.updateSession(owner, sessionId, ["resize", cols, rows]);
  }

  private updateSession(
    owner: string | AgentTerminalOwner,
    sessionId: string,
    action: ["write", string] | ["resize", number, number],
  ): TerminalAgentActionOutcome {
    const session = this.ownedSession(owner, sessionId);
    if (!session) {
      return { ok: false, code: "session_unavailable" };
    }
    try {
      if (action[0] === "write") {
        session.lastActivityAtMs = Date.now();
        session.output.noteInput();
        session.backend.write(action[1]);
      } else {
        session.backend.resize(action[1], action[2]);
      }
      return { ok: true };
    } catch {
      this.finalize(session, "error", { error: `${action[0]} failed` });
      return { ok: false, code: "backend_failed" };
    }
  }

  async upload(
    connId: string,
    sessionId: string,
    file: TerminalUploadFile,
  ): Promise<TerminalUploadResult | undefined> {
    const session = this.ownedSession(connId, sessionId);
    if (!session) {
      return undefined;
    }
    const result = await session.stageUpload(file);
    return this.ownedSession(connId, sessionId) === session ? result : undefined;
  }

  close(connId: string, sessionId: string): boolean {
    const session = this.sessions.get(sessionId);
    if (!session) {
      return false;
    }
    if (session.owner?.kind === "agent") {
      if (!session.viewers.has(connId)) {
        return false;
      }
      if (session.unadoptedViewerConnId === connId) {
        this.finalize(session, "closed", {});
        return true;
      }
      return this.removeViewer(session, connId);
    }
    if (session.owner?.kind !== "conn" || session.owner.connId !== connId || session.closed) {
      return false;
    }
    this.finalize(session, "closed", {});
    return true;
  }

  closeAgent(owner: AgentTerminalOwner, sessionId: string): TerminalAgentActionOutcome {
    const session = this.ownedSession(owner, sessionId);
    if (!session) {
      return { ok: false, code: "session_unavailable" };
    }
    this.finalize(session, "closed", {});
    return { ok: true };
  }

  beginAgentSessionDrain(
    owner: AgentTerminalOwner | string,
    assertCurrent?: () => void,
  ): AgentTerminalSessionDrain {
    return this.agentSessionDrain.begin(owner, {
      pendingOpens: this.pendingOpens,
      sessions: this.sessions,
      closeSession: (session) => this.finalize(session, "closed", {}, { assertCurrent }),
      assertCurrent,
    });
  }

  attach(connId: string, sessionId: string): TerminalAttachSummary | undefined {
    const session = this.sessions.get(sessionId);
    if (!session || session.closed) {
      return undefined;
    }
    if (session.owner?.kind === "agent") {
      delete session.unadoptedViewerConnId;
      session.output.prepareViewerAttach();
      session.viewers.add(connId);
      this.sessionConnections.add(connId, session.id);
      return terminalAttachSummary(session);
    }
    if (session.reaper) {
      clearTimeout(session.reaper);
      session.reaper = null;
    }
    session.output.resetOwnership();
    session.detachedAtMs = null;
    const previousConnId = session.owner?.kind === "conn" ? session.owner.connId : null;
    if (previousConnId !== null && previousConnId !== connId) {
      this.sessionConnections.remove(previousConnId, session.id);
      this.emit(previousConnId, TERMINAL_EVENT_EXIT, {
        sessionId: session.id,
        exitCode: null,
        signal: null,
        reason: "detached",
      });
    }
    session.owner = { kind: "conn", connId };
    this.sessionConnections.add(connId, session.id);
    return terminalAttachSummary(session);
  }

  list(): TerminalSessionSummary[] {
    return [...this.sessions.values()]
      .filter((session) => !session.closed)
      .map(terminalSessionSummary)
      .toSorted((a, b) => a.createdAtMs - b.createdAtMs);
  }

  snapshot(sessionId: string): string | undefined {
    const session = this.sessions.get(sessionId);
    return session && !session.closed ? session.buffer.snapshot() : undefined;
  }

  snapshotAgent(owner: AgentTerminalOwner, sessionId: string): string | undefined {
    return this.ownedSession(owner, sessionId)?.buffer.snapshot();
  }

  listAgent(owner: AgentTerminalOwner): TerminalSessionSummary[] {
    return [...this.sessions.values()]
      .filter((session) => !session.closed && agentTerminalOwnerMatches(session.owner, owner))
      .map(terminalSessionSummary)
      .toSorted((a, b) => a.createdAtMs - b.createdAtMs);
  }

  private trackPendingOpen(
    owner: TerminalOwner,
    pending: TerminalPendingOpen,
    viewerConnId?: string,
  ): void {
    this.pendingOpens.set(pending, owner);
    const connId = owner.kind === "conn" ? owner.connId : viewerConnId;
    if (connId) {
      this.pendingConnections.add(connId, pending);
    }
  }

  private openAbortMessage(signal: AbortSignal | undefined): string {
    return signal?.reason instanceof Error ? signal.reason.message : "terminal open cancelled";
  }

  private untrackPendingOpen(
    owner: TerminalOwner,
    pending: TerminalPendingOpen,
    viewerConnId?: string,
  ): void {
    this.pendingOpens.delete(pending);
    this.agentSessionDrain.settleIfIdle(owner, pending.agentId);
    const connId = owner.kind === "conn" ? owner.connId : viewerConnId;
    if (connId) {
      this.pendingConnections.remove(connId, pending);
    }
  }

  handleDisconnect(connId: string): void {
    for (const pending of this.pendingConnections.get(connId) ?? []) {
      pending.abort(VIEWER_DISCONNECTED);
    }
    const ids = this.sessionConnections.get(connId);
    if (!ids) {
      return;
    }
    for (const id of ids) {
      const session = this.sessions.get(id);
      if (!session) {
        continue;
      }
      if (session.owner?.kind === "agent") {
        if (session.unadoptedViewerConnId === connId) {
          this.finalize(session, "disconnected", {}, { silent: true });
          continue;
        }
        this.removeViewer(session, connId);
        continue;
      }
      if (session.owner?.kind !== "conn" || session.owner.connId !== connId) {
        continue;
      }
      if (this.detachGraceMs > 0) {
        this.detach(session);
      } else {
        this.finalize(session, "disconnected", {}, { silent: true });
      }
    }
    this.sessionConnections.clear(connId);
  }

  closeDisallowedAgents(isAllowed: (agentId: string) => boolean): void {
    for (const pending of this.pendingOpens.keys()) {
      if (!isAllowed(pending.agentId)) {
        pending.abort("terminal closed because the agent policy changed");
      }
    }
    for (const session of Array.from(this.sessions.values())) {
      if (!isAllowed(session.agentId)) {
        this.finalize(session, "closed", {
          error: "terminal closed because the agent policy changed",
        });
      }
    }
  }

  private detach(session: TerminalSession): void {
    session.output.resetOwnership();
    session.owner = null;
    session.detachedAtMs = Date.now();
    this.scheduleDetachedExpiry(session, session.detachedAtMs);
    this.enforceDetachedCap();
  }

  updateDetachGraceMs(graceMs: number): void {
    if (this.detachGraceMs === graceMs) {
      return;
    }
    this.detachGraceMs = graceMs;
    for (const session of this.sessions.values()) {
      if (session.detachedAtMs !== null) {
        this.scheduleDetachedExpiry(session, session.detachedAtMs);
      }
    }
  }

  private scheduleDetachedExpiry(session: TerminalSession, detachedAtMs: number): void {
    if (session.reaper) {
      clearTimeout(session.reaper);
    }
    const remainingMs = detachedAtMs + this.detachGraceMs - Date.now();
    if (remainingMs <= 0) {
      this.finalize(session, "disconnected", {}, { silent: true });
      return;
    }
    session.reaper = setTimeout(() => {
      this.finalize(session, "disconnected", {}, { silent: true });
    }, remainingMs).unref();
  }

  private enforceDetachedCap(): void {
    const detached = [...this.sessions.values()]
      .filter((session) => !session.closed && session.owner === null)
      .toSorted((a, b) => (a.detachedAtMs ?? 0) - (b.detachedAtMs ?? 0));
    for (const session of detached.slice(
      0,
      Math.max(0, detached.length - this.maxDetachedSessions),
    )) {
      this.finalize(session, "disconnected", {}, { silent: true });
    }
  }

  async notifyShutdown(signal: AbortSignal): Promise<void> {
    const sessions = [...this.sessions.values()].filter(
      (session) => session.restartable && terminalSessionRecipientIds(session).length > 0,
    );
    const pids = sessions.flatMap(({ backend }) => backend.pid ?? []);
    const directories =
      process.platform === "darwin"
        ? await readMacWorkingDirectories(
            pids,
            signal,
            resolveTimeoutMs("gateway.terminal-folder", 150),
          )
        : readProcessWorkingDirectories(pids);
    for (const session of sessions) {
      if (session.closed) {
        continue;
      }
      const owner = session.owner;
      const restart = {
        agentId: session.agentId,
        cwd: (session.backend.pid && directories.get(session.backend.pid)) || session.cwd,
        ...(owner?.kind === "agent"
          ? { owner: { sessionKey: owner.agentSessionKey, sessionId: owner.agentSessionId } }
          : {}),
      };
      for (const connId of terminalSessionRecipientIds(session)) {
        this.emit(connId, TERMINAL_EVENT_EXIT, {
          sessionId: session.id,
          reason: "disconnected",
          restart,
        });
      }
    }
  }

  disposeAll(): void {
    for (const pending of this.pendingOpens.keys()) {
      pending.abort("gateway closed during terminal open");
    }
    for (const session of Array.from(this.sessions.values())) {
      this.finalize(session, "disconnected", {}, { silent: true });
    }
  }

  private idleAgentSessions(): TerminalSession[] {
    return Array.from(this.sessions.values())
      .filter(
        (session) =>
          !session.closed && session.owner?.kind === "agent" && session.viewers.size === 0,
      )
      .toSorted((left, right) => left.lastActivityAtMs - right.lastActivityAtMs);
  }

  private removeViewer(session: TerminalSession, connId: string): boolean {
    if (!session.viewers.delete(connId)) {
      return false;
    }
    this.sessionConnections.remove(connId, session.id);
    if (session.viewers.size === 0) {
      session.output.resetOwnership();
    } else {
      session.output.reconcileRecipients();
    }
    return true;
  }

  private ownedSession(
    owner: string | AgentTerminalOwner,
    sessionId: string,
  ): TerminalSession | undefined {
    const session = this.sessions.get(sessionId);
    if (!session || session.closed) {
      return undefined;
    }
    if (typeof owner === "string" && session.owner?.kind === "conn") {
      return session.owner.connId === owner ? session : undefined;
    }
    const authorized =
      typeof owner === "string"
        ? session.owner?.kind === "agent" && session.viewers.has(owner)
        : agentTerminalOwnerMatches(session.owner, owner);
    if (!authorized) {
      return undefined;
    }
    delete session.unadoptedViewerConnId;
    return session;
  }

  private finalize(
    session: TerminalSession,
    reason: TerminalExitReason,
    detail: { exitCode?: number | null; signal?: number | null; error?: string },
    opts?: { silent?: boolean; backendExited?: boolean; assertCurrent?: () => void },
  ): void {
    if (session.closed) {
      return;
    }
    const recipients = terminalSessionRecipientIds(session);
    if (!opts?.silent && recipients.length > 0) {
      session.output.flush();
    }
    opts?.assertCurrent?.();
    session.output.dispose();
    session.closed = true;
    if (session.previousSessionId) {
      this.restarts.delete(session.previousSessionId);
      const cancelledOpen =
        session.unadoptedViewerConnId && (reason === "closed" || reason === "disconnected");
      if (!cancelledOpen) {
        this.closedRestarts.set(session.previousSessionId, true);
      }
    }
    if (session.reaper) {
      clearTimeout(session.reaper);
      session.reaper = null;
    }
    if (!opts?.backendExited) {
      this.agentSessionDrain.trackExit(session);
    }
    killTerminalBackend(session.backend);
    this.sessions.delete(session.id);
    if (session.owner?.kind === "conn") {
      this.sessionConnections.remove(session.owner.connId, session.id);
    }
    for (const viewerConnId of session.viewers) {
      this.sessionConnections.remove(viewerConnId, session.id);
    }
    session.viewers.clear();
    if (!opts?.silent) {
      for (const connId of recipients) {
        this.emit(connId, TERMINAL_EVENT_EXIT, {
          sessionId: session.id,
          exitCode: detail.exitCode ?? null,
          signal: detail.signal ?? null,
          reason,
          ...(detail.error ? { error: detail.error } : {}),
        });
      }
    }
  }
}

export function createGatewayTerminalSessions(
  options: TerminalSessionManagerOptions,
  isEnabled: () => boolean,
) {
  void ensureTerminalUploadCleanup();
  let detachGraceMs = options.detachGraceMs;
  const create = () => new TerminalSessionManager({ ...options, detachGraceMs });
  let manager = isEnabled() ? create() : undefined;
  return {
    gatewayLocalTerminalBlockReason: gatewayLocalTerminalBlockReason(options),
    get current() {
      if (!manager && isEnabled()) {
        manager = create();
      }
      return manager;
    },
    closeDisallowedAgents(isAllowed: (agentId: string) => boolean) {
      manager?.closeDisallowedAgents(isAllowed);
    },
    updateDetachGraceMs(graceMs: number) {
      detachGraceMs = graceMs;
      manager?.updateDetachGraceMs(graceMs);
    },
    notifyShutdown(signal: AbortSignal) {
      return manager?.notifyShutdown(signal);
    },
    disposeAll() {
      manager?.disposeAll();
    },
  };
}
