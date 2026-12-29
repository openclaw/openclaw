import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { createChatFixture, sendChatAndWait } from "./gateway-chat-fixture.test-support.js";
import { writeToolCall } from "./gateway-provider-fixture.test-support.js";

type ProviderRequest = { input: Array<{ type?: string; output?: unknown }> };

it("runs shell calls that use common alternative parameter names", async () => {
  const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-exec-names-")));
  const calls: Array<[string, Record<string, unknown>]> = [
    ["exec", { command: "pwd", cwd: dir, timeout: "120000" }],
    ["exec", { command: "sleep 30", awaitResults: true, timeout: 1 }],
    ["exec", { command: "echo ambiguous-ran", timeout: 10_800 }],
  ];
  const pending = [...calls];
  const fixture = createChatFixture("exec-parameter-names", {
    respond: async (_body, _sessionId, response) => {
      const call = pending.shift();
      if (!call) {
        return "Done.";
      }
      writeToolCall(response, ...call);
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
    const sessionKey = `agent:main:exec-parameter-names-${randomUUID()}`;
    await sendChatAndWait(fixture.client, sessionKey, "Run the checks.", 60_000);

    expect(fixture.errors).toEqual([]);
    const requests = fixture.requests.map((body) => JSON.parse(body) as ProviderRequest);
    const outputs = (requests[calls.length]?.input ?? [])
      .filter((item) => item.type === "function_call_output")
      .map((item) => JSON.stringify(item.output));
    expect(outputs).toHaveLength(calls.length);
    const [converted, stopped, ambiguous] = outputs;
    expect(converted).toContain("timeout 120000 was read as 120 s; use timeoutSeconds.");
    expect(converted).toContain(dir);
    expect(stopped).toContain("timeout 1 was read as 1 s; use timeoutSeconds.");
    expect(stopped).toMatch(/timed out/i);
    expect(ambiguous).toMatch(/timeout\W+is unsupported/);
    expect(ambiguous).not.toContain("ambiguous-ran");
  } finally {
    await fixture.close();
    await fs.rm(dir, { recursive: true, force: true });
  }
}, 120_000);
