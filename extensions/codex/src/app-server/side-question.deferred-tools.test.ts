import "./side-question.test-support.js";
import { useProviderToolSchemaRuntimeForTest } from "openclaw/plugin-sdk/plugin-test-runtime";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "openclaw/plugin-sdk/runtime-config-snapshot";
import { afterAll, beforeAll, expect, it } from "vitest";
import { createCodexTestModel } from "./test-support.js";

const {
  createFakeClient,
  getSharedCodexAppServerClientMock,
  isCodexAppServerNativeAuthProfileMock,
  platformPreparedRuntimeAuth,
  readCodexAppServerBindingMock,
  runCodexAppServerSideQuestion,
  sideParams,
  useSideQuestionTestSetup,
} = await import("./side-question.test-support.js");

beforeAll(() => setRuntimeConfigSnapshot({}));
afterAll(() => clearRuntimeConfigSnapshot());
useProviderToolSchemaRuntimeForTest(["openai", "codex"]);
useSideQuestionTestSetup();

it.each([true, false, undefined])(
  "selects side-fork code mode for the opted-in endpoint with parent deferred state %s",
  async (dynamicToolsContainDeferred) => {
    const client = createFakeClient();
    const endpoint = "https://inference.example.test/v1";
    const baseRequest = client.request.getMockImplementation()!;
    client.request.mockImplementation(async (method, requestParams) => {
      if (method === "config/read") {
        return {
          config: {
            model_provider: "local",
            openai_base_url: endpoint,
            model_providers: {
              local: {
                name: "Local",
                base_url: "https://other.example.test/v1",
                wire_api: "responses",
              },
            },
          },
        };
      }
      if (method === "configRequirements/read") {
        return { requirements: null };
      }
      if (method === "account/read") {
        return { account: null, requiresOpenaiAuth: false };
      }
      return baseRequest(method, requestParams);
    });
    getSharedCodexAppServerClientMock.mockResolvedValue(client);
    isCodexAppServerNativeAuthProfileMock.mockReturnValue(false);
    readCodexAppServerBindingMock.mockReturnValue({
      threadId: "parent-thread",
      cwd: "/tmp/workspace",
      model: "glm-5.3",
      modelProvider: "openai",
      ...(dynamicToolsContainDeferred === undefined ? {} : { dynamicToolsContainDeferred }),
    });
    const params = sideParams({
      provider: "codex",
      model: "glm-5.3",
      authProfileId: undefined,
      authProfileIdSource: undefined,
      preparedRuntimeAuth: platformPreparedRuntimeAuth("platform-test-key"),
      runtimeModel: {
        ...createCodexTestModel(),
        id: "glm-5.3",
        api: "openai-responses",
        baseUrl: "https://api.openai.com/v1",
      },
    });
    params.preparedRuntimeAuth.plan.modelRoute!.modelId = params.model;

    await expect(
      runCodexAppServerSideQuestion(params, {
        pluginConfig: { appServer: { directToolEndpoints: [endpoint] } },
      }),
    ).resolves.toEqual({ text: "Side answer." });
    const fork = client.request.mock.calls.find(([method]) => method === "thread/fork")?.[1];
    expect(fork).toMatchObject({
      model: "glm-5.3",
      modelProvider: "openai",
      config: {
        "features.code_mode": dynamicToolsContainDeferred === false ? { enabled: false } : true,
        "features.shell_tool": true,
      },
    });
    expect(fork).not.toHaveProperty("dynamicTools");
    const methods = client.request.mock.calls.map(([method]) => method);
    expect(methods).not.toContain("model/list");
    expect(methods.filter((method) => method === "config/read")).toHaveLength(
      dynamicToolsContainDeferred === false ? 1 : 0,
    );
    if (dynamicToolsContainDeferred !== false) {
      expect(methods).not.toContain("account/read");
    }
  },
);
