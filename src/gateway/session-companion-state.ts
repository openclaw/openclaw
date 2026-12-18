import type { SessionCompanionExchange } from "../../packages/gateway-protocol/src/schema/sessions.js";
import { SESSION_COMPANION_MAX_EXCHANGE_BYTES } from "../../packages/gateway-protocol/src/session-companion-contract.js";
import { sessionObserverScopeKey } from "./session-observer-model.js";

export function sessionCompanionThreadKey(
  sessionKey: string,
  agentId: string,
  ownerId: string,
): string {
  return `${sessionCompanionScopePrefix(sessionKey, agentId)}${ownerId}`;
}

export function sessionCompanionScopePrefix(sessionKey: string, agentId: string): string {
  return `${sessionObserverScopeKey(sessionKey, agentId)}\u0000`;
}

/** One person's side thread on one session incarnation. */
export type SessionCompanionThread = {
  sessionId: string;
  exchanges: SessionCompanionExchange[];
  lastUsedAt: number;
};

const SESSION_COMPANION_MAX_EXCHANGES = 24;

function exchangeBytes(exchange: SessionCompanionExchange): number {
  return Buffer.byteLength(exchange.question, "utf8") + Buffer.byteLength(exchange.answer, "utf8");
}

export function trimSessionCompanionExchanges(exchanges: SessionCompanionExchange[]): void {
  let bytes = exchanges.reduce((total, exchange) => total + exchangeBytes(exchange), 0);
  while (
    exchanges.length > SESSION_COMPANION_MAX_EXCHANGES ||
    bytes > SESSION_COMPANION_MAX_EXCHANGE_BYTES
  ) {
    const oldestExchange = exchanges.shift();
    bytes -= oldestExchange ? exchangeBytes(oldestExchange) : 0;
  }
}
