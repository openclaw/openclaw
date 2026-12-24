import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import zlib from "node:zlib";
import { vi } from "vitest";
import { createCodexNativeTestState } from "./native-app-server.test-support.js";
import { isJsonObject, type JsonObject } from "./protocol.js";
import { createParams, tempDir } from "./run-attempt-test-harness.js";
import {
  createIsolatedCodexAppServerClient,
  type CodexAppServerClientFactory,
} from "./shared-client.js";

const MODEL = "gpt-5.6-luna";

export async function createNativeRunFixture(prefix = "") {
  const native = await createCodexNativeTestState(path.join(tempDir, `${prefix}native`));
  const childEnv = Object.fromEntries(
    Object.entries(native.env).filter((entry): entry is [string, string] => entry[1] !== undefined),
  );
  for (const [name, value] of Object.entries(native.env)) {
    if (name !== "PATH") {
      vi.stubEnv(name, value);
    }
  }
  vi.stubEnv("OPENCLAW_STATE_DIR", path.join(tempDir, `${prefix}state`));

  const startClient: CodexAppServerClientFactory = async (options) => {
    const startOptions = options?.startOptions;
    assert(startOptions);
    return await createIsolatedCodexAppServerClient({
      ...options,
      startOptions: {
        ...startOptions,
        managedCommandOrder: "package-only",
        transport: "stdio",
        args: startOptions.args ?? ["app-server"],
        cwd: native.cwd,
        headers: {},
        env: childEnv,
        clearEnv: Object.keys(process.env).filter((name) => !(name in childEnv)),
      },
    });
  };
  function runParams(filename: string, prompt: string) {
    const params = createParams(path.join(tempDir, filename), native.cwd, { prompt });
    params.modelId = MODEL;
    params.model = { ...params.model, id: MODEL, name: MODEL };
    params.timeoutMs = 60_000;
    params.permissionMode = "full";
    return params;
  }
  async function writeConfig(provider: string, settings: string[]) {
    await fs.writeFile(
      path.join(native.codexHome, "config.toml"),
      [
        `model="${MODEL}"`,
        `model_provider="${provider}"`,
        ...settings,
        `[model_providers.${provider}]`,
        'name="OpenAI"',
        'base_url="https://api.openai.com/v1"',
        'wire_api="responses"',
        "requires_openai_auth=false",
        "supports_websockets=false",
        "request_max_retries=0",
        "stream_max_retries=0",
      ].join("\n"),
    );
  }
  return { native, startClient, runParams, writeConfig };
}

export async function readNativeRequest(
  data: BodyInit | null | undefined,
  encoding: "json" | "zstd-or-json",
) {
  const response = new Response(data);
  if (encoding === "json") {
    const body: unknown = await response.json();
    assert(isJsonObject(body));
    return body;
  }
  const bytes = Buffer.from(await response.arrayBuffer());
  const zstd = bytes.readUInt32LE(0) === 0xfd2fb528;
  const body: unknown = JSON.parse((zstd ? zlib.zstdDecompressSync(bytes) : bytes).toString());
  assert(isJsonObject(body));

  return body;
}

export function nativeToolCalls(calls: { name: string; namespace?: string }[]) {
  return calls.map((call, index) => ({
    type: "function_call",
    id: `fc-${index}`,
    call_id: `call-${index}`,
    ...call,
    arguments: "{}",
  }));
}

export function nativeAnswer(id: string) {
  return {
    type: "message",
    role: "assistant",
    id,
    content: [{ type: "output_text", text: "DONE" }],
  };
}

export function nativeResponse(id: string, items: JsonObject[]) {
  const events = [
    { type: "response.created", response: { id } },
    ...items.map((item) => ({ type: "response.output_item.done", item })),
    {
      type: "response.completed",
      response: { id, usage: { input_tokens: 10, output_tokens: 2, total_tokens: 12 } },
    },
  ];
  return {
    response: new Response(
      events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""),
      { headers: { "content-type": "text/event-stream" } },
    ),
    release: async () => {},
  };
}

export function callOutput(body: JsonObject | undefined, callId: string): string {
  const input = Array.isArray(body?.input) ? body.input : [];
  const output = input.find(
    (entry) =>
      isJsonObject(entry) && entry.type === "function_call_output" && entry.call_id === callId,
  );
  return isJsonObject(output) && typeof output.output === "string"
    ? output.output
    : JSON.stringify(output);
}
