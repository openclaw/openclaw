import { createServer } from "node:http";
import path from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { EXEC_MANUAL_COLLECTION_FOLLOW_UP } from "../src/agents/bash-tools.exec-output.js";
import { startGatewayWithClient } from "../src/gateway/test-helpers.e2e.js";
import { waitForGatewayActiveWork } from "../src/infra/gateway-active-work.js";
import {
  buildFakeProvider,
  readWireRequest,
  requestSession,
  toolNames,
  writeReply,
  type FakeReply,
  type WireRequest,
} from "./helpers/fake-model-transports.js";
import { historyChange } from "./prompt-cache-prefix-randomized.test-support.js";
import { listenProofProvider, useRuntimeProofFixture } from "./runtime-proof.test-support.js";

const TOKEN = "background-exit-token";
const SESSION = "agent:main:background-exit";
const API = "openai-completions";
const createFixture = useRuntimeProofFixture(afterEach);
let assertSetting: string | undefined;

beforeEach(() => {
  assertSetting = process.env.OPENCLAW_PROMPT_CACHE_ASSERT;
  process.env.OPENCLAW_PROMPT_CACHE_ASSERT = "0";
});
afterEach(() => {
  process.env.OPENCLAW_PROMPT_CACHE_ASSERT = assertSetting;
});

it.skipIf(process.platform === "win32").each([
  { label: "a reply", finalText: "All done." },
  { label: "silence", finalText: "NO_REPLY" },
  { label: "notices off", exec: { notifyOnExit: false } },
  {
    label: "empty-success notices off",
    exec: { notifyOnExitEmptySuccess: false },
    silentCommand: true,
  },
])(
  "keeps history append-only once the exit notice is stored, and the exit code visible without one: $label",
  { timeout: 180_000 },
  async ({ label, finalText = "All done.", exec, silentCommand }) => {
    const fixture = await createFixture("openclaw-background-exit-", TOKEN);
    const gate = path.join(fixture.workspaceDir, "release");
    const requests: WireRequest[] = [];
    const read = (action: string) => () => ({
      tool: "process",
      args: { action, sessionId: /running \(session ([^,]+),/.exec(requests[1]!.text)![1] },
    });
    const steps: Array<() => FakeReply> = [
      () => ({
        tool: "exec",
        args: {
          command: `until [ -f '${gate}' ]; do sleep 0.05; done${silentCommand ? "" : "; printf 'exec-%s' finished"}`,
          yieldMs: 10,
        },
      }),
      () => ({ tool: "exec", args: { command: `touch '${gate}'; sleep 2` } }),
      () => ({ tool: "exec", args: { command: "echo step-two" } }),
      () => ({ text: finalText }),
      ...(exec ? [read("log"), read("poll")] : []),
    ];
    const provider = createServer((request, response) => {
      let body = "";
      request.setEncoding("utf8");
      request.on("data", (chunk) => {
        body += chunk;
      });
      request.on("end", () => {
        const wire = readWireRequest(API, JSON.parse(body) as Record<string, unknown>);
        const tracked = requestSession(wire) === SESSION;
        if (tracked) {
          requests.push(wire);
        }
        writeReply(
          API,
          response,
          (tracked ? steps[requests.length - 1]?.() : undefined) ?? { text: "Noted." },
          requests.length,
          { listed: toolNames(wire.tools) },
        );
      });
    });
    let gateway: Awaited<ReturnType<typeof startGatewayWithClient>> | undefined;
    try {
      const fake = buildFakeProvider(API, await listenProofProvider(provider));
      gateway = await startGatewayWithClient({
        cfg: fixture.config(
          fake,
          {},
          {
            tools: {
              codeMode: { enabled: false },
              exec: { host: "gateway", security: "full", ask: "off", ...exec },
            },
          },
        ),
        configPath: fixture.configPath,
        token: TOKEN,
        clientDisplayName: "background-exit",
      });
      const { client } = gateway;
      const send = async (message: string) => {
        const { runId } = await client.request<{ runId?: string }>("chat.send", {
          sessionKey: SESSION,
          message,
          deliver: false,
          idempotencyKey: `${label}: ${message}`,
        });
        await client.request("agent.wait", { runId, timeoutMs: 60_000 }, { timeoutMs: 65_000 });
        await waitForGatewayActiveWork(20_000);
      };
      await send("Run the background job.");
      if (exec) {
        expect(requests).toHaveLength(4);
        expect(requests[1]!.messages.at(-1)).toContain(EXEC_MANUAL_COLLECTION_FOLLOW_UP);
        await send("Check the job.");
        const [asked, logged, polled] = requests.slice(4).map(({ messages }) => messages);
        expect(asked!.join("\n")).toContain("The shell command exited with code 0.");
        expect(asked!.join("\n")).not.toMatch(/exec completion|"exec-finished/);
        if (!silentCommand) {
          expect(logged!.at(-1)).toContain("exec-finished");
        }
        expect(logged!.at(-1)).toContain("exited with code 0");
        expect(polled!.at(-1)).toContain("exited with code 0");
      } else {
        expect(requests.findIndex(({ text }) => text.includes("exec-finished"))).toBe(2);
        expect(requests).toHaveLength(4);
        await send("Anything else?");
        expect(requests).toHaveLength(5);
        const history = requests[4]!.messages.join("\n");
        expect(history.match(/exec-finished/g)).toHaveLength(1);
        expect(history).not.toContain("The shell command exited with code");
        expect(
          requests.slice(1).map((request, index) => historyChange(requests[index]!, request)),
        ).toEqual(requests.slice(1).map(() => undefined));
      }
    } finally {
      await fixture.close(gateway, provider, true);
    }
  },
);
