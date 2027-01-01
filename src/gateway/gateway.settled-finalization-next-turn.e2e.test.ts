import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import {
  assertStableProviderPrefix,
  snapshotProviderPrefix,
} from "../../scripts/e2e/lib/anthropic-cache/prefix-stability.mts";
import { createChatFixture, sendChatAndWait } from "./gateway-chat-fixture.test-support.js";
import { writeToolCall } from "./gateway-provider-fixture.test-support.js";

type ProviderRequest = {
  input: Array<{ role?: string; content?: unknown }>;
  tools?: Array<{ name?: string }>;
  tool_choice?: unknown;
};

it("runs tools for a new message after a tool-free finalization step", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-settled-next-turn-"));
  const marker = path.join(dir, "runs.txt");
  const record = (value: string) => ({ command: `printf '${value}\\n' >> '${marker}'` });
  const replies = [record("first"), "", "NO_REPLY", record("second"), "Second check recorded."];
  const fixture = createChatFixture("settled-next-turn", {
    respond: async (_body, _sessionId, response) => {
      const reply = replies.shift();
      if (reply === undefined) {
        throw new Error("unexpected provider request");
      }
      if (typeof reply === "string") {
        return reply;
      }
      writeToolCall(response, "exec", reply);
      return undefined;
    },
    configure: (config) => ({
      ...config,
      agents: { defaults: { ...config.agents?.defaults, utilityModel: "" } },
      plugins: { slots: { memory: "none" } },
      tools: {
        allow: ["exec"],
        codeMode: false,
        toolSearch: false,
        exec: { host: "gateway", security: "full", ask: "off" },
      },
      cron: { enabled: false },
    }),
  });
  try {
    await fixture.start();
    const sessionKey = `agent:main:settled-next-turn-${randomUUID()}`;
    await sendChatAndWait(fixture.client, sessionKey, "Record the first check.", 60_000);
    expect(fixture.requests).toHaveLength(3);
    await sendChatAndWait(fixture.client, sessionKey, "Record the second check.", 60_000);

    expect(fixture.errors).toEqual([]);
    const requests = fixture.requests.map((body) => JSON.parse(body) as ProviderRequest);
    expect(requests).toHaveLength(5);
    const [, settledTurn, finalization, nextTurn] = requests;
    if (!settledTurn || !finalization || !nextTurn) {
      throw new Error("missing provider request");
    }
    expect(finalization.tool_choice).toBe("none");
    expect(JSON.stringify(finalization.input.at(-1))).toContain("Your turn ended without a final");

    expect(nextTurn.tools?.map((tool) => tool.name)).toContain("exec");
    expect(nextTurn.tool_choice).not.toBe("none");
    assertStableProviderPrefix(
      snapshotProviderPrefix("openai-responses", settledTurn),
      snapshotProviderPrefix("openai-responses", nextTurn),
      { label: "turn after finalization" },
    );
    expect(JSON.stringify(nextTurn.input.slice(settledTurn.input.length))).toContain(
      "Your turn ended without a final",
    );
    expect(await fs.readFile(marker, "utf8")).toBe("first\nsecond\n");
    expect(JSON.stringify(nextTurn.input)).not.toMatch(/do not call tools|tools are unavailable/i);
  } finally {
    await fixture.close();
    await fs.rm(dir, { recursive: true, force: true });
  }
}, 120_000);
