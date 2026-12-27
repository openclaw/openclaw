import fs from "node:fs";
import type { ServerResponse } from "node:http";
import path from "node:path";
import { getAiTransportHost } from "@openclaw/ai";
import { expect, it, vi } from "vitest";
import { awaitGateBeforeSettlement, createDeferred } from "../../test/helpers/promise.js";
import { resetPluginLoaderTestStateForTest } from "../plugins/loader.test-fixtures.js";
import { clearPluginMetadataLifecycleCaches } from "../plugins/plugin-metadata-lifecycle.js";
import {
  createColdPluginFixture,
  createColdPluginHermeticEnv,
} from "../plugins/test-helpers/cold-plugin-fixtures.js";
import { createSyncSuiteTempRootTracker } from "../plugins/test-helpers/fs-fixtures.js";
import { AsyncWorkScope } from "../shared/async-work-scope.js";
import { withEnvAsync } from "../test-utils/env.js";
import { clearRuntimeAuthProfileStoreSnapshots } from "./auth-profiles/runtime-snapshots.js";
import * as modelResolution from "./embedded-agent-runner/model.js";
import { input, preparedModel } from "./exec-auto-review.test-support.js";
import { createModelExecAutoReviewer } from "./exec-auto-reviewer.js";
import { resetPreparedModelRuntimeSnapshotsForTest } from "./prepared-model-runtime.test-support.js";
import { ModelRegistry } from "./sessions/model-registry.js";
import * as completionRuntime from "./simple-completion-runtime.js";
import {
  completionChunk,
  completionConfig,
  completionModel,
  completionModelDefinition,
  startCompletionServer,
} from "./simple-completion.test-support.js";

it.for(["late-preparation", "callback-tail", "cancel-tail"] as const)(
  "retains the exec reviewer model through %s",
  async (mode, testContext) => {
    if (mode === "cancel-tail" && process.versions.bun) {
      testContext.skip();
    }
    const timesOut = mode === "late-preparation" || mode === "callback-tail";
    const roots = createSyncSuiteTempRootTracker("exec-reviewer-resources");
    const root = fs.realpathSync(roots.makeTempDir());
    fs.mkdirSync(path.join(root, "provider"));
    const fixture = createColdPluginFixture({
      rootDir: path.join(root, "provider"),
      pluginId: "reviewer-fixture",
      providerId: "reviewer-provider",
    });
    fs.writeFileSync(
      fixture.runtimeSource,
      `module.exports = { id: "reviewer-fixture", register(api) { api.registerProvider({ id: "reviewer-provider", label: "Reviewer fixture", auth: [] }); } };`,
    );
    const arrived = createDeferred();
    const heldWorkStarted = createDeferred();
    const finishWork = createDeferred();
    const requests: ServerResponse[] = [];
    const finish = (response: ServerResponse) => {
      if (response.destroyed || response.writableEnded) {
        return;
      }
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.end(
        completionChunk(
          JSON.stringify({ decision: "ask", risk: "low", rationale: "fixture" }),
          "reviewer",
        ),
      );
    };
    const server = await startCompletionServer((_request, response) => {
      requests.push(response);
      arrived.resolve();
    });
    const cfg = completionConfig(
      fixture.providerId,
      {
        api: "openai-completions",
        apiKey: "fixture-only",
        baseUrl: server.baseUrl,
        models: [completionModelDefinition({ id: "reviewer", name: "Reviewer" })],
      },
      {
        agents: { defaults: { workspace: root, model: `${fixture.providerId}/reviewer` } },
        plugins: {
          load: { paths: [fixture.rootDir] },
          slots: { memory: "none" },
          entries: { [fixture.pluginId]: { enabled: true } },
        },
      },
    );
    try {
      await withEnvAsync(
        {
          ...createColdPluginHermeticEnv(root, { bundledPluginsDir: roots.makeTempDir() }),
          OPENCLAW_DISABLE_BUNDLED_PLUGINS: "1",
          OPENCLAW_STATE_DIR: path.join(root, "state"),
        },
        async () => {
          const parent = new AsyncWorkScope();
          const create = vi.spyOn(ModelRegistry, "fromCapturedSources");
          const realResolve = modelResolution.resolveModelAsync;
          const resolver = vi.spyOn(modelResolution, "resolveModelAsync");
          let transportSpy: { mockRestore(): void } | undefined;
          let fetchSpy: { mockRestore(): void } | undefined;
          let first: Promise<unknown> | undefined;
          let drain: Promise<void> | undefined;
          let drained = false;
          if (mode === "late-preparation") {
            resolver.mockImplementationOnce(async (...args) => {
              const prepared = await realResolve(...args);
              heldWorkStarted.resolve();
              await finishWork.promise;
              return prepared;
            });
          }
          if (mode === "callback-tail" || mode === "cancel-tail") {
            const { configureAiTransportRuntimeHost } =
              await import("./ai-transport-runtime-host.js");
            configureAiTransportRuntimeHost();
            const host = getAiTransportHost().plugin;
            const wrap = host.wrapSimpleCompletionStream;
            transportSpy = vi
              .spyOn(host, "wrapSimpleCompletionStream")
              .mockImplementation((params) => {
                const stream = wrap(params) ?? params.context.streamFn;
                return (model, context, options) =>
                  stream(model, context, {
                    ...options,
                    onResponse: async (response, responseModel) => {
                      await options?.onResponse?.(response, responseModel);
                      if (mode === "cancel-tail") {
                        throw new Error("fixture callback failure");
                      }
                      heldWorkStarted.resolve();
                      await finishWork.promise;
                    },
                  });
              });
          }
          if (mode === "cancel-tail") {
            const realFetch = globalThis.fetch;
            fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (...args) => {
              const response = await realFetch(...args);
              if (!response.url.startsWith(`${server.origin}/`)) {
                return response;
              }
              const reader = response.body?.getReader();
              if (!reader) {
                throw new Error("Fixture response has no body");
              }
              return new Response(
                new ReadableStream<Uint8Array>({
                  async pull(controller) {
                    const { value, done } = await reader.read();
                    if (done) {
                      controller.close();
                    } else {
                      controller.enqueue(value);
                    }
                  },
                  async cancel(reason) {
                    heldWorkStarted.resolve();
                    try {
                      await finishWork.promise;
                    } finally {
                      await reader.cancel(reason);
                    }
                  },
                }),
                { status: response.status, headers: response.headers },
              );
            });
          }
          const acquire = async () => {
            const prepared = await completionRuntime.acquireSimpleCompletionModelForAgent({
              cfg,
              agentId: "main",
              allowMissingApiKeyModes: ["aws-sdk"],
            });
            if ("error" in prepared) {
              throw new Error("Fixture preparation failed");
            }
            return prepared;
          };
          try {
            const reviewer = createModelExecAutoReviewer({
              cfg,
              agentId: "main",
              reviewer: { timeoutMs: 5000 },
            });
            if (timesOut) {
              vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
            }
            first = parent.track(() => reviewer(input));
            const started = mode === "late-preparation" ? heldWorkStarted.promise : arrived.promise;
            await awaitGateBeforeSettlement(
              started,
              first,
              "Reviewer settled before fixture boundary",
            );
            const builds = create.mock.calls.length;
            expect(builds).toBeGreaterThan(0);
            if (mode === "callback-tail" || mode === "cancel-tail") {
              finish(requests[0]!);
              await heldWorkStarted.promise;
            }
            {
              if (timesOut) {
                await vi.advanceTimersByTimeAsync(5000);
              }
              const decision = await first;
              if (timesOut) {
                vi.useRealTimers();
              }
              expect(decision).toMatchObject({
                decision: "ask",
                rationale:
                  mode === "cancel-tail"
                    ? "exec reviewer completion failed: fixture callback failure"
                    : "exec reviewer timed out after 5000ms",
              });
              drain = parent.drain().then(() => {
                drained = true;
              });
            }
            const second = await acquire();
            try {
              expect(create.mock.calls.length).toBe(builds);
              expect(drained).toBe(false);
            } finally {
              await second[Symbol.asyncDispose]();
            }
            finishWork.resolve();
            await first;
            await parent.drain();
            await drain;
            if (mode === "late-preparation") {
              expect(requests.length).toBe(0);
            }
            const after = await acquire();
            try {
              expect(create.mock.calls.length).toBe(builds + 1);
            } finally {
              await after[Symbol.asyncDispose]();
            }
          } finally {
            if (timesOut) {
              vi.useRealTimers();
            }
            finishWork.resolve();
            requests.forEach(finish);
            await first?.catch(() => {});
            await parent.drain();
            await drain;
            transportSpy?.mockRestore();
            fetchSpy?.mockRestore();
            resolver.mockRestore();
            create.mockRestore();
            await resetPreparedModelRuntimeSnapshotsForTest();
            clearRuntimeAuthProfileStoreSnapshots();
            clearPluginMetadataLifecycleCaches();
            resetPluginLoaderTestStateForTest();
          }
        },
      );
    } finally {
      await server[Symbol.asyncDispose]();
      roots.cleanup();
    }
  },
);

it.each([
  {
    label: "primary preparation",
    model: { primary: "fixture/primary", fallbacks: ["fixture/unused"] },
  },
  {
    label: "fallback preparation with a bound auth profile",
    model: { fallbacks: ["fixture/usable@fixture:default", "fixture/unused"] },
    expectedSelection: {
      provider: "fixture",
      modelId: "usable",
      profileId: "fixture:default",
    },
  },
])(
  "disposes a prepared reviewer model when $label resolves after abort",
  async ({ model, expectedSelection }) => {
    const controller = new AbortController();
    const abortError = new Error(
      `execution cancelled during ${model.primary ? "primary" : "fallback"} preparation`,
    );
    let disposed = false;
    const dispose = vi.fn(async () => {
      await Promise.resolve();
      disposed = true;
    });
    const pending =
      createDeferred<
        Awaited<ReturnType<typeof completionRuntime.acquireSimpleCompletionModelForAgent>>
      >();
    const parent = new AsyncWorkScope();
    const prepare = vi
      .spyOn(completionRuntime, "acquireSimpleCompletionModelForAgent")
      .mockImplementation(() => pending.promise);
    const fallback = vi
      .spyOn(completionRuntime, "acquireSimpleCompletionModelWithSelection")
      .mockImplementation(() => pending.promise);
    const complete = vi.spyOn(completionRuntime, "completeWithPreparedSimpleCompletionModel");
    const acquire = model.primary ? prepare : fallback;
    const reviewer = createModelExecAutoReviewer({
      cfg: { agents: { defaults: { model } } },
      signal: controller.signal,
    });

    try {
      const result = parent.track(() => reviewer(input));
      await vi.waitFor(() => expect(acquire).toHaveBeenCalledOnce());
      if (expectedSelection) {
        expect(fallback.mock.calls[0]?.[0].bindAuthOwner).toBe(true);
        expect(fallback.mock.calls[0]?.[1]()?.selection).toEqual(expectedSelection);
      }
      controller.abort(abortError);
      await expect(result).rejects.toBe(abortError);

      const prepared = preparedModel(expectedSelection?.modelId ?? "primary");
      pending.resolve({
        ...prepared,
        model: completionModel(),
        auth: {
          apiKey: prepared.auth.apiKey,
          mode: "api-key",
          source: "fixture",
          ...(expectedSelection ? { profileId: expectedSelection.profileId } : {}),
        },
        [Symbol.asyncDispose]: dispose,
      });
      await parent.drain();

      expect(dispose).toHaveBeenCalledOnce();
      expect(disposed).toBe(true);
      expect(prepare).toHaveBeenCalledTimes(model.primary ? 1 : 0);
      expect(fallback).toHaveBeenCalledTimes(model.primary ? 0 : 1);
      expect(complete).not.toHaveBeenCalled();
    } finally {
      pending.resolve({ error: "fixture cleanup" });
      await parent.drain();
      complete.mockRestore();
      fallback.mockRestore();
      prepare.mockRestore();
    }
  },
);
