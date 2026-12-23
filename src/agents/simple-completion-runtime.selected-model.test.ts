import { afterEach, expect, it, vi } from "vitest";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { resetPluginLoaderTestStateForTest } from "../plugins/loader.test-fixtures.js";
import { clearPluginMetadataLifecycleCaches } from "../plugins/plugin-metadata-lifecycle.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { runIsolatedCompletion } from "./isolated-completion.js";
import { resetPreparedModelRuntimeSnapshotsForTest } from "./prepared-model-runtime.test-support.js";
import { ModelRegistry } from "./sessions/model-registry.js";
import {
  acquireSimpleCompletionModelForAgent,
  completeWithPreparedSimpleCompletionModel,
} from "./simple-completion-runtime.js";
import {
  assertPrepared,
  completionChunk,
  completionConfig,
  completionContext,
  completionModel,
  completionModelDefinition,
  startCompletionServer,
} from "./simple-completion.test-support.js";

afterEach(async () => {
  await resetPreparedModelRuntimeSnapshotsForTest();
  clearPluginMetadataLifecycleCaches();
  resetPluginLoaderTestStateForTest();
  vi.restoreAllMocks();
});

it.each([
  { mode: "agent", api: undefined },
  { mode: "isolated", api: "openai-completions" },
] as const)(
  "normalizes initial $mode completion once without ambient runtime (API $api)",
  async ({ mode, api }) => {
    await withOpenClawTestState({ label: "selected-completion" }, async (state) => {
      const requests: string[] = [];
      const credentials: Array<string | undefined> = [];
      let concurrent = false;
      const pendingReplies: Array<() => void> = [];
      await using server = await startCompletionServer((request, response) => {
        let body = "";
        request.setEncoding("utf8");
        request.on("data", (chunk: string) => {
          body += chunk;
        });
        request.on("end", () => {
          const { model } = JSON.parse(body) as { model: string };
          requests.push(model);
          credentials.push(request.headers.authorization);
          const reply = () => {
            response.writeHead(200, { "content-type": "text/event-stream" });
            response.end(completionChunk(`materialized:${model}`, model));
          };
          if (concurrent) {
            pendingReplies.push(reply);
            if (pendingReplies.length === 2) {
              pendingReplies.forEach((send) => send());
            }
          } else {
            reply();
          }
        });
      });
      const { baseUrl } = server;
      const nativeFetch = globalThis.fetch;
      vi.spyOn(globalThis, "fetch").mockImplementation((input, init) => {
        const url = new URL(input instanceof Request ? input.url : input);
        expect(url.origin).toBe(new URL(baseUrl).origin);
        return nativeFetch(input, init);
      });
      const provider = "selected-completion";
      const models = ["middle", "final", "plain"].map((id) =>
        completionModel({
          id,
          provider,
          api: "openai-completions",
          baseUrl,
        }),
      );
      await state.writeJson("provider/openclaw.plugin.json", {
        id: provider,
        providers: [provider],
        configSchema: { type: "object", properties: {}, additionalProperties: false },
        modelIdNormalization: {
          providers: { [provider]: { aliases: { entry: "middle", middle: "final" } } },
        },
        modelCatalog: {
          discovery: { [provider]: "static" },
          providers: { [provider]: { api: "openai-completions", baseUrl, models } },
        },
      });
      const runtimePath = await state.writeText(
        "provider/index.cjs",
        `const models = ${JSON.stringify(models)};
module.exports = {
  id: ${JSON.stringify(provider)},
  register(api) {
    api.registerProvider({
      id: ${JSON.stringify(provider)}, label: "Selected completion", auth: [],
      resolveDynamicModel({ modelId }) { return models.find(model => model.id === modelId); },
    });
  },
};
`,
      );
      const cfg: OpenClawConfig = completionConfig(
        provider,
        {
          api,
          baseUrl,
          apiKey: "synthetic-fixture",
          models: mode === "agent" ? [completionModelDefinition({ id: "entry" })] : [],
        },
        {
          agents: {
            defaults: {
              workspace: state.workspaceDir,
              model: {
                primary: `${provider}/plain`,
                fallbacks: [`${provider}/entry`, `${provider}/middle`],
              },
            },
          },
          plugins: {
            allow: [provider],
            entries: { [provider]: { enabled: true } },
            load: { paths: [runtimePath] },
            slots: { memory: "none" },
          },
        },
      );
      await state.writeConfig(cfg);
      if (mode === "isolated") {
        await state.writeAuthProfiles({
          version: 1,
          profiles: {
            [`${provider}:first`]: { type: "api_key", provider, key: "synthetic-first" },
            [`${provider}:second`]: { type: "api_key", provider, key: "synthetic-second" },
          },
        });
      }
      const isolated = (model: string, authProfileId?: string) =>
        runIsolatedCompletion({
          config: cfg,
          agentId: "main",
          agentDir: state.agentDir(),
          workspaceDir: state.workspaceDir,
          provider,
          model,
          authProfileId,
          agentHarnessRuntimeOverride: "openclaw",
          systemPrompt: "Return text.",
          prompt: "Synthetic input.",
          timeoutMs: 30000,
        });

      for (const [raw, expected] of [
        ["entry", "middle"],
        ["middle", "final"],
        ["plain", "plain"],
      ] as const) {
        if (mode === "isolated") {
          expect(await isolated(raw)).toMatchObject({ text: `materialized:${expected}` });
        } else {
          const fork = vi.spyOn(ModelRegistry.prototype, "fork").mockClear();
          const acquired = await acquireSimpleCompletionModelForAgent({
            cfg,
            agentId: "main",
            modelRef: `${provider}/${raw}`,
            allowBundledStaticCatalogFallback: true,
          });
          assertPrepared(acquired);
          await using prepared = acquired;
          expect(prepared.model.id).toBe(expected);
          expect(fork.mock.lastCall?.[2]).toEqual({ provider, modelId: expected });
          const result = await completeWithPreparedSimpleCompletionModel({
            cfg,
            model: prepared.model,
            auth: prepared.auth,
            context: completionContext("Synthetic input.", 0),
            options: { maxTokens: 64 },
          });
          expect(result).toMatchObject({
            content: [{ type: "text", text: `materialized:${expected}` }],
          });
        }
      }
      expect(requests).toEqual(["middle", "final", "plain"]);
      if (mode === "isolated") {
        concurrent = true;
        const replies = await Promise.all([
          isolated("plain", `${provider}:first`),
          isolated("plain", `${provider}:second`),
        ]);
        expect(replies.map((reply) => reply.text)).toEqual([
          "materialized:plain",
          "materialized:plain",
        ]);
        expect(credentials.slice(-2)).toEqual(
          expect.arrayContaining(["Bearer synthetic-first", "Bearer synthetic-second"]),
        );
      }
    });
  },
);
