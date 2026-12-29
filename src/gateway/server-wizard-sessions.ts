import type { WizardSession } from "../wizard/session.js";
import type { GatewayClient } from "./server-methods/client-types.js";
import { isLocalDesktopClient } from "./server-methods/gateway-personal-caller.js";

const loginOwners = new WeakMap<WizardSession, GatewayClient>();

export function bindWizardLoginOwner(session: WizardSession, client: GatewayClient): void {
  loginOwners.set(session, client);
}

export function canAccessWizardSession(
  session: WizardSession,
  client: GatewayClient | null,
): boolean {
  const owner = loginOwners.get(session);
  if (!owner || owner.invalidated || owner.connectionSignal?.aborted) {
    return !owner;
  }
  return (
    owner === client ||
    Boolean(
      owner.desktopWizardBinding &&
      owner.desktopWizardBinding === client?.desktopWizardBinding &&
      !client.invalidated &&
      !client.connectionSignal?.aborted,
    )
  );
}

const readers = new WeakMap<WizardSession, Set<GatewayClient>>();

export function noteWizardReader(session: WizardSession, client: GatewayClient | null): void {
  if (client) {
    readers.set(session, (readers.get(session) ?? new Set()).add(client));
  }
}

export function hasOnlyLocalDesktopReaders(session: WizardSession): boolean {
  return [...(readers.get(session) ?? [])].every(isLocalDesktopClient);
}

export function isWizardSessionUnwatched(session: WizardSession): boolean {
  const current = [...(readers.get(session) ?? [])];
  return current.length > 0 && current.every((client) => client.connectionSignal?.aborted);
}

const UNCOLLECTED_TERMINAL_RETENTION_MS = 5 * 60 * 1000;

const desktopRetirement = new WeakMap<WizardSession, ReturnType<typeof setTimeout>>();

export function retireExpiredDesktopSession(session: WizardSession, purge: () => void) {
  if (session.didDesktopAnswerExpire() && session.isSettled()) {
    const timer = setTimeout(purge, UNCOLLECTED_TERMINAL_RETENTION_MS);
    timer.unref?.();
    desktopRetirement.set(session, timer);
  }
}

type HeldTerminalResult = { session: WizardSession; result: unknown; at: number };

const keepsTerminalResult = new WeakSet<WizardSession>();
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
        purgeWizardSession(id);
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
    clearTimeout(desktopRetirement.get(session));
    wizardSessions.delete(id);
    terminalSince.delete(id);
  };

  return { wizardSessions, findRunningWizard, purgeWizardSession };
}
