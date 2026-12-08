import { text } from "node:stream/consumers";
import { expectDefined } from "@openclaw/normalization-core";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import type { ProviderPlugin, ProviderRuntimeModel } from "openclaw/plugin-sdk/plugin-entry";
import { createTestPluginApi } from "openclaw/plugin-sdk/plugin-test-api";
import { createPluginRuntimeMock } from "openclaw/plugin-sdk/plugin-test-runtime";
import { withServer } from "openclaw/plugin-sdk/test-env";
import { expect, it, vi } from "vitest";
import plugin from "./index.js";
import { createModel } from "./model.test-support.js";

it.each([
  "authored override",
  "provider over default",
  "shared endpoint",
  "cloud model override",
  "cloud provider proxy",
] as const)("routes native chat: %s", async (route) => {
  const cloud = route === "cloud model override" || route === "cloud provider proxy";
  const override = route === "authored override" || route === "cloud model override";
  const authored = override || route === "shared endpoint";
  const expectedThink = route === "cloud model override" ? "high" : cloud ? "max" : undefined;
  await withServer(
    (_req, res) => {
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "model not found" }));
    },
    (wrongUrl) =>
      withServer(
        (req, res) => {
          void text(req)
            .then((body) => {
              const payload = JSON.parse(body);
              if (expectedThink && payload.think !== expectedThink) {
                res.writeHead(400, { "content-type": "application/json" });
                res.end(JSON.stringify({ error: "unsupported think value" }));
                return;
              }
              res.writeHead(200, { "content-type": "application/x-ndjson" });
              res.end(
                JSON.stringify({
                  model: payload.model,
                  message: { role: "assistant", content: "Right server" },
                  done: true,
                  done_reason: "stop",
                }) + "\n",
              );
            })
            .catch((error: unknown) => {
              res.destroy(error instanceof Error ? error : new Error(String(error)));
            });
        },
        async (rightUrl) => {
          for (const thinking of cloud ? ["configured", "runtime"] : ["none"]) {
            const providers: ProviderPlugin[] = [];
            const runtime = createPluginRuntimeMock();
            vi.mocked(runtime.llm.acquireLocalService).mockResolvedValue(undefined);
            plugin.register(
              createTestPluginApi({ runtime, registerProvider: (p) => providers.push(p) }),
            );
            const providerId = cloud ? "ollama-cloud" : "ollama";
            const provider = expectDefined(
              providers.find((p) => p.id === providerId),
              "Ollama provider",
            );
            const definition = {
              ...createModel(cloud ? "glm-5.2:cloud" : "qwen3:8b", "Routing model", {
                reasoning: cloud,
              }),
              ...(thinking === "configured" ? { params: { thinking: "max" } } : {}),
            };
            const model: ProviderRuntimeModel = {
              ...definition,
              api: "ollama",
              provider: providerId,
              baseUrl: authored ? rightUrl : wrongUrl,
            };
            const config: OpenClawConfig = {
              models: {
                providers: {
                  [providerId]: {
                    api: "ollama",
                    baseUrl: override ? wrongUrl : rightUrl,
                    models: [{ ...definition, ...(authored ? { baseUrl: rightUrl } : {}) }],
                  },
                },
              },
            };
            const context = { provider: providerId, modelId: model.id, model, config };
            const native = expectDefined(provider.createStreamFn?.(context), "native stream");
            const streamFn =
              thinking === "runtime"
                ? expectDefined(
                    provider.wrapStreamFn?.({ ...context, streamFn: native, thinkingLevel: "max" }),
                    "wrapped stream",
                  )
                : native;
            const result = await (await streamFn(model, { messages: [] }, {})).result();
            expect(result, thinking).toMatchObject({
              stopReason: "stop",
              content: [{ type: "text", text: "Right server" }],
            });
            if (override) {
              expect(vi.mocked(runtime.llm.acquireLocalService)).not.toHaveBeenCalled();
            } else {
              expect(vi.mocked(runtime.llm.acquireLocalService)).toHaveBeenCalledOnce();
            }
          }
        },
      ),
  );
});
