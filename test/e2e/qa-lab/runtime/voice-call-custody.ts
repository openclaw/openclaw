import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import type { QaGatewayChild } from "../../../../extensions/qa-lab/src/gateway-child.js";
import type { startQaMockOpenAiServer } from "../../../../extensions/qa-lab/src/providers/mock-openai/server.js";
import type { createQaChannelTransport } from "../../../../extensions/qa-lab/src/qa-channel-transport.js";

type CustodySnapshot = {
  status: "accepted";
  identity: { callId: string; placementOperationId: string };
  retention: "active" | "retained" | "not-retained";
  providerCallId?: string;
  placementLocator?: string;
  sessionKey?: string;
  outstanding: boolean;
};

export async function readCallCustody(
  gateway: QaGatewayChild,
  callId: string,
  dropLocator = false,
) {
  const value = (await gateway.call("qa.voiceCall.custody", {
    callId,
    ...(dropLocator ? { dropLocator: true } : {}),
  })) as CustodySnapshot;
  assert.equal(value.status, "accepted", "canonical accepted-call receipt missing");
  assert.equal(value.identity?.callId, callId);
  assert.ok(value.identity.placementOperationId);
  assert.equal(value.outstanding, true, "accepted work disappeared from its owner");
  return value;
}

export function withVoiceCustodyPolicy(config: OpenClawConfig): OpenClawConfig {
  return {
    ...config,
    tools: {
      ...config.tools,
      toolsBySender: {
        ...config.tools?.toolsBySender,
        "id:voice-sender-denied": { deny: ["write"] },
      },
    },
    channels: {
      ...config.channels,
      "qa-channel": {
        ...config.channels?.["qa-channel"],
        groups: { "voice-group-denied": { tools: { deny: ["write"] } } },
      },
    },
  };
}

type ModelRequest = {
  allInputText?: string;
  toolOutput?: string;
  toolOutputCallId?: string;
  sessionId?: string;
};

async function waitFor<T>(read: () => Promise<T | undefined>, label: string): Promise<T> {
  const deadline = Date.now() + 90_000;
  while (Date.now() < deadline) {
    const result = await read();
    if (result !== undefined) {
      return result;
    }
    await delay(100);
  }
  throw new Error(`Voice custody proof timed out: ${label}`);
}

export async function runVoiceCustodyProof(params: {
  gateway: QaGatewayChild;
  transport: ReturnType<typeof createQaChannelTransport>;
  mock: Awaited<ReturnType<typeof startQaMockOpenAiServer>>;
  postEvents: (events: Array<Record<string, unknown>>) => Promise<void>;
}) {
  const { gateway, transport, mock, postEvents } = params;
  const requests = () =>
    fetch(`${mock.baseUrl}/debug/requests`).then(
      (response) => response.json() as Promise<ModelRequest[]>,
    );
  const markerPath = (marker: string) =>
    path.join(gateway.workspaceDir, `voice-custody-${marker}.txt`);
  const readEffect = async (marker: string) =>
    fs.readFile(markerPath(marker), "utf8").catch((error: unknown) => {
      if (error instanceof Error && "code" in error && error.code === "ENOENT") {
        return undefined;
      }
      throw error;
    });
  const assertToolResult = async (marker: string, allowed: boolean) => {
    const result = await waitFor(async () => {
      const rows = await requests();
      return rows.findLast(
        (row) =>
          row.allInputText?.includes(marker) &&
          row.toolOutputCallId &&
          row.toolOutput &&
          (allowed ||
            /denied|not allowed|not available|restricted|unknown tool|outside.*tools/iu.test(
              row.toolOutput,
            )),
      );
    }, `actual tool result for ${marker}`);
    if (allowed) {
      await waitFor(
        async () => ((await readEffect(marker)) === `${marker}\n` ? true : undefined),
        marker,
      );
    } else {
      assert.match(
        result.toolOutput ?? "",
        /denied|not allowed|not available|restricted|unknown tool|outside.*tools/iu,
      );
      assert.equal(await readEffect(marker), undefined, `restricted effect occurred: ${marker}`);
    }
    return result;
  };
  const callIds = async () => {
    const status = (await gateway.call("voicecall.status", {})) as {
      calls: Array<{ callId: string }>;
    };
    return status.calls.map((call) => call.callId);
  };
  const send = async (room: string, senderId: string, text: string) => {
    const inbound = await transport.sendInbound({
      conversation: { id: room, kind: "group" },
      senderId,
      senderName: senderId,
      text,
    });
    return transport.waitForCompletedReply({ inbound, timeoutMs: 90_000, gateway });
  };
  const wake = async (receipt: CustodySnapshot, prompt: string) => {
    assert.ok(receipt.providerCallId);
    await postEvents([
      {
        id: `qa-custody-${randomUUID()}`,
        type: "call.speech",
        callId: receipt.providerCallId,
        providerCallId: receipt.providerCallId,
        timestamp: Date.now(),
        transcript: prompt,
        isFinal: true,
      },
    ]);
  };
  const writePrompt = (marker: string) =>
    `tool search qa check target=write voice_custody_marker=${marker}`;
  const receipts: CustodySnapshot[] = [];
  for (const [label, room, sender, phone, allowed] of [
    ["group", "voice-group-denied", "voice-group-member", "+15550004111", false],
    ["sender", "voice-sender-room", "voice-sender-denied", "+15550004222", false],
    ["allowed", "voice-allowed-room", "voice-allowed-member", "+15550004333", true],
  ] as const) {
    await send(room, sender, writePrompt(`${label}-direct`));
    await assertToolResult(`${label}-direct`, allowed);
    const before = new Set(await callIds());
    await send(room, sender, `tool search qa check target=voice_call voice_custody_to=${phone}`);
    const added = (await callIds()).filter((id) => !before.has(id));
    assert.equal(added.length, 1, `real ${label} ingress did not place exactly one call`);
    const callId = added[0];
    assert.ok(callId);
    const receipt = await readCallCustody(gateway, callId);
    receipts.push(receipt);
    await wake(receipt, writePrompt(`${label}-wake`));
    await assertToolResult(`${label}-wake`, allowed);
  }
  const allowed = receipts[2];
  assert.ok(allowed?.sessionKey);
  const sessions = (await gateway.call("sessions.list", { limit: 100 })) as {
    sessions: Array<{ key: string; sessionId: string }>;
  };
  const session = sessions.sessions.find((row) => row.key === allowed.sessionKey);
  assert.ok(session, "accepted target session not found");
  const holdLifetime = new AbortController();
  const hold = mock.holdNextContinuation(
    session.sessionId,
    AbortSignal.any([holdLifetime.signal, AbortSignal.timeout(90_000)]),
  );
  try {
    await wake(allowed, "voice_custody_freeze=frozen-wake");
    await hold.reached;
    const current = (await gateway.call("config.get", {})) as { hash: string };
    await gateway.call("config.patch", {
      baseHash: current.hash,
      raw: JSON.stringify({
        tools: {
          toolsBySender: {
            "id:voice-allowed-member": { deny: ["write"] },
          },
        },
      }),
    });
    hold.release();
    await assertToolResult("frozen-wake", true);
    await wake(allowed, writePrompt("revoked-wake"));
    await assertToolResult("revoked-wake", false);
  } finally {
    hold.cancel();
    holdLifetime.abort();
  }
  return `group and sender restrictions survived three genuine voice placements; allowed effect completed; admitted continuation stayed frozen and a fresh wake used current policy`;
}
