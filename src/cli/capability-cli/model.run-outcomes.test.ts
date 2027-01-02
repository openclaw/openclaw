import "../../test-utils/prepare-compiled-subprocesses.js";
import fs from "node:fs/promises";
import path from "node:path";
import { Readable } from "node:stream";
import { redactIdentifier } from "@openclaw/normalization-core/node-crypto";
import { Command } from "commander";
import { beforeEach, expect, it, vi } from "vitest";
import { GATEWAY_CLIENT_CAPS } from "../../../packages/gateway-protocol/src/client-info.js";
import type { NormalizedUsage, UsageLike } from "../../agents/usage.js";
import { attachModelProviderRuntimePluginHandle } from "../../plugins/provider-hook-runtime.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import { registerCapabilityCli } from "../capability-cli.js";
import { ExpectedCliError } from "../expected-cli-error.js";
import { registerModelCapabilityCommands } from "./model.js";
import { resolveLocalCapabilityRuntimeConfig } from "./shared.js";

const mocks = await vi.hoisted(async () => ({
  runtime: (await import("../test-runtime-mock.js")).createInertRuntime(vi),
  complete: vi.fn(),
  callGateway: vi.fn(),
  acquire: vi.fn(),
}));

vi.mock("../../runtime.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../runtime.js")>()),
  defaultRuntime: mocks.runtime,
}));

vi.mock("./shared.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./shared.js")>()),
  resolveLocalCapabilityRuntimeConfig: vi.fn(async () => ({})),
}));

// mock-isolation: Ordinary model runs must not load the catalog used for case-only overrides.
vi.mock("../../agents/prepared-model-catalog.js", () => {
  throw new Error("Model runs without a case-only override must not load catalog runtime");
});

// mock-isolation: Supply final Gateway run outcomes without opening a WebSocket connection.
vi.mock("../../gateway/call.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../gateway/call.js")>()),
  callGateway: mocks.callGateway,
  randomIdempotencyKey: () => "model-run-outcome-test",
}));

// mock-isolation: Keep local account secret reads out of this command diagnostic test.
vi.mock("./local-account-secrets.js", () => ({
  prepareLocalCapabilityAccountSecrets: vi.fn(async () => {}),
}));

// mock-isolation: Supply controlled provider completions without opening auth stores or transports.
vi.mock("../../agents/simple-completion-runtime.js", () => ({
  acquireSimpleCompletionModelForAgent: mocks.acquire,
  completeWithPreparedSimpleCompletionModel: mocks.complete,
}));

beforeEach(() => {
  vi.clearAllMocks();
  mocks.acquire.mockResolvedValue({
    async [Symbol.asyncDispose]() {},
    selection: { provider: "openai", modelId: "gpt-5.4", agentDir: "/tmp/agent" },
    model: attachModelProviderRuntimePluginHandle(
      { provider: "openai", id: "gpt-5.4", maxTokens: 128, input: ["text"] },
      {
        provider: "openai",
        plugin: {
          id: "openai",
          label: "Fixture",
          auth: [],
          classifyFailoverReason: ({ code }) =>
            code === "insufficient_quota" ? "billing" : undefined,
        },
      },
    ),
    auth: { apiKey: "sk-test", source: "env:TEST_API_KEY", mode: "api-key" },
  });
});

async function runModel(...options: string[]) {
  const program = new Command().exitOverride();
  registerModelCapabilityCommands(program);
  return await program.parseAsync(["model", "run", "--prompt", "hello", "--json", ...options], {
    from: "user",
  });
}

async function runPromptInput(root: string, ...options: string[]) {
  const argv = [root, "model", "run", ...options, "--json"];
  const program = new Command().exitOverride().configureOutput({ writeErr: () => {} });
  await registerCapabilityCli(program, ["node", "openclaw", ...argv]);
  return await program.parseAsync(argv, { from: "user" });
}

it.each([
  ["infer", "--local", "file"],
  ["capability", "--gateway", "file"],
  ["infer", "--local", "stdin"],
  ["capability", "--gateway", "stdin"],
])(
  "reads bounded prompts through %s %s from %s without printing the input",
  async (root, transport, source) =>
    withOpenClawTestState({}, async (state) => {
      const { runtime } = mocks;
      const prompt = `  private UTF-8: café\n${"x".repeat(1_048_548)}🦞\n`;
      expect(Buffer.byteLength(prompt)).toBe(1_048_576);
      await state.writeText("prompt.txt", prompt);
      using _ = vi.spyOn(process, "cwd").mockReturnValue(state.stateDir);
      const bytes = Buffer.from(prompt);
      const stream = Readable.from([bytes.subarray(0, -3), bytes.subarray(-3)]);
      using stdin = vi.spyOn(process, "stdin", "get");
      stdin.mockReturnValue(stream as typeof process.stdin);
      mocks.complete.mockResolvedValue({ content: [{ type: "text", text: "answer" }] });
      mocks.callGateway.mockResolvedValue({ result: { payloads: [{ text: "answer" }] } });

      await runPromptInput(
        root,
        ...(source === "file" ? ["--prompt-file", "prompt.txt"] : ["--prompt-stdin"]),
        transport,
      );
      expect(stream.readableDidRead).toBe(source === "stdin");

      if (transport === "--local") {
        expect(mocks.complete.mock.calls[0]?.[0]?.context.messages[0].content).toBe(prompt);
      } else {
        expect(mocks.callGateway.mock.calls[0]?.[0]).toMatchObject({
          expectFinal: true,
          timeoutMs: 120_000,
          caps: ["model-run-output", "session-scoped-events"],
          params: { message: prompt, modelRun: true },
        });
      }
      expect(runtime.writeJson).toHaveBeenCalledWith(expect.objectContaining({ ok: true }), 2);
      const calls = [runtime.log, runtime.error, runtime.writeJson].map((fn) => fn.mock.calls);
      expect(JSON.stringify(calls)).not.toContain("private UTF-8");
    }),
);

it.each(["missing", "invalid-utf8", "oversized", "traversal", "symlink"])(
  "rejects %s prompt files before inference",
  async (scenario) =>
    withOpenClawTestState({}, async (state) => {
      const dir = state.path("allowed");
      await fs.mkdir(dir);
      await fs.writeFile(state.path("private.txt"), "outside private prompt");
      const content =
        scenario === "invalid-utf8"
          ? Buffer.from([0xc3, 0x28])
          : "x".repeat(scenario === "oversized" ? 1_048_577 : 1);
      if (scenario === "symlink") {
        await fs.symlink(state.root, path.join(dir, "alias"), "junction");
      } else if (scenario !== "missing") {
        await fs.writeFile(path.join(dir, "prompt.txt"), content);
      }
      using _ = vi.spyOn(process, "cwd").mockReturnValue(dir);
      const file =
        scenario === "traversal"
          ? "../private.txt"
          : scenario === "symlink"
            ? "alias/private.txt"
            : "prompt.txt";

      await expect(runPromptInput("infer", "--prompt-file", file)).rejects.toThrow("exit 1");

      expect(mocks.acquire).not.toHaveBeenCalled();
      expect(mocks.callGateway).not.toHaveBeenCalled();
      expect(mocks.runtime.writeJson).not.toHaveBeenCalled();
      if (scenario === "invalid-utf8") {
        expect(mocks.runtime.error).toHaveBeenCalledWith("--prompt-file must be valid UTF-8.");
      }
    }),
);

it.each([
  { bytes: Buffer.from("é".repeat(524_289)), error: "limit: 1048576 bytes" },
  { bytes: Buffer.from([0xc3, 0x28]), error: "valid UTF-8" },
  { bytes: undefined, error: "stdin fixture read failure" },
])("rejects invalid stdin before inference: $error", async ({ bytes, error }) => {
  const stream = bytes
    ? Readable.from([bytes])
    : new Readable({
        read() {
          this.destroy(new Error(error));
        },
      });
  using _ = vi.spyOn(process, "stdin", "get").mockReturnValue(stream as typeof process.stdin);
  await expect(runPromptInput("infer", "--prompt-stdin")).rejects.toThrow("exit 1");
  expect(mocks.runtime.error.mock.calls.flat().join(" ")).toContain(error);
  expect(mocks.acquire).not.toHaveBeenCalled();
  expect(mocks.callGateway).not.toHaveBeenCalled();
});

it.each([
  [],
  ["--prompt", "hello", "--prompt-stdin"],
  ["--prompt-file", "prompt.txt", "--prompt-stdin"],
  ["--prompt", "hello", "--prompt-file", "prompt.txt", "--prompt-stdin"],
])(
  "rejects conflicting or missing prompt sources without reading stdin: %j",
  async (...options) => {
    const stream = Readable.from(["unselected stdin"]);
    using _ = vi.spyOn(process, "stdin", "get").mockReturnValue(stream as typeof process.stdin);
    const run = runPromptInput("infer", ...options);
    await expect(run).rejects.toBeInstanceOf(ExpectedCliError);
    await expect(run).rejects.toThrow("Use exactly one");
    expect(stream.readableDidRead).toBe(false);
    expect(mocks.acquire).not.toHaveBeenCalled();
    expect(mocks.callGateway).not.toHaveBeenCalled();
  },
);

const target = 'for provider "openai" model "gpt-5.4"';
it.each([
  ["rate_limit_exceeded", "Retry after the provider's rate limit resets."],
  ["insufficient_quota", "Check the provider's billing and available quota before retrying."],
])("reports the recovery for local provider code %s", async (errorCode, hint) => {
  mocks.complete.mockResolvedValue({
    stopReason: "error",
    content: [],
    errorCode,
    errorMessage: "429 Request declined.",
  });
  await expect(runModel("--local")).rejects.toThrow("exit 1");
  expect(mocks.runtime.error).toHaveBeenCalledExactlyOnceWith(
    `No text output returned ${target}: 429 Request declined. ${hint}`,
  );
});

const reasoningOnly = `Model returned reasoning but no text output ${target}.`;
const limitHint =
  " It stopped at the output token limit while reasoning; a lower --thinking level may leave room for text.";
it.each<[string, string, string, string | undefined, string | undefined]>([
  ["local", "stop", " ", undefined, reasoningOnly],
  ["local", "length", " ", undefined, reasoningOnly + limitHint],
  ["local", "error", " ", "socket hang up", `No text output returned ${target}: socket hang up.`],
  ["local", "error", " ", "socket hang up.", `No text output returned ${target}: socket hang up.`],
  ["local", "aborted", " ", undefined, `No text output returned ${target}.`],
  ["local", "error", "partial", "socket hang up", `Model run failed ${target}: socket hang up.`],
  ["local", "aborted", "partial", "Try again!", `Model run aborted ${target}: Try again!`],
  ["local", "aborted", "partial", undefined, `Model run aborted ${target}.`],
  ["gateway", "error", "stream failed", "failed", "stream failed"],
  ["gateway", "timeout", "", "aborted", "aborted"],
  ["gateway", "cancelled", "", undefined, "Gateway model run cancelled."],
  ["gateway", "ok", "", undefined, undefined],
  ["gateway", "completed", "", undefined, undefined],
])("handles %s status %s (%j, detail %j)", async (transport, status, text, detail, error) => {
  mocks.complete.mockResolvedValue({
    role: "assistant",
    stopReason: status,
    errorMessage: detail,
    content: [
      { type: "thinking", thinking: "reasoning" },
      { type: "text", text },
    ],
  });
  mocks.callGateway.mockResolvedValue({
    status,
    summary: detail,
    result: {
      payloads: [{ text: error ? "partial" : "complete answer" }],
      ...(text ? { meta: { error: { kind: "incomplete_turn", message: text } } } : {}),
    },
  });
  const run = runModel(`--${transport}`);
  if (error) {
    await expect(run).rejects.toThrow("exit 1");
    expect(mocks.runtime.error).toHaveBeenCalledExactlyOnceWith(error);
    expect(mocks.runtime.writeJson).not.toHaveBeenCalled();
  } else {
    await run;
    expect(mocks.runtime.error).not.toHaveBeenCalled();
    expect(mocks.runtime.writeJson).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        ok: true,
        outputs: [expect.objectContaining({ text: "complete answer" })],
      }),
      2,
    );
  }
});

for (const transport of ["local", "gateway"] as const) {
  it.each<[string, UsageLike | undefined, NormalizedUsage | undefined]>([
    ["absent", undefined, undefined],
    ["adapter-default zeros", { input: 0, output: 0, total: 0, cost: { total: 0 } }, undefined],
    [
      "reported",
      {
        input: 17,
        output: 4,
        totalTokens: 21,
        cost: { total: 0.25, totalOrigin: "provider-billed" },
      },
      { input: 17, output: 4, total: 21, cost: { total: 0.25, totalOrigin: "provider-billed" } },
    ],
    [
      "measured zeros",
      { input: 0, output: 0, totalTokens: 0, usageReport: { state: "available" } },
      { input: 0, output: 0, total: 0, usageReport: { state: "available" } },
    ],
    [
      "unavailable",
      { input: 17, usageReport: { state: "unavailable" } },
      { usageReport: { state: "unavailable" }, contextUsage: { state: "unavailable" } },
    ],
  ])(`preserves ${transport} usage observations: %s`, async (_name, usage, expected) => {
    const gatewayUsage = expected ?? usage;
    const agentMeta = { usage: gatewayUsage, lastCallUsage: gatewayUsage };
    mocks.complete.mockResolvedValue({ content: [{ type: "text", text: "OK" }], usage });
    mocks.callGateway.mockResolvedValue({
      result: { payloads: [{ text: "OK", mediaUrl: null }], meta: { agentMeta } },
    });
    await runModel(`--${transport}`);
    const json = JSON.stringify(mocks.runtime.writeJson.mock.calls[0]?.[0]);
    const envelope = JSON.parse(json);
    expect(envelope.usage).toEqual(expected);
    expect(envelope.lastCallUsage).toEqual(expected);
  });
}

it.each([
  ["unavailable", 48],
  ["complete", 0],
  ["unavailable", 0],
] as const)(
  "preserves %s Gateway billing totals of %s separately from last-call usage",
  async (costStatus, total) => {
    const usage = {
      total,
      costStatus,
      ...(total ? { input: 40, output: 8 } : {}),
      ...(costStatus === "complete" ? { cost: { total: 0 } } : {}),
    };
    const lastCallUsage = total ? { input: 7, output: 2, total: 9 } : undefined;
    mocks.callGateway.mockResolvedValue({
      result: { meta: { agentMeta: { usage, lastCallUsage } } },
    });
    await runModel("--gateway");
    expect(mocks.runtime.writeJson.mock.calls[0]?.[0]).toMatchObject({
      usage: { total, costStatus, ...(costStatus === "complete" ? { cost: { total: 0 } } : {}) },
      lastCallUsage: total ? { total: 9 } : undefined,
    });
  },
);

it("rejects --file before sending it to a text-only local model", async () =>
  withOpenClawTestState({}, async (state) => {
    const file = await state.writeText("pixel.svg", '<svg xmlns="http://www.w3.org/2000/svg"/>');
    await expect(runModel("--local", "--file", file)).rejects.toThrow("exit 1");
    expect(mocks.complete).not.toHaveBeenCalled();
    expect(mocks.runtime.error).toHaveBeenCalledExactlyOnceWith(
      'Model "openai/gpt-5.4" does not accept image input, so --file cannot be sent to it. Use an image-capable model, run openclaw infer image describe, or add --gateway to describe images for text-only models.',
    );
  }));

it.each([
  [undefined, undefined, undefined],
  ["vllm/Qwen/Qwen3-32B", "vllm", "Qwen/Qwen3-32B"],
  ["vllm/DEMO", "vllm", "DEMO"],
  ["vllm/qwen/qwen3-32b", "vllm", "qwen/qwen3-32b"],
  ["ollama/Team-Model", "ollama", "Team-Model"],
  ["quick", undefined, "quick"],
  ["quick@work", undefined, "quick@work"],
] as const)(
  "forwards the original model spelling to the remote agent for %s",
  async (model, expectedProvider, expectedModel) =>
    withOpenClawTestState({}, async (state) => {
      await state.writeConfig({
        agents: {
          defaults: { models: { "vllm/other": { alias: "quick" } } },
          entries: { main: {} },
        },
        gateway: { mode: "remote", remote: { url: "ws://127.0.0.1:18996" } },
      });
      mocks.callGateway.mockResolvedValue({ result: { payloads: [{ text: "ok" }] } });
      await runModel("--gateway", "--agent", "Work", ...(model ? ["--model", model] : []));
      expect(mocks.callGateway).toHaveBeenCalledTimes(1);
      const callOptions = mocks.callGateway.mock.calls[0]?.[0];
      const sentParams = callOptions?.params;
      expect(sentParams).toMatchObject({
        agentId: "work",
        sessionKey: expect.stringMatching(/^agent:work:/),
        ...(expectedModel ? { model: expectedModel } : {}),
      });
      expect(sentParams?.provider).toBe(expectedProvider);
      const isBareRemoteAlias = expectedProvider === undefined && expectedModel !== undefined;
      expect(callOptions?.caps).toEqual([
        "model-run-output",
        "session-scoped-events",
        ...(isBareRemoteAlias ? [GATEWAY_CLIENT_CAPS.MODEL_RUN_BARE_ALIAS_ONLY] : []),
      ]);
      expect(callOptions?.requiredCapabilities).toEqual(
        isBareRemoteAlias ? [GATEWAY_CLIENT_CAPS.MODEL_RUN_BARE_ALIAS_ONLY] : undefined,
      );
      expect(mocks.acquire).not.toHaveBeenCalled();
    }),
);

it("preserves the Gateway-resolved requested account hash for bare remote aliases", async () =>
  withOpenClawTestState({}, async (state) => {
    await state.writeConfig({
      agents: { entries: { main: {} } },
      gateway: { mode: "remote", remote: { url: "ws://127.0.0.1:18996" } },
    });
    const requestedHash = redactIdentifier("vllm:primary");
    const answeringHash = redactIdentifier("vllm:backup");
    mocks.callGateway.mockResolvedValue({
      result: {
        payloads: [{ text: "ok" }],
        meta: {
          agentMeta: {
            provider: "vllm",
            model: "demo",
            requestedAuthProfileIdHash: requestedHash,
            authProfileIdHash: answeringHash,
          },
        },
      },
    });
    await runModel("--gateway", "--agent", "work", "--model", "quick");
    expect(mocks.runtime.writeJson).toHaveBeenCalledWith(
      expect.objectContaining({
        ok: true,
        requestedAuthProfileIdHash: requestedHash,
        authProfileIdHash: answeringHash,
      }),
      2,
    );
  }));

it("still rejects unknown agents on an implicit local Gateway", async () =>
  withOpenClawTestState({ env: { OPENCLAW_GATEWAY_URL: undefined } }, async (state) => {
    await state.writeConfig({ agents: { entries: { main: {} } }, gateway: { mode: "local" } });
    await expect(runModel("--gateway", "--agent", "work")).rejects.toThrow("exit 1");
    expect(mocks.runtime.error).toHaveBeenCalledWith(
      expect.stringContaining('Unknown agent id "work"'),
    );
    expect(mocks.callGateway).not.toHaveBeenCalled();
  }));

it("rejects an invalid remote agent selector before sending a request", async () =>
  withOpenClawTestState({}, async (state) => {
    await state.writeConfig({
      gateway: { mode: "remote", remote: { url: "ws://127.0.0.1:18996" } },
    });
    await expect(runModel("--gateway", "--agent", "bad/selector")).rejects.toThrow(
      /Invalid --agent/,
    );
    expect(mocks.callGateway).not.toHaveBeenCalled();
  }));

const haikuAliasConfig = {
  agents: { defaults: { models: { "anthropic/claude-haiku-4-5": { alias: "haiku" } } } },
};

it("resolves a configured model alias for local --model runs", async () => {
  vi.mocked(resolveLocalCapabilityRuntimeConfig).mockResolvedValueOnce(haikuAliasConfig);
  mocks.complete.mockResolvedValue({ content: [{ type: "text", text: "ok" }] });
  await runModel("--local", "--model", "haiku");
  expect(mocks.acquire.mock.calls[0]?.[0]).toMatchObject({
    modelRef: "anthropic/claude-haiku-4-5",
  });
});

it("resolves a configured model alias for Gateway --model runs", async () =>
  withOpenClawTestState({}, async (state) => {
    await state.writeConfig(haikuAliasConfig);
    mocks.callGateway.mockResolvedValue({ result: { payloads: [{ text: "ok" }] } });
    await runModel("--gateway", "--model", "haiku");
    expect(mocks.callGateway.mock.calls[0]?.[0]?.params).toMatchObject({
      provider: "anthropic",
      model: "claude-haiku-4-5",
    });
  }));

it.each([
  ["quick", "claude-haiku-4-5@home"],
  ["quick@work", "claude-haiku-4-5@work"],
  ["dated@work", "claude-opus-4-6@20260101@work"],
])("sends alias %s with one auth profile", async (alias, model) =>
  withOpenClawTestState({}, async (state) => {
    await state.writeConfig({
      agents: {
        defaults: {
          models: {
            "anthropic/claude-haiku-4-5@home": { alias: "quick" },
            "anthropic/claude-opus-4-6@20260101": { alias: "dated" },
          },
        },
      },
    });
    mocks.callGateway.mockResolvedValue({ result: { payloads: [{ text: "ok" }] } });
    await runModel("--gateway", "--model", alias);
    expect(mocks.callGateway.mock.calls[0]?.[0]?.params).toMatchObject({
      provider: "anthropic",
      model,
    });
  }),
);

it("still rejects a bare --model that is not a configured alias", async () => {
  vi.mocked(resolveLocalCapabilityRuntimeConfig).mockResolvedValueOnce(haikuAliasConfig);
  await expect(runModel("--local", "--model", "sonnet")).rejects.toThrow(
    "Model overrides must use the form <provider/model>.",
  );
  expect(mocks.acquire).not.toHaveBeenCalled();
});
