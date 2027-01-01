import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { expect, it, vi } from "vitest";
import { GatewayClient } from "./client.js";
import {
  resolveNativeTakeoverModel,
  verifyManagedCodexDelegation,
} from "./gateway-codex-harness.delegation.live.test-support.js";

it.each([
  ["openai/gpt-5.6-luna", "openai/gpt-5.6-sol"],
  [" openai /gpt-5.6-luna ", "openai/gpt-5.6-sol"],
  ["OpenAI/gpt-5.6-luna", "openai/gpt-5.6-sol"],
  ["OpenAI/gpt-5.6-terra", "openai/gpt-5.6-terra"],
  ["openai/gpt-5.6-sol", "openai/gpt-5.6-sol"],
  ["openai/gpt-5.6-terra", "openai/gpt-5.6-terra"],
  ["other/gpt-5.6-luna", "other/gpt-5.6-luna"],
])("selects the native takeover parent for %s", (requested, modelKey) => {
  expect(resolveNativeTakeoverModel(requested)).toBe(modelKey);
});

const sessionKey = "agent:dev:parent";
const childSessionKey = "agent:dev:subagent:child";
const runId = "child-run";
const uuid = "9a200e57-f398-4c7c-bc47-97f6b5276ae2";
const textMessage = (role: string, text: string) => ({
  role,
  content: [{ type: "text", text }],
});

it("waits for this parent's spawn receipt after the parent RPC yields", async () => {
  let prompt = "";
  let label = "";
  let parentReads = 0;
  const spawn = (spawnLabel: string) => ({
    ...textMessage(
      "toolResult",
      JSON.stringify({ status: "accepted", runId, childSessionKey, label: spawnLabel }),
    ),
    toolName: "sessions_spawn",
  });
  const client = new GatewayClient({});
  vi.spyOn(client, "request").mockImplementation(async (method, params) => {
    if (method === "sessions.describe") {
      if (parentReads < 2) {
        throw new Error("read child before the current spawn was accepted");
      }
      expect(params).toEqual({ key: childSessionKey });
      return { session: { label, spawnedBy: sessionKey } };
    }
    expect(method).toBe("chat.history");
    if (asOptionalRecord(params)?.sessionKey === childSessionKey) {
      return { messages: [textMessage("assistant", uuid)] };
    }
    parentReads += 1;
    return {
      messages: [
        spawn("prior-turn-label"),
        textMessage("user", prompt),
        ...(parentReads >= 2 ? [spawn(label), textMessage("assistant", uuid)] : []),
      ],
    };
  });
  await verifyManagedCodexDelegation({
    client,
    sessionKey,
    timeoutMs: 5_000,
    async runParent(message) {
      prompt = message;
      label = message.match(/bridge-[a-f0-9]+/)?.[0] ?? "";
      return { runId: "parent-run", yielded: true };
    },
  });
});

it.each(["bridge-46aff56", undefined])(
  "checks the accepted child's delivery when the model chooses label %s",
  async (label) => {
    const client = new GatewayClient({});
    const request = vi.spyOn(client, "request").mockImplementation(async (method, params) => {
      if (method === "sessions.resolve") {
        throw new Error("No session found with label");
      }
      if (method === "sessions.describe") {
        expect(params).toEqual({ key: childSessionKey });
        return { session: { label, spawnedBy: sessionKey } };
      }
      expect(method).toBe("chat.history");
      expect([sessionKey, childSessionKey]).toContain(asOptionalRecord(params)?.sessionKey);
      return { messages: [textMessage("assistant", uuid)] };
    });
    await verifyManagedCodexDelegation({
      client,
      sessionKey,
      timeoutMs: 5_000,
      async runParent() {
        return {
          runId: "parent-run",
          yielded: false,
          acceptedSessionSpawns: [{ runId, childSessionKey, label }],
        };
      },
    });
    for (const key of [sessionKey, childSessionKey]) {
      expect(request).toHaveBeenCalledWith(
        "chat.history",
        expect.objectContaining({ sessionKey: key }),
      );
    }
  },
);
