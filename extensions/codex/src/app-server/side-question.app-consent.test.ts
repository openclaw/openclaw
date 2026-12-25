import "./side-question.test-support.js";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "openclaw/plugin-sdk/runtime-config-snapshot";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { codexAppInventoryResponse } from "./app-inventory.test-helpers.js";
import { appInfo, pluginInstalled } from "./plugin-inventory.test-helpers.js";
import type { CodexAppServerRequestParams } from "./protocol.js";

const {
  createFakeClient,
  getSharedCodexAppServerClientMock,
  readCodexAppServerBindingMock,
  runCodexAppServerSideQuestion,
  sideParams,
  useSideQuestionTestSetup,
} = await import("./side-question.test-support.js");

beforeEach(() => setRuntimeConfigSnapshot({}));
afterEach(() => clearRuntimeConfigSnapshot());

describe("Codex side-question app consent", () => {
  useSideQuestionTestSetup();

  it.each([
    {
      name: "yolo mode",
      appsEnabled: true,
      appServer: { mode: "yolo" as const },
      expectedApprovalPolicy: {
        granular: {
          mcp_elicitations: true,
          rules: false,
          sandbox_approval: false,
          request_permissions: false,
          skill_approval: false,
        },
      },
    },
    {
      name: "on-request policy",
      appsEnabled: true,
      appServer: { approvalPolicy: "on-request" as const },
      expectedApprovalPolicy: "on-request",
    },
    {
      name: "yolo mode after app policy is removed",
      appsEnabled: false,
      appServer: { mode: "yolo" as const },
      expectedApprovalPolicy: "never",
    },
  ])("uses the current app consent policy with $name", async (testCase) => {
    const client = createFakeClient();
    const baseRequest = client.request.getMockImplementation()!;
    client.request.mockImplementation(async (method, params) => {
      if (method === "config/read") {
        return { config: {}, layers: [] };
      }
      if (method === "plugin/installed") {
        return pluginInstalled([]);
      }
      if (method === "app/installed") {
        return codexAppInventoryResponse("app/installed", [appInfo("calendar", true)]);
      }
      if (method === "app/read") {
        return codexAppInventoryResponse(
          "app/read",
          [appInfo("calendar", true)],
          params as CodexAppServerRequestParams<"app/read">,
        );
      }
      return baseRequest(method, params);
    });
    getSharedCodexAppServerClientMock.mockResolvedValue(client);
    readCodexAppServerBindingMock.mockReturnValue({
      ...readCodexAppServerBindingMock(),
      pluginAppPolicyContext: {
        fingerprint: "native-app-consent",
        apps: {
          calendar: {
            source: "account",
            appName: "Calendar",
            allowDestructiveActions: true,
            destructiveApprovalMode: "auto",
            mcpServerNames: [],
          },
        },
        pluginAppIds: {},
      },
    });

    await expect(
      runCodexAppServerSideQuestion(sideParams(), {
        pluginConfig: {
          appServer: testCase.appServer,
          ...(testCase.appsEnabled
            ? { codexPlugins: { enabled: true, allow_all_plugins: true } }
            : {}),
        },
      }),
    ).resolves.toEqual({ text: "Side answer." });

    const fork = client.request.mock.calls.find(([method]) => method === "thread/fork")?.[1];
    expect(fork).toMatchObject({
      config: { apps: { calendar: { enabled: testCase.appsEnabled } } },
      approvalPolicy: testCase.expectedApprovalPolicy,
    });
    const turn = client.request.mock.calls.find(([method]) => method === "turn/start")?.[1];
    expect(turn).toMatchObject({
      approvalPolicy: testCase.expectedApprovalPolicy,
    });
  });
});
