import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { expect, it, vi } from "vitest";
import { GatewayClient } from "./client.js";
import {
  resolveNativeTakeoverSelection,
  verifyManagedCodexDelegation,
} from "./gateway-codex-harness.delegation.live.test-support.js";

it.each([
  ["openai/gpt-5.6-luna", "openai/gpt-5.6-sol"],
  ["openai/gpt-5.6-sol", "openai/gpt-5.6-sol"],
  ["openai/gpt-5.6-terra", "openai/gpt-5.6-terra"],
  ["other/gpt-5.6-luna", "other/gpt-5.6-luna"],
])("selects the native takeover parent and its effort for %s", (requested, modelKey) => {
  const modelId = modelKey.split("/")[1];
  const resolveEffort = vi.fn(() => "high");
  expect(
    resolveNativeTakeoverSelection(requested, new Map([[modelId, ["high"]]]), resolveEffort),
  ).toEqual({ modelKey, expectedEffort: "high" });
  expect(resolveEffort).toHaveBeenCalledWith(modelId);
});

it.each([undefined, "  ", "off", "high"])(
  "handles unlisted takeover models with effort %s",
  (configured) => {
    vi.stubEnv("OPENCLAW_LIVE_CODEX_HARNESS_EXPECTED_EFFORT", configured);
    try {
      const modelKey = "openai/other-v2";
      const resolveEffort = vi.fn(() => (configured === "off" ? null : "high"));
      const selection = resolveNativeTakeoverSelection(modelKey, new Map(), resolveEffort);
      expect(selection.modelKey).toBe(modelKey);
      if (configured?.trim()) {
        expect(resolveEffort).toHaveBeenCalledWith("other-v2");
        expect(selection.expectedEffort).toBe(configured === "off" ? null : configured);
      } else {
        expect(resolveEffort).not.toHaveBeenCalled();
        expect(selection.expectedEffort).toBeUndefined();
      }
    } finally {
      vi.unstubAllEnvs();
    }
  },
);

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
    if (method === "sessions.resolve") {
      if (parentReads < 2) {
        throw new Error("resolved before the current spawn was accepted");
      }
      expect(params).toEqual({ label, spawnedBy: sessionKey });
      return { ok: true, key: childSessionKey };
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

it.each(["model-chosen-label", undefined])(
  "reports the accepted receipt and stored row when label resolution fails (%s)",
  async (differentLabel) => {
    let label = "";
    let storedLabel = "";
    const error = new Error("No session found with label");
    const client = new GatewayClient({});
    vi.spyOn(client, "request").mockImplementation(async (method, params) => {
      if (method === "sessions.resolve") {
        expect(params).toEqual({ label, spawnedBy: sessionKey });
        throw error;
      }
      expect(method).toBe("sessions.describe");
      expect(params).toEqual({ key: childSessionKey });
      return { session: { label: storedLabel, spawnedBy: sessionKey } };
    });
    const probe = verifyManagedCodexDelegation({
      client,
      sessionKey,
      timeoutMs: 5_000,
      async runParent(message) {
        label = message.match(/bridge-[a-f0-9]+/)?.[0] ?? "";
        storedLabel = differentLabel ?? label;
        return {
          runId: "parent-run",
          yielded: false,
          acceptedSessionSpawns: [{ runId, childSessionKey, label: storedLabel }],
        };
      },
    });
    await expect(probe).rejects.toMatchObject({
      cause: error,
      message: expect.stringContaining(
        "parent-run; accepted spawns: " +
          JSON.stringify([{ runId, childSessionKey, label: storedLabel }]) +
          "; child rows: " +
          JSON.stringify([{ key: childSessionKey, label: storedLabel, spawnedBy: sessionKey }]),
      ),
    });
  },
);
