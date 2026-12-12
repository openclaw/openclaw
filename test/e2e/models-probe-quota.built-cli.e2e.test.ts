import { expect, it } from "vitest";
import { readRequestText, respondJson } from "../helpers/gateway-integration-fixtures.js";
import {
  createOpenAiResponsesModelConfig,
  startOpenAiResponsesModelServer,
} from "../helpers/openai-responses-model-fixture.js";
import { writeOpenAiResponsesText } from "../helpers/openai-responses-sse.js";
import { createOpenClawTestInstance } from "../helpers/openclaw-test-instance.js";

it(
  "distinguishes an exhausted balance from throttling in the model probe",
  { timeout: 90_000 },
  async ({ onTestFinished }) => {
    let errorCode: string | undefined;
    const model = await startOpenAiResponsesModelServer({
      modelId: "current",
      bindError: "quota fixture did not bind",
      async onRequest(request, response) {
        await readRequestText(request);
        if (errorCode) {
          respondJson(
            response,
            { error: { code: errorCode, message: "Request quota exceeded." } },
            429,
          );
        } else {
          writeOpenAiResponsesText(response, {
            text: "OK",
            messageId: "msg_ok",
            responseId: "resp_ok",
          });
        }
      },
    });
    onTestFinished(model.close);
    const instance = await createOpenClawTestInstance({
      name: "models-probe-quota",
      entrypoint: ["openclaw.mjs"],
      config: createOpenAiResponsesModelConfig({
        baseUrl: model.baseUrl,
        providerId: "fixture",
        modelId: "current",
        reasoning: false,
        toolProfile: "minimal",
      }),
    });
    onTestFinished(instance.cleanup);
    for (const [code, status] of [
      ["rate_limit_exceeded", "rate_limit"],
      ["insufficient_quota", "billing"],
      [undefined, "ok"],
    ] as const) {
      errorCode = code;
      const report = await instance.cli([
        "models",
        "status",
        "--probe",
        "--probe-provider",
        "fixture",
        "--json",
      ]);
      expect(report.code, report.stderr).toBe(0);
      expect(JSON.parse(report.stdout).auth.probes.results).toMatchObject([
        { provider: "fixture", status },
      ]);
    }
  },
);
