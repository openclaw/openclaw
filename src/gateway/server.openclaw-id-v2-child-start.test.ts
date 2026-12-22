import type { ServerResponse } from "node:http";
import https from "node:https";
import { expect, it } from "vitest";
import { writeOpenAiResponsesText } from "../../test/helpers/openai-responses-sse.js";
import { createDeferred, withinTest } from "../../test/helpers/promise.js";
import { getSubagentRunByRunId } from "../agents/subagents/registry/subagent-registry.js";
import { loadOrCreateDeviceIdentity } from "../infra/device-identity.js";
import { writeToolCall } from "./gateway-provider-fixture.test-support.js";
import { withInvitedGuestGateway } from "./guest-session-access.test-support.js";
import { createV2OwnerBrowser } from "./openclaw-id/v2-browser.test-support.js";
import { findSubagentSpawnReceipt } from "./server.subagent-stop-settlement.product.test-support.js";
import { connectGatewayClient, disconnectGatewayClient } from "./test-helpers.e2e.js";

it("starts a child session from a v2 browser turn until its grant ends", async ({ signal }) => {
  const browser = createV2OwnerBrowser(https.Server.prototype);
  try {
    await withInvitedGuestGateway(
      signal,
      async ({ gateway, state, providerReplies, origin, tlsFingerprint }) => {
        browser.publishGrants();
        const run = async (scenario: "connected" | "disconnected" | "scheduled" | "revoked") => {
          await browser.open();
          const client = await connectGatewayClient({
            signal,
            url: `wss://127.0.0.1:${gateway.port}`,
            tlsFingerprint,
            origin,
            edgeAuthHeaders: browser.headers,
            clientName: "openclaw-control-ui",
            mode: "webchat",
            scopes: ["operator.admin"],
            deviceIdentity: loadOrCreateDeviceIdentity({
              path: state.path("v2-browser", "client", "credentials.sqlite"),
            }),
          });
          const prompt = `Start the ${scenario} child.`;
          const task = `Return the ${scenario} finding.`;
          const turnHeld = createDeferred<ServerResponse>();
          const childStarted = createDeferred();
          const spawnResult = createDeferred<unknown[]>();
          providerReplies.reply = (body, response) => {
            const { input, tools } = JSON.parse(body) as { input: unknown[]; tools?: unknown[] };
            if (tools?.length && body.includes(prompt) && !body.includes("function_call_output")) {
              turnHeld.resolve(response);
              return;
            }
            if (body.includes(prompt) && body.includes("function_call_output")) {
              spawnResult.resolve(input);
            } else if (body.includes(task)) {
              childStarted.resolve();
            }
            writeOpenAiResponsesText(response, {
              text: "NO_REPLY",
              messageId: `msg-${scenario}`,
              responseId: `resp-${scenario}`,
            });
          };
          try {
            if (scenario === "scheduled") {
              const job = await client.request<{ id: string }>(
                "cron.add",
                {
                  name: "Scheduled child",
                  agentId: "main",
                  enabled: true,
                  schedule: { kind: "at", at: new Date(Date.now() + 86_400_000).toISOString() },
                  sessionTarget: "isolated",
                  wakeMode: "now",
                  payload: { kind: "agentTurn", message: prompt },
                  delivery: { mode: "none" },
                },
                { signal },
              );
              await client.request("cron.run", { id: job.id, mode: "force" }, { signal });
            } else {
              const session = await client.request<{ key: string }>(
                "sessions.create",
                { agentId: "main", label: scenario },
                { signal },
              );
              await client.request(
                "chat.send",
                {
                  agentId: "main",
                  sessionKey: session.key,
                  message: prompt,
                  idempotencyKey: `v2-child-${scenario}`,
                },
                { signal },
              );
            }
            const heldTurn = await withinTest(turnHeld.promise, signal);
            if (scenario === "disconnected") {
              await browser.close();
              await disconnectGatewayClient(client);
            } else if (scenario === "revoked") {
              browser.state.grantId = undefined;
            }
            writeToolCall(heldTurn, "sessions_spawn", {
              task,
              context: "isolated",
              runtime: "subagent",
              completionTarget: "parent",
              cleanup: "keep",
            });
            const result = await withinTest(spawnResult.promise, signal);
            if (scenario === "revoked") {
              expect(findSubagentSpawnReceipt(result)).toBeUndefined();
              expect(JSON.stringify(result)).toContain("sign-in it was started with");
              return;
            }
            const receipt = findSubagentSpawnReceipt(result);
            expect(receipt, JSON.stringify(result.at(-1))).toBeDefined();
            await withinTest(childStarted.promise, signal);
            // A later restore of this saved source runs outside scheduled admission.
            expect(getSubagentRunByRunId(receipt!.runId)?.requesterOperatorSource?.kind).toBe(
              scenario === "scheduled" ? "unavailable" : "gateway",
            );
          } finally {
            await disconnectGatewayClient(client);
            await browser.close();
          }
        };
        await run("connected");
        await run("disconnected");
        await run("scheduled");
        await run("revoked");
      },
      { cronEnabled: true, tools: { profile: "minimal", alsoAllow: ["sessions_spawn"] } },
    );
  } finally {
    browser.restore();
  }
});
