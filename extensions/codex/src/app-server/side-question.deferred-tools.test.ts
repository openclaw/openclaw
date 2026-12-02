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
  isCodexModelListedForCodeModeMock,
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
  "preserves an unlisted side fork's tools when parent deferred state is %s",
  async (dynamicToolsContainDeferred) => {
    const client = createFakeClient();
    getSharedCodexAppServerClientMock.mockResolvedValue(client);
    isCodexModelListedForCodeModeMock.mockResolvedValue(false);
    isCodexAppServerNativeAuthProfileMock.mockReturnValue(false);
    readCodexAppServerBindingMock.mockReturnValue({
      threadId: "parent-thread",
      cwd: "/tmp/workspace",
      model: "glm-5.3",
      modelProvider: "openai",
      ...(dynamicToolsContainDeferred === undefined ? {} : { dynamicToolsContainDeferred }),
    });
    const params = sideParams({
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

    await expect(runCodexAppServerSideQuestion(params)).resolves.toEqual({ text: "Side answer." });
    const fork = client.request.mock.calls.find(([method]) => method === "thread/fork")?.[1];
    expect(fork).toMatchObject({
      model: "glm-5.3",
      config: {
        "features.code_mode": dynamicToolsContainDeferred === true ? true : { enabled: false },
        "features.shell_tool": true,
      },
    });
    expect(isCodexModelListedForCodeModeMock).toHaveBeenCalledTimes(
      dynamicToolsContainDeferred === true ? 0 : 1,
    );
  },
);
