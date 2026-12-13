import type { WizardSession } from "../wizard/session.js";
import type { GatewayClient } from "./server-methods/client-types.js";

const loginOwners = new WeakMap<WizardSession, GatewayClient>();

/** Only credential-login sessions are connection-bound; setup keeps its recovery contract. */
export function bindWizardLoginOwner(session: WizardSession, client: GatewayClient): void {
  loginOwners.set(session, client);
}

export function canAccessWizardSession(
  session: WizardSession,
  client: GatewayClient | null,
): boolean {
  const owner = loginOwners.get(session);
  return !owner || (owner === client && !owner.invalidated && !owner.connectionSignal?.aborted);
}

// Connections that started or read each session: any open one may still show it.
const readers = new WeakMap<WizardSession, Set<GatewayClient>>();

export function noteWizardReader(session: WizardSession, client: GatewayClient | null): void {
  if (client) {
    readers.set(session, (readers.get(session) ?? new Set()).add(client));
  }
}

/** A session whose every reader's socket closed may be abandoned; nobody shows it. */
export function isWizardSessionUnwatched(session: WizardSession): boolean {
  const current = [...(readers.get(session) ?? [])];
  return current.length > 0 && current.every((client) => client.connectionSignal?.aborted);
}

const UNCOLLECTED_TERMINAL_RETENTION_MS = 5 * 60 * 1000;

type HeldTerminalResult = { session: WizardSession; result: unknown; at: number };

// A provider sign-in outlives its socket, so its terminal reply can go to a closed one after
// the session is purged. Its reader may ask once more. Only one provider sign-in runs at a time,
// so each session map holds at most one such reply, for the uncollected-result retention.
const keepsTerminalResult = new WeakSet<WizardSession>();
// One entry per session map; a new held reply replaces the previous one.
const heldTerminalResults = new WeakMap<
  Map<string, WizardSession>,
  Map<string, HeldTerminalResult>
>();

export function keepWizardTerminalResult(session: WizardSession): void {
  keepsTerminalResult.add(session);
}

export function holdWizardTerminalResult(
  sessions: Map<string, WizardSession>,
  sessionId: string,
  session: WizardSession,
  result: unknown,
): void {
  if (keepsTerminalResult.has(session)) {
    heldTerminalResults.set(sessions, new Map([[sessionId, { session, result, at: Date.now() }]]));
  }
}

/** The held terminal reply of a purged session, once, under the session's own access check. */
export function takeWizardTerminalResult(
  sessions: Map<string, WizardSession>,
  sessionId: string,
  client: GatewayClient | null,
): unknown {
  const held = heldTerminalResults.get(sessions)?.get(sessionId);
  if (!held || !canAccessWizardSession(held.session, client)) {
    return undefined;
  }
  heldTerminalResults.delete(sessions);
  return Date.now() - held.at < UNCOLLECTED_TERMINAL_RETENTION_MS ? held.result : undefined;
}

export function createWizardSessionTracker() {
  const wizardSessions = new Map<string, WizardSession>();
  const terminalSince = new Map<string, number>();

  const findRunningWizard = (): string | null => {
    for (const [id, session] of wizardSessions) {
      if (!session.isSettled()) {
        terminalSince.delete(id);
        return id;
      }
      const observedAt = terminalSince.get(id);
      if (observedAt === undefined) {
        terminalSince.set(id, Date.now());
      } else if (Date.now() - observedAt >= UNCOLLECTED_TERMINAL_RETENTION_MS) {
        // Keep a terminal result long enough for its original client to collect
        // it; later starts may reap only an abandoned retained result.
        wizardSessions.delete(id);
        terminalSince.delete(id);
      }
    }
    return null;
  };

  const purgeWizardSession = (id: string) => {
    const session = wizardSessions.get(id);
    if (!session) {
      return;
    }
    if (!session.isSettled()) {
      return;
    }
    wizardSessions.delete(id);
    terminalSince.delete(id);
  };

  return { wizardSessions, findRunningWizard, purgeWizardSession };
}
