import { once } from "node:events";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { zstdDecompressSync } from "node:zlib";
import { expect, it } from "vitest";
import { loadOrCreateDeviceIdentity } from "../src/infra/device-identity.js";
import { connectProofClient } from "./helpers/gateway-integration-fixtures.js";
import {
  writeOpenAiResponsesSse,
  writeOpenAiResponsesText,
} from "./helpers/openai-responses-sse.js";
import {
  createOpenClawTestInstance,
  type OpenClawTestInstance,
} from "./helpers/openclaw-test-instance.js";
import { runQaGatewayFixture } from "./helpers/qa-gateway-cleanup.js";

const MARKER = "FREEFORM_EXEC_ANSWERED";
const PROMPT = "Run the synthetic Code Mode tool and reply with its result.";
// The ChatGPT Responses transport is bound to the built-in `openai` provider id.
const PROVIDER_ID = "openai";
const MODEL_ID = "gpt-5.5";
type InputItem = { type?: string; call_id?: string; input?: string; output?: unknown };
type ToolSpec = { type?: string; name?: string; format?: { type?: string; syntax?: string } };

function fakeChatGptToken(): string {
  const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const claims = { "https://api.openai.com/auth": { chatgpt_account_id: "acct-freeform" } };
  return `${encode({ alg: "none", typ: "JWT" })}.${encode(claims)}.signature`;
}

// The ChatGPT transport zstd-compresses request bodies for the `openai` provider.
function startProvider(
  handle: (raw: string, response: ServerResponse, request: IncomingMessage) => void,
) {
  const server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      const body = Buffer.concat(chunks);
      const raw = request.headers["content-encoding"] === "zstd" ? zstdDecompressSync(body) : body;
      handle(raw.toString("utf8"), response, request);
    });
  });
  return {
    async listen() {
      await once(server.listen(0, "127.0.0.1"), "listening");
      const address = server.address();
      if (!address || typeof address === "string") {
        throw new Error("mock provider did not bind");
      }
      return `http://127.0.0.1:${address.port}`;
    },
    async close() {
      server.closeAllConnections();
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
      });
    },
  };
}

function freeformCall(id: string, deltas: string[], complete: boolean) {
  const item = { type: "custom_tool_call", id: `ctc_${id}`, call_id: `call_${id}`, name: "exec" };
  const input = deltas.join("");
  const position = { item_id: item.id, output_index: 0 };
  return [
    { type: "response.output_item.added", output_index: 0, item: { ...item, input: "" } },
    ...deltas.map((delta) => ({
      type: "response.custom_tool_call_input.delta",
      ...position,
      delta,
    })),
    ...(complete
      ? [
          { type: "response.custom_tool_call_input.done", ...position, input },
          {
            type: "response.output_item.done",
            output_index: 0,
            item: { ...item, input, status: "completed" },
          },
          {
            type: "response.completed",
            response: {
              id: `resp_${id}`,
              status: "completed",
              output: [{ ...item, input, status: "completed" }],
              usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
            },
          },
        ]
      : []),
  ];
}

it(
  "runs Code Mode exec through the freeform ChatGPT shape, replays it, and still stops a whitespace runaway",
  { timeout: 90_000 },
  async ({ signal }) => {
    const requests: { url: string; tools: ToolSpec[]; input: InputItem[] }[] = [];
    const toolEvents: unknown[] = [];
    const provider = startProvider((raw, response, request) => {
      const body = JSON.parse(raw) as { input: InputItem[]; tools?: ToolSpec[] };
      const step = requests.push({
        url: request.url ?? "",
        tools: body.tools ?? [],
        input: body.input,
      });
      if (step === 1) {
        // The model sets title and awaitResults through the pragma line.
        writeOpenAiResponsesSse(
          response,
          freeformCall(
            "done",
            [
              '// @exec: {"title":"Return the proof value","awaitResults":true}\n',
              "return ",
              "42;",
            ],
            true,
          ),
        );
      } else if (step === 2) {
        // Blank freeform input crosses the 1,024-character whitespace guard.
        writeOpenAiResponsesSse(
          response,
          freeformCall("runaway", ["\n", " ".repeat(512), " ".repeat(512)], false),
        );
      } else {
        writeOpenAiResponsesText(response, {
          text: MARKER,
          messageId: "msg_answer",
          responseId: "resp_answer",
        });
      }
    });
    let gateway: OpenClawTestInstance | undefined;
    let client: Awaited<ReturnType<typeof connectProofClient>> | undefined;
    await runQaGatewayFixture(
      async () => {
        const baseUrl = await provider.listen();
        const modelRef = `${PROVIDER_ID}/${MODEL_ID}`;
        gateway = await createOpenClawTestInstance({
          name: "code-mode-chatgpt-freeform-exec",
          signal,
          config: {
            agents: {
              defaults: {
                workspace: "~/workspace",
                skipBootstrap: true,
                model: { primary: modelRef },
                models: { [modelRef]: { params: { transport: "sse" } } },
              },
            },
            models: {
              mode: "replace",
              providers: {
                [PROVIDER_ID]: {
                  baseUrl: `${baseUrl}/backend-api`,
                  apiKey: fakeChatGptToken(),
                  api: "openai-chatgpt-responses",
                  models: [
                    {
                      id: MODEL_ID,
                      name: MODEL_ID,
                      api: "openai-chatgpt-responses",
                      reasoning: false,
                      input: ["text"],
                      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
                      contextWindow: 128_000,
                      maxTokens: 4096,
                    },
                  ],
                },
              },
            },
            tools: { profile: "full", codeMode: { enabled: true, timeoutMs: 10_000 } },
          },
          env: {
            OPENCLAW_TEST_MINIMAL_GATEWAY: undefined,
            OPENCLAW_AGENT_RUNTIME: undefined,
            OPENCLAW_DISABLE_BUNDLED_PLUGINS: "1",
            NO_PROXY: "127.0.0.1,localhost",
            no_proxy: "127.0.0.1,localhost",
          },
        });
        await gateway.startGateway();
        client = await connectProofClient(gateway, {
          deviceIdentity: loadOrCreateDeviceIdentity({
            path: gateway.state.path("freeform-client", "client", "credentials.sqlite"),
          }),
          signal,
          caps: ["tool-events"],
          onEvent: (event) => {
            if (
              event.event === "agent" &&
              (event.payload as { stream?: string })?.stream === "tool"
            ) {
              toolEvents.push((event.payload as { data?: unknown }).data);
            }
          },
        });
        const sessionKey = "agent:main:code-mode-chatgpt-freeform-exec";
        const started = await client.request<{ runId: string; status: string }>("chat.send", {
          sessionKey,
          message: PROMPT,
          deliver: false,
          idempotencyKey: "code-mode-chatgpt-freeform-exec-run",
        });
        const waited = await client.request<{
          status: string;
          terminalReply?: { text?: string };
        }>("agent.wait", { runId: started.runId, timeoutMs: 60_000 }, { timeoutMs: 65_000 });

        // Wire: exec is a freeform grammar tool on every request; other tools stay functions.
        expect(requests[0]?.url).toBe("/backend-api/codex/responses");
        for (const request of requests) {
          const exec = request.tools.filter((tool) => tool.name === "exec");
          expect(exec).toEqual([
            expect.objectContaining({
              type: "custom",
              format: expect.objectContaining({ type: "grammar", syntax: "lark" }),
            }),
          ]);
          expect(request.input.some((item) => item.type === "function_call")).toBe(false);
        }
        // Replay: the settled call goes back as freeform input with its pragma and output.
        const replayed = requests[1]?.input.filter((item) => item.call_id === "call_done");
        expect(replayed?.map((item) => item.type)).toEqual([
          "custom_tool_call",
          "custom_tool_call_output",
        ]);
        expect(replayed?.[0]?.input).toBe(
          '// @exec: {"title":"Return the proof value","awaitResults":true}\nreturn 42;',
        );
        expect(JSON.stringify(replayed?.[1]?.output)).toContain("42");

        // Runtime: exec ran once with decoded options; the runaway never ran and was retried once.
        const starts = toolEvents.filter((data) => (data as { phase?: string })?.phase === "start");
        expect(starts).toEqual([
          expect.objectContaining({
            name: "exec",
            toolCallId: expect.stringContaining("call_done"),
          }),
        ]);
        expect(JSON.stringify(starts[0])).toContain("Return the proof value");
        expect(requests).toHaveLength(3);
        expect(JSON.stringify(requests[2]?.input)).not.toContain("call_runaway");
        expect(waited.status).toBe("ok");
        expect(waited.terminalReply?.text).toBe(MARKER);

        // Transcript: the canonical exec call keeps JSON arguments for any provider.
        const history = await client.request<{ messages: unknown[] }>("chat.history", {
          sessionKey,
        });
        const serialized = JSON.stringify(history.messages);
        expect(serialized).toContain(MARKER);
        expect(serialized).toContain('"code":"return 42;"');
      },
      () => client?.stopAndWait(),
      () => gateway?.cleanup(),
      () => provider.close(),
    );
  },
);
