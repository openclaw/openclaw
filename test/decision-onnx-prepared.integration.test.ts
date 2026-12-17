import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, expect, it, vi } from "vitest";
import * as harness from "../src/agents/decision-inference.test-support.js";
import { isRecordedModelFallbackStop } from "../src/agents/model-fallback-stop.js";
import * as builtIn from "../src/agents/model-profiles/built-in.js";
import { withPreparedModelInference } from "../src/agents/prepared-model-inference.js";
import type { OpenClawConfig } from "../src/config/types.openclaw.js";
import { withEnvAsync } from "../src/test-utils/env.js";
import { VERSION } from "../src/version.js";
import { useAutoCleanupTempDirTracker } from "./helpers/temp-dir.js";

const traceKey = Symbol.for("openclaw.test.onnx-prepared-decisions");
const roots = useAutoCleanupTempDirTracker((cleanup) =>
  afterEach(async () => {
    await harness.resetDecisionTestRuntime(traceKey);
    syncBuiltinESMExports();
    cleanup();
  }),
);
const modelId = "gliclass-instruct-edge-v1.0";

function writeNativeFixture(modelDir: string) {
  const directory = path.join(modelDir, modelId);
  fs.mkdirSync(directory, { recursive: true });
  const graph = Buffer.from(
    "CAgSDW9wZW5jbGF3LXRlc3Q6hgIKNQoJaW5wdXRfaWRzCglwb3NpdGlvbnMSCHNlbGVjdGVkIgZHYXRoZXIqCwoEYXhpcxgBoAECCiMKCHNlbGVjdGVkEgZsb2dpdHMiBENhc3QqCQoCdG8YAaABAhIcZGVjaXNpb24tbGFiZWwtdG9rZW4tZml4dHVyZSohCAIQB0IJcG9zaXRpb25zShABAAAAAAAAAAMAAAAAAAAAWiMKCWlucHV0X2lkcxIWChQIBxIQCgIIAQoKEghzZXF1ZW5jZVooCg5hdHRlbnRpb25fbWFzaxIWChQIBxIQCgIIAQoKEghzZXF1ZW5jZWIYCgZsb2dpdHMSDgoMCAESCAoCCAEKAggCQgQKABAN",
    "base64",
  );
  const tokenizer = Buffer.from(
    JSON.stringify({
      model: {
        type: "WordLevel",
        vocab: { "[UNK]": 0, "<<LABEL>>": 1, "<<SEP>>": 2, low: 3, high: 4, world: 5 },
        unk_token: "[UNK]",
      },
      added_tokens: [
        { id: 1, content: "<<LABEL>>", normalized: false, special: true },
        { id: 2, content: "<<SEP>>", normalized: false, special: true },
      ],
      decoder: null,
      normalizer: null,
      post_processor: null,
      pre_tokenizer: { type: "Whitespace" },
    }),
  );
  const files = [
    ["model.onnx", graph],
    ["tokenizer.json", tokenizer],
  ] as const;
  for (const [name, bytes] of files) {
    fs.writeFileSync(path.join(directory, name), bytes);
  }
  fs.writeFileSync(
    path.join(directory, "model.json"),
    JSON.stringify({
      modelId,
      sourceRevision: "727be8a417f6a7718e591b025e07054c146d8139",
      files: files.map(([name, bytes]) => ({
        name,
        size: bytes.length,
        sha256: createHash("sha256").update(bytes).digest("hex"),
      })),
    }),
  );
}

it("runs the registered native ONNX worker and joins cancellation before replacement", async () => {
  const root = roots.make("onnx-prepared-integration-");
  const modelDir = path.join(root, "models");
  writeNativeFixture(modelDir);
  const { consumerRoot, trace } = harness.createDecisionConsumer(
    root,
    "decision-consumer",
    traceKey,
  );
  const cfg: OpenClawConfig = {
    diagnostics: { enabled: true },
    agents: {
      defaults: { decisionModel: `onnx/${modelId}`, workspace: path.join(root, "workspace") },
    },
    plugins: {
      load: {
        paths: [fileURLToPath(new URL("../extensions/onnx", import.meta.url)), consumerRoot],
      },
      slots: { memory: "none" },
      entries: {
        onnx: { enabled: true, config: { modelDir, threads: 1, maxLoadedModels: 1 } },
        "decision-consumer": { enabled: true },
      },
    },
  };
  const spawned = vi.spyOn(childProcess, "spawn");
  const spawnedWorkers = () =>
    spawned.mock.results.flatMap((result) =>
      result.type === "return" &&
      result.value.spawnargs.some((arg) => arg.includes("inference.worker"))
        ? [result.value]
        : [],
    );
  syncBuiltinESMExports();
  const env = harness.decisionEnv(root, { OPENCLAW_COMPATIBILITY_HOST_VERSION: VERSION });
  await withEnvAsync(env, async () => {
    const registry = await harness.activateDecisionRegistry(cfg, {
      env,
      preferBuiltPluginArtifacts: false,
      pluginSdkResolution: "src",
    });
    expect(registry.decisionProviders.map(({ host }) => host.provider.id)).toContain("onnx");
    const runtime = trace.runtime;
    assert(runtime);
    await using prepared = await harness.prepareDecisionRuntime(cfg, "onnx", modelId);
    expect(prepared.snapshot.isCurrent()).toBe(true);
    await withPreparedModelInference(
      { cfg, signal: new AbortController().signal },
      { provider: "onnx", modelId },
      async ({ preparedModelRuntime }) => {
        expect(preparedModelRuntime.pluginRegistry).toBe(prepared.snapshot.pluginRegistry);
      },
    );
    const usage = harness.trackDecisionUsage();
    const questions = {
      route: { type: "choice" as const, criteria: { first: "high", second: "low" } },
    };
    const batch = { state: { type: "text" as const, text: "world" }, questions };
    // Check refusal before the first successful call. Reuse of a warm worker would
    // otherwise hide an unwanted dispatch from the process count.
    const profileModel = { provider: "onnx", modelId };
    const resolve = vi.spyOn(builtIn, "resolveBuiltInModelProfile");
    const rejectUnsupported = async () => {
      for (const reasoning of ["on", "off"] as const) {
        resolve.mockImplementationOnce(harness.decisionProfiles({ reasoning }, profileModel));
        const pending = runtime.evaluateV2(batch, harness.decisionOptions());
        await expect(pending).rejects.toThrow(
          `does not support model profile fixture/decision reasoning "${reasoning}"`,
        );
        await expect(pending).rejects.toSatisfy(isRecordedModelFallbackStop);
      }
    };
    await rejectUnsupported();
    expect(spawnedWorkers()).toHaveLength(0);
    expect(usage).toHaveLength(0);
    const first = await runtime.evaluateV2(batch, harness.decisionOptions());
    expect(first.status, JSON.stringify(first)).toBe("ok");
    assert(first.status === "ok");
    const answer = first.result.answers.route;
    assert(answer?.type === "choice");
    expect(answer.choice).toBe("first");
    expect(answer.probabilities?.first).toBeCloseTo(1 / (1 + Math.exp(-1)), 6);
    expect(first.result.usage).toEqual({ inputTokens: 6 });
    expect(first.result.model).toBe(modelId);
    const reversed = await runtime.evaluate(
      {
        state: "world",
        questions: {
          route: { type: "choice", criteria: { first: "low", second: "high" } },
        },
      },
      harness.decisionOptions(),
    );
    assert(reversed.status === "ok");
    expect(reversed.result.answers.route).toMatchObject({ type: "choice", choice: "second" });
    expect(reversed.result.usage).toEqual({ inputTokens: 6 });
    expect(usage).toHaveLength(2);
    expect(spawnedWorkers()).toHaveLength(1);
    const child = spawnedWorkers()[0];
    assert(child);
    let closed = false;
    child.once("close", () => {
      closed = true;
    });
    const controller = new AbortController();
    const originalSend = child.send.bind(child);
    let dispatched = false;
    child.send = new Proxy(originalSend, {
      apply(target, thisArg, args) {
        const sent = Reflect.apply(target, thisArg, args);
        const message: unknown = args[0];
        if (
          message &&
          typeof message === "object" &&
          "kind" in message &&
          message.kind === "classify"
        ) {
          dispatched = true;
          controller.abort(new Error("synthetic native cancellation"));
        }
        return sent;
      },
    });
    try {
      await expect(
        runtime.evaluateV2(batch, harness.decisionOptions({ signal: controller.signal })),
      ).rejects.toThrow("synthetic native cancellation");
      expect(dispatched).toBe(true);
      expect(closed).toBe(true);
      expect(usage).toHaveLength(2);
      expect(registry.decisionProviders[0]?.host.inspect(cfg).activeRequests).toBe(0);
    } finally {
      child.send = originalSend;
    }
    const replacement = await runtime.evaluateV2(batch, harness.decisionOptions());
    expect(replacement).toMatchObject({
      status: "ok",
      result: { answers: { route: { choice: "first" } }, usage: { inputTokens: 6 } },
    });
    expect(spawnedWorkers()).toHaveLength(2);
    expect(usage).toHaveLength(3);
    const warm = spawnedWorkers()[1];
    assert(warm);
    const send = vi.spyOn(warm, "send");
    const classifications = () =>
      send.mock.calls.filter(
        ([message]) =>
          message &&
          typeof message === "object" &&
          "kind" in message &&
          message.kind === "classify",
      );
    await rejectUnsupported();
    expect(classifications()).toHaveLength(0);
    expect(usage).toHaveLength(3);
    resolve.mockImplementationOnce(harness.decisionProfiles({ reasoning: "auto" }, profileModel));
    expect(await runtime.evaluateV2(batch, harness.decisionOptions())).toEqual(first);
    expect(resolve.mock.results.at(-1)?.value).toMatchObject({
      behavior: { reasoning: "auto" },
      origins: {
        "/behavior/decision/reasoning": { profileId: "fixture/defaults", inherited: true },
      },
    });
    resolve.mockImplementationOnce(harness.decisionProfiles({ reasoning: "on" }, profileModel));
    const explicit = await runtime.evaluateV2(
      batch,
      harness.decisionOptions({ reasoning: "auto" }),
    );
    expect(explicit).toEqual(first);
    expect(resolve.mock.results.at(-1)?.value).toMatchObject({ behavior: { reasoning: "on" } });
    expect(spawnedWorkers()).toHaveLength(2);
    expect(usage).toHaveLength(5);
    expect(classifications()).toHaveLength(2);
    expect(registry.decisionProviders[0]?.host.inspect(cfg).activeRequests).toBe(0);
  });
}, 30_000);
