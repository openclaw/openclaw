import type { ServerResponse } from "node:http";
import https from "node:https";
import { expectDefined } from "@openclaw/normalization-core";
import { expect, it } from "vitest";
import type { UsersSelfResult } from "../../packages/gateway-protocol/src/schema/users.js";
import { writeOpenAiResponsesText } from "../../test/helpers/openai-responses-sse.js";
import { createDeferred, withinTest } from "../../test/helpers/promise.js";
import { getSubagentRunByRunId } from "../agents/subagents/registry/subagent-registry.js";
import { readSessionEntryReadOnlyInWorker } from "../config/sessions/session-entry-read-runtime.js";
import { loadOrCreateDeviceIdentity } from "../infra/device-identity.js";
import { writeToolCall } from "./gateway-provider-fixture.test-support.js";
import { withInvitedGuestGateway } from "./guest-session-access.test-support.js";
import { createV2Browser } from "./openclaw-id/v2-browser.test-support.js";
import { findSubagentSpawnReceipt } from "./server.subagent-stop-settlement.product.test-support.js";
import { connectGatewayClient, disconnectGatewayClient } from "./test-helpers.e2e.js";

it("starts a child session from a v2 browser turn until its grant ends", async ({ signal }) => {
  const browser = createV2Browser(https.Server.prototype);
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

it("saves a v2 member's automation source without scopes in a session it creates", async ({
  signal,
}) => {
  const browser = createV2Browser(https.Server.prototype, {
    accountId: "acct_member",
    memberRole: "administrator",
  });
  try {
    await withInvitedGuestGateway(
      signal,
      async ({ gateway, state, providerReplies, origin, tlsFingerprint }) => {
        browser.publishGrants();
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
            path: state.path("v2-member", "client", "credentials.sqlite"),
          }),
        });
        try {
          const prompt = "Create the member's session.";
          const task = "Report the member's finding.";
          const created = createDeferred<string>();
          const childStarted = createDeferred();
          providerReplies.reply = (body, response) => {
            const { tools } = JSON.parse(body) as { tools?: unknown[] };
            if (tools?.length && body.includes(prompt) && !body.includes("function_call_output")) {
              writeToolCall(response, "sessions_create", {
                message: task,
                label: "From automation",
              });
              return;
            }
            if (body.includes(prompt) && body.includes("function_call_output")) {
              created.resolve(body.match(/agent:main:dashboard:[0-9a-f-]{36}/)?.[0] ?? body);
            } else if (body.includes(task)) {
              childStarted.resolve();
            }
            writeOpenAiResponsesText(response, {
              text: "NO_REPLY",
              messageId: "msg-member",
              responseId: "resp-member",
            });
          };
          const { profile } = await client.request<UsersSelfResult>("users.self", {}, { signal });
          const profileId = expectDefined(profile, "member profile").id;
          const job = await client.request<{ id: string }>(
            "cron.add",
            {
              name: "Member session",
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
          const sessionKey = await withinTest(created.promise, signal);
          await withinTest(childStarted.promise, signal);
          const entry = await readSessionEntryReadOnlyInWorker({ agentId: "main", sessionKey });
          expect(entry?.owner?.actor).toMatchObject({ type: "human", id: profileId });
          expect(entry?.operatorSources?.[profileId]).toMatchObject({
            scopes: [],
            openclawIdPrincipal: { kind: "member", accountId: "acct_member" },
          });
        } finally {
          await disconnectGatewayClient(client);
          await browser.close();
        }
      },
      { cronEnabled: true, tools: { profile: "minimal", alsoAllow: ["sessions_create"] } },
    );
  } finally {
    browser.restore();
  }
});

it("saves a v2 member's own source in sessions they create and message", async ({ signal }) => {
  const browser = createV2Browser(https.Server.prototype, {
    accountId: "acct_member",
    memberRole: "administrator",
  });
  try {
    await withInvitedGuestGateway(
      signal,
      async ({ gateway, state, providerReplies, sender, origin, tlsFingerprint }) => {
        browser.publishGrants();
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
            path: state.path("v2-sender", "client", "credentials.sqlite"),
          }),
        });
        const create = async (owner: typeof client, label: string) =>
          (
            await owner.request<{ key: string }>(
              "sessions.create",
              { agentId: "main", label },
              { signal },
            )
          ).key;
        const readSources = async (sessionKey: string) =>
          (await readSessionEntryReadOnlyInWorker({ agentId: "main", sessionKey }))
            ?.operatorSources ?? {};
        try {
          const { profile } = await client.request<UsersSelfResult>("users.self", {}, { signal });
          const profileId = expectDefined(profile, "member profile").id;
          const memberSource = {
            scopes: ["operator.admin"],
            openclawIdPrincipal: { kind: "member", accountId: "acct_member" },
          };
          const parent = await create(client, "Member's session");
          expect((await readSources(parent))[profileId]).toMatchObject(memberSource);

          const target = await create(sender, "Another person's session");
          const before = await readSources(target);
          expect(Object.keys(before)).toHaveLength(1);
          const prompt = "Message the other session.";
          const message = "Review the member's finding.";
          const delivered = createDeferred();
          providerReplies.reply = (body, response) => {
            const { tools } = JSON.parse(body) as { tools?: unknown[] };
            if (tools?.length && body.includes(prompt) && !body.includes("function_call_output")) {
              writeToolCall(response, "sessions_send", {
                sessionKey: target,
                message,
                timeoutSeconds: 0,
              });
              return;
            }
            if (!body.includes(prompt) && body.includes(message)) {
              delivered.resolve();
            }
            writeOpenAiResponsesText(response, {
              text: "NO_REPLY",
              messageId: "msg-sender",
              responseId: "resp-sender",
            });
          };
          await client.request(
            "chat.send",
            { agentId: "main", sessionKey: parent, message: prompt, idempotencyKey: "v2-send" },
            { signal },
          );
          await withinTest(delivered.promise, signal);
          const after = await readSources(target);
          expect(after[profileId]).toMatchObject(memberSource);
          expect(after).toMatchObject(before);
        } finally {
          await disconnectGatewayClient(client);
          await browser.close();
        }
      },
      {
        tools: {
          profile: "minimal",
          alsoAllow: ["sessions_send"],
          sessions: { visibility: "all" },
        },
      },
    );
  } finally {
    browser.restore();
  }
});
