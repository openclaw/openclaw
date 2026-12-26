import { randomUUID } from "node:crypto";
import { performance } from "node:perf_hooks";
import { setTimeout as delay } from "node:timers/promises";
import { isRecord } from "../../packages/normalization-core/src/record-coerce.ts";
import type { createGatewayWsClient } from "../lib/gateway-ws-client.ts";
import { stressAnswerMessages } from "./team-shape-restart-report.ts";

type TeamShapeClient = ReturnType<typeof createGatewayWsClient>;

export async function requestTeamShapeRpc(
  client: TeamShapeClient,
  method: string,
  params: unknown,
) {
  const response = await client.request(method, params, 60_000);
  if (!response.ok) {
    throw new Error(`${method}: ${JSON.stringify(response.error)}`);
  }
  return response.payload;
}

export async function measureFirstChat(client: TeamShapeClient, keys: string[], started: number) {
  const sessionKey = keys.find((key) => key.startsWith("agent:main:dashboard:"));
  if (!sessionKey) {
    throw new Error("First chat requires a visible dashboard session in the team-stress fixture");
  }
  const elapsed = () => performance.now() - started;
  const openingMs = elapsed();
  const opened = await requestTeamShapeRpc(client, "chat.history", { sessionKey, limit: 20 });
  if (
    !isRecord(opened) ||
    !Array.isArray(opened.messages) ||
    !isRecord(opened.sessionInfo) ||
    opened.sessionInfo.key !== sessionKey ||
    !opened.sessionId
  ) {
    throw new Error("Could not open the selected session");
  }
  const openedMs = elapsed();
  const id = randomUUID();
  const ack = await requestTeamShapeRpc(client, "chat.send", {
    sessionKey,
    message: `INPUT_${id}`,
    idempotencyKey: id,
  });
  const acknowledgedMs = elapsed();
  if (!isRecord(ack) || typeof ack.runId !== "string") {
    throw new Error("Expected a chat.send run ID");
  }
  let durableMs: number | undefined;
  let historyRetries = 0;
  while (elapsed() - acknowledgedMs < 60_000) {
    const response = await client.request(
      "chat.history",
      {
        sessionKey,
        limit: 20,
        inputRunIds: [ack.runId],
      },
      60_000,
    );
    if (!response.ok) {
      const error = response.error;
      if (
        isRecord(error) &&
        error.code === "UNAVAILABLE" &&
        error.retryable === true &&
        typeof error.retryAfterMs === "number" &&
        error.retryAfterMs > 0 &&
        elapsed() - acknowledgedMs + error.retryAfterMs < 60_000
      ) {
        historyRetries++;
        await delay(error.retryAfterMs);
        continue;
      }
      throw new Error(`chat.history: ${JSON.stringify(error)}`);
    }
    const page = response.payload;
    if (
      !isRecord(page) ||
      page.sessionId !== opened.sessionId ||
      !Array.isArray(page.inputReceipts)
    ) {
      throw new Error("Session changed or input receipts missing during first chat");
    }
    const receipt: unknown = page.inputReceipts.find(
      (item: unknown) => isRecord(item) && item.runId === ack.runId,
    );
    if (
      isRecord(receipt) &&
      !receipt.cancelled &&
      (receipt.state === "pending" || receipt.state === "consumed")
    ) {
      durableMs ??= elapsed();
      if (
        receipt.state === "consumed" &&
        isRecord(page.pendingInputs) &&
        page.pendingInputs.total === 0 &&
        isRecord(page.sessionInfo) &&
        page.sessionInfo.hasActiveRun === false &&
        stressAnswerMessages(page, id).length === 1
      ) {
        return {
          openingMs,
          openedMs,
          acknowledgedMs,
          durableMs,
          settledMs: elapsed(),
          historyRetries,
        };
      }
    }
    await delay(25);
  }
  throw new Error("First chat did not settle with a consumed input and one persisted reply");
}
