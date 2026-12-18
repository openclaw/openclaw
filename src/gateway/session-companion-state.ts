import type { SessionCompanionExchange } from "../../packages/gateway-protocol/src/schema/sessions.js";
import { SESSION_COMPANION_MAX_EXCHANGE_BYTES } from "../../packages/gateway-protocol/src/session-companion-contract.js";
import { truncateUtf8Prefix } from "../utils/utf8-truncate.js";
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

const SHORTENED_ANSWER_NOTICE = "Side chat shortened this answer. Ask for a smaller section.";

/** Fits an answer and its question in one exchange budget, cutting at a word boundary. */
export function boundSessionCompanionAnswer(answer: string, question: string): string {
  const budget = SESSION_COMPANION_MAX_EXCHANGE_BYTES - Buffer.byteLength(question);
  if (Buffer.byteLength(answer) <= budget) {
    return answer;
  }
  const prefix = truncateUtf8Prefix(
    answer,
    budget - Buffer.byteLength(SHORTENED_ANSWER_NOTICE) - 2,
  );
  let end = prefix.length;
  if (!/\s/u.test(answer[end] ?? "")) {
    while (end > 0 && !/\s/u.test(prefix[end - 1]!)) {
      end -= 1;
    }
  }
  const complete = prefix.slice(0, end).trimEnd();
  return complete ? `${complete}\n\n${SHORTENED_ANSWER_NOTICE}` : SHORTENED_ANSWER_NOTICE;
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
