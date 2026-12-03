// Build each revision in its own clean checkout with `pnpm build sourcePerformance`.
// Run the same startup harness in each checkout, alternating cold boots:
// node --import ./scripts/tsx.mjs scripts/bench-gateway-startup.ts --case fleetHistory \
//   --entry dist/entry.js --runs 1 --warmup 0 --timeout-ms 600000
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdirSync, rmSync } from "node:fs";
import path from "node:path";
import { buildDeviceAuthPayloadV3 } from "../../packages/gateway-client/src/device-auth.ts";
import { isRecord } from "../../packages/normalization-core/src/record-coerce.ts";
import { generateStoredDeviceIdentity } from "../../src/infra/device-identity-material.ts";
import {
  publicKeyRawBase64UrlFromEd25519Pem,
  signEd25519Payload,
} from "../../src/infra/ed25519-signature.ts";
import { extractFirstTextBlock } from "../../src/shared/chat-message-content.ts";
import {
  BASE_GATEWAY_BENCH_CONFIG,
  writeGatewayBenchConfig,
} from "../lib/gateway-bench-runtime.ts";
import { startupResumeConfig } from "../lib/gateway-startup-resume.ts";

const agentIds = Array.from({ length: 570 }, (_, i) => `fleet-${String(i).padStart(3, "0")}`);
const target = "fleet-283";

export function writeFleetHistoryConfig(root: string) {
  const model = startupResumeConfig();
  return writeGatewayBenchConfig(
    root,
    {
      ...BASE_GATEWAY_BENCH_CONFIG,
      ...model,
      agents: {
        ownership: "explicit",
        defaults: { ...model.agents.defaults, systemAgent: { agentId: "fleet-569" } },
        entries: Object.fromEntries(
          agentIds.map((id) => [id, { workspace: path.join(root, "workspaces", id) }]),
        ),
      },
      gateway: {
        ...BASE_GATEWAY_BENCH_CONFIG.gateway,
        // The probe receives only its scoped device token. The Gateway keeps its bootstrap secret.
        auth: { mode: "token", token: randomBytes(32).toString("hex") },
      },
    },
    {},
  );
}

export async function seedFleetHistory(root: string, env: NodeJS.ProcessEnv) {
  const previousEnv = process.env;
  process.env = { ...env };
  try {
    const [
      agentDb,
      stateDb,
      { writeSessionEntry },
      { appendTranscriptEventsInTransaction },
      { requestDevicePairing },
      { approveDevicePairing },
    ] = await Promise.all([
      import("../../src/state/openclaw-agent-db.js"),
      import("../../src/state/openclaw-state-db.js"),
      import("../../src/config/sessions/session-accessor.sqlite-entry-store.js"),
      import("../../src/config/sessions/session-accessor.sqlite-transcript-store.js"),
      import("../../src/infra/device-pairing.js"),
      import("../../src/infra/device-pairing-approval.js"),
    ]);
    const text = `Saved fleet conversation ${randomUUID()}`;
    const now = Date.now();
    try {
      for (const agentId of agentIds) {
        mkdirSync(path.join(root, "workspaces", agentId), { recursive: true });
        const options = { agentId, env };
        const database = agentDb.openOpenClawAgentDatabase(options);
        const sessionId = `fleet-bench-${agentId}`;
        const sessionKey = `agent:${agentId}:bench-0`;
        agentDb.runOpenClawAgentWriteTransaction((writable) => {
          writeSessionEntry(writable, sessionKey, {
            sessionId,
            updatedAt: now,
            visibility: "shared",
          });
          if (agentId === target) {
            appendTranscriptEventsInTransaction(writable, { agentId, sessionKey, sessionId }, [
              {
                type: "message",
                id: "saved-message",
                parentId: null,
                timestamp: new Date(now).toISOString(),
                message: { role: "user", content: [{ type: "text", text }], timestamp: now },
              },
            ]);
          }
        }, options);
        await agentDb.closeOpenClawAgentDatabaseByPathAsync(database.path, agentId);
        if (["fleet-000", "fleet-001", "fleet-569"].includes(agentId)) {
          rmSync(`${database.path}.seal`, { force: true });
        }
      }
      const identity = generateStoredDeviceIdentity();
      const publicKey = publicKeyRawBase64UrlFromEd25519Pem(identity.publicKeyPem);
      const scopes = ["operator.read"];
      const client = {
        clientId: "gateway-client",
        clientMode: "backend",
        platform: process.platform,
        role: "operator",
        scopes,
      };
      const pair = await requestDevicePairing(
        { deviceId: identity.deviceId, publicKey, ...client },
        env.OPENCLAW_STATE_DIR,
      );
      const grant = await approveDevicePairing(
        pair.request.requestId,
        { callerScopes: scopes },
        env.OPENCLAW_STATE_DIR,
      );
      assert(grant?.status === "approved" && grant.device.tokens?.operator);
      const { token, scopes: grantedScopes } = grant.device.tokens.operator;
      assert.deepEqual(grantedScopes, scopes);
      return {
        agentId: target,
        sessionId: `fleet-bench-${target}`,
        matchesMessage(this: void, message: unknown) {
          return (
            isRecord(message) && message.role === "user" && extractFirstTextBlock(message) === text
          );
        },
        sign(nonce: string, signedAt: number) {
          const payload = buildDeviceAuthPayloadV3({
            ...client,
            deviceId: identity.deviceId,
            nonce,
            signedAtMs: signedAt,
            token,
          });
          return {
            auth: { deviceToken: token },
            device: {
              id: identity.deviceId,
              publicKey,
              nonce,
              signedAt,
              signature: signEd25519Payload(identity.privateKeyPem, payload),
            },
          };
        },
      };
    } finally {
      await agentDb.closeOpenClawAgentDatabasesAsync();
      await stateDb.closeOpenClawStateDatabaseAsync();
    }
  } finally {
    process.env = previousEnv;
  }
}
