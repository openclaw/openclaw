import { text } from "node:stream/consumers";
import { resolveAudioInputApi } from "@openclaw/ai/internal/model-request-body";
import { createBoundaryAwareStreamFnForModel } from "@openclaw/ai/transports";
import { afterEach, expect, it } from "vitest";
import "../llm/ai-transport-host.js";
import { writeOpenAiResponsesText } from "../../test/helpers/openai-responses-sse.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { withServer } from "../plugin-sdk/test-helpers/http-test-server.js";
import { createOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { clearPreparedEmbeddedAgentSettings } from "./agent-project-settings.js";
import { resolveAgentDir, resolveAgentWorkspaceDir } from "./agent-scope.js";
import {
  prepareDictationRoute,
  supportsDictationAudio,
  withDictationAudio,
  withDictationRequest,
} from "./dictation-audio.js";
import { applyExtraParamsToAgent } from "./embedded-agent-runner/extra-params.js";
import { resolveModelAsync } from "./embedded-agent-runner/model.js";
import { wrapStreamFnWithProviderPromptState } from "./embedded-agent-runner/provider-prompt-state.js";
import { closeProviderTransportDispatcherPool } from "./provider-transport-dispatcher-pool.js";
import { makeConfiguredModel } from "./test-helpers/provider-model-fixture.js";

const sessionId = "warm-clawrouter-test";
afterEach(() => clearPreparedEmbeddedAgentSettings([sessionId]));
afterEach(closeProviderTransportDispatcherPool);

it("refreshes warm ClawRouter audio permission before sending on the same route", async ({
  onTestFinished,
}) => {
  const state = await createOpenClawTestState({ label: "dictation-account", scenario: "minimal" });
  onTestFinished(() => state.cleanup());
  const apiKey = "synthetic-dictation-key";
  const pinnedKey = "synthetic-pinned-key";
  const agentId = "main";
  const provider = "clawrouter";
  const id = "openai/gpt-5.5";
  const transcript = "same transcript";
  const wavBase64 = Buffer.from(
    "524946462800000057415645666d74201000000001000100401f0000803e000002001000646174610400000001000200",
    "hex",
  ).toString("base64");
  const turn = {
    provider,
    model: id,
    runId: "dictation-test",
    sessionKey: "agent:main:dictation-test",
    wavBase64,
  };
  let audio = true;
  const trace: unknown[] = [];
  await withServer(
    async (req, res) => {
      const request = `${req.method} ${req.url}`;
      const sameKey = req.headers.authorization === `Bearer ${apiKey}`;
      if (request === "GET /v1/catalog") {
        const pinned = req.headers.authorization === `Bearer ${pinnedKey}`;
        const input = (pinned ? !audio : audio) ? ["text", "audio"] : ["text"];
        trace.push({ request, sameKey, input });
        res.writeHead(200, { "content-type": "application/json" }).end(
          JSON.stringify({
            providers: [
              {
                id: "openai",
                displayName: "OpenAI",
                openaiCompatible: true,
                nativeBaseUrl: "/v1/native/openai",
                routes: [],
                models: [
                  {
                    id,
                    upstream: "gpt-5.5",
                    capabilities: ["llm.responses"],
                    input: ["text", "audio"],
                    nativeCapabilities: {
                      version: "clawrouter.native-capabilities.v1",
                      endpoints: { responses: { input } },
                    },
                  },
                ],
              },
            ],
          }),
        );
        return;
      }
      const body = await text(req);
      trace.push({
        request,
        sameKey,
        client: req.headers["x-clawrouter-client"],
        transcript: body.includes(transcript),
        wav: body.split(wavBase64).length - 1,
        audio: body.includes('"input_audio"'),
      });
      writeOpenAiResponsesText(res, { text: "ok", messageId: "msg_test", responseId: "resp_test" });
    },
    async (origin) => {
      const primary = "clawrouter:default";
      const selected = "clawrouter:selected";
      await state.writeAuthProfiles({
        version: 1,
        order: { clawrouter: [primary, selected] },
        profiles: {
          [primary]: { type: "api_key", provider, key: apiKey },
          [selected]: { type: "api_key", provider, key: pinnedKey },
        },
      });
      const cfg: OpenClawConfig = {
        agents: {
          entries: { main: { agentDir: state.agentDir(), workspace: state.workspaceDir } },
        },
        plugins: { entries: { clawrouter: { enabled: true } } },
        models: {
          providers: {
            clawrouter: {
              baseUrl: `${origin}/v1`,
              apiKey,
              api: "openai-responses",
              models: [{ ...makeConfiguredModel(), id, input: ["text", "audio"] }],
            },
          },
        },
      };
      const agentDir = resolveAgentDir(cfg, agentId);
      const workspaceDir = resolveAgentWorkspaceDir(cfg, agentId);
      expect(agentDir).toBe(state.agentDir());
      const resolve = () =>
        resolveModelAsync(provider, id, agentDir, cfg, {
          agentId,
          workspaceDir,
          skipAgentDiscovery: true,
          selectedModelStores: true,
          modelIdSource: "selected",
        });
      for (const offered of [true, false, true]) {
        const previous = audio;
        audio = offered;
        if (previous !== offered) {
          expect((await resolve()).model).toMatchObject({
            endpointCapabilities: { input: previous ? ["text", "audio"] : ["text"] },
          });
        }
        const supported = await supportsDictationAudio({
          cfg,
          agentId,
          ...turn,
          sessionEntry: { sessionId },
        });
        expect(supported).toBe(offered);
        const { model, error } = await resolve();
        if (!model) {
          throw new Error(error);
        }
        const streamFn = createBoundaryAwareStreamFnForModel(model, {
          cfg,
          agentDir,
          workspaceDir,
        });
        if (!streamFn) {
          throw new Error("Missing ClawRouter transport");
        }
        const agent = { streamFn };
        applyExtraParamsToAgent(
          agent,
          cfg,
          provider,
          id,
          undefined,
          undefined,
          agentId,
          workspaceDir,
          model,
          agentDir,
        );
        const stream = wrapStreamFnWithProviderPromptState({
          streamFn: agent.streamFn,
          state: {},
          transformPayload: async (payload) => payload,
          effectiveContextTokenBudget: 16000,
        });
        const send = async () => {
          const result = await (
            await withDictationRequest(turn, model, transcript, () =>
              stream(
                model,
                { messages: [{ role: "user", content: transcript, timestamp: 1 }] },
                { apiKey },
              ),
            )
          ).result();
          expect(result.errorMessage).toBeUndefined();
        };
        if (supported) {
          await withDictationAudio(turn, async (delivery) => {
            await prepareDictationRoute(
              { ...turn, model, config: cfg },
              agentId,
              resolveAudioInputApi(streamFn, model),
              undefined,
            );
            await send();
            expect(delivery.confirmed).toBe(true);
          });
        } else {
          await send();
        }
        expect(trace.slice(-2)).toEqual([
          {
            request: "GET /v1/catalog",
            sameKey: true,
            input: offered ? ["text", "audio"] : ["text"],
          },
          {
            request: "POST /v1/responses",
            sameKey: true,
            client: "openclaw",
            transcript: true,
            wav: Number(offered),
            audio: offered,
          },
        ]);
      }
      expect(trace).toHaveLength(6);
      for (const available of [false, true]) {
        audio = available;
        const check = (authProfileOverride?: string) =>
          supportsDictationAudio({
            cfg,
            agentId,
            ...turn,
            sessionEntry: { sessionId, authProfileOverride, authProfileOverrideSource: "user" },
          });
        expect(await check()).toBe(available);
        expect(await check(selected)).toBe(!available);
        expect(trace.slice(-2)).toMatchObject([
          { request: "GET /v1/catalog", sameKey: true },
          { request: "GET /v1/catalog", sameKey: false },
        ]);
      }
    },
  );
}, 60000);
