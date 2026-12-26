import "./side-question.test-support.js";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "openclaw/plugin-sdk/runtime-config-snapshot";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { codexAppInventoryResponse } from "./app-inventory.test-helpers.js";
import { CODEX_PLUGINS_MARKETPLACE_NAME } from "./config.js";
import {
  appInfo,
  appSummary,
  pluginDetail,
  pluginInstalled,
  pluginSearch,
  pluginSummary,
} from "./plugin-inventory.test-helpers.js";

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
      appServer: { approvalPolicy: "on-request" as const },
      expectedApprovalPolicy: "on-request",
    },
  ])("preserves native app consent with $name when apps are bound", async (testCase) => {
    const client = createFakeClient();
    const baseRequest = client.request.getMockImplementation()!;
    client.request.mockImplementation(async (method, params) => {
      if (method === "config/read") {
        return { config: {}, layers: [] };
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
        pluginConfig: { appServer: testCase.appServer },
      }),
    ).resolves.toEqual({ text: "Side answer." });

    const fork = client.request.mock.calls.find(([method]) => method === "thread/fork")?.[1];
    expect(fork).toMatchObject({
      approvalPolicy: testCase.expectedApprovalPolicy,
    });
  });

  it("denies account apps when the bound thread has no recorded app policy", async () => {
    const client = createFakeClient();
    getSharedCodexAppServerClientMock.mockResolvedValue(client);
    readCodexAppServerBindingMock.mockReturnValue({
      ...readCodexAppServerBindingMock(),
      pluginAppPolicyContext: undefined,
      pluginAppsFingerprint: undefined,
      pluginAppsInputFingerprint: undefined,
    });

    await expect(runCodexAppServerSideQuestion(sideParams())).resolves.toEqual({
      text: "Side answer.",
    });

    const fork = client.request.mock.calls.find(([method]) => method === "thread/fork")?.[1];
    expect(fork).toMatchObject({
      config: { "features.apps": false, apps: { _default: { enabled: false } } },
    });
  });

  it.each([
    { name: "omitted", pluginConfig: {}, appsEnabled: false },
    {
      name: "disabled",
      pluginConfig: { codexPlugins: { enabled: false, allow_all_plugins: true } },
      appsEnabled: false,
    },
    {
      name: "still opted in",
      pluginConfig: { codexPlugins: { enabled: true, allow_all_plugins: true } },
      appsEnabled: true,
    },
  ])("bounds a saved account-app grant by current policy when $name", async (testCase) => {
    const client = createFakeClient();
    const baseRequest = client.request.getMockImplementation()!;
    client.request.mockImplementation(async (method, params) => {
      if (method === "config/read") {
        return { config: {}, layers: [] };
      }
      if (method === "plugin/installed") {
        return pluginInstalled([]);
      }
      if (method === "plugin/search") {
        return pluginSearch([]);
      }
      if (method === "app/installed" || method === "app/read") {
        return codexAppInventoryResponse(method, [appInfo("calendar", true)], params as never);
      }
      return baseRequest(method, params);
    });
    getSharedCodexAppServerClientMock.mockResolvedValue(client);
    readCodexAppServerBindingMock.mockReturnValue({
      ...readCodexAppServerBindingMock(),
      pluginAppPolicyContext: {
        fingerprint: "saved-opt-in",
        apps: {
          calendar: {
            source: "account",
            appName: "Calendar",
            allowDestructiveActions: false,
            allowOpenWorld: true,
            mcpServerNames: [],
          },
        },
        pluginAppIds: {},
      },
    });

    await expect(
      runCodexAppServerSideQuestion(sideParams(), { pluginConfig: testCase.pluginConfig }),
    ).resolves.toEqual({ text: "Side answer." });

    const fork = client.request.mock.calls.find(([method]) => method === "thread/fork")?.[1];
    if (testCase.appsEnabled) {
      expect(fork).toMatchObject({ config: { apps: { calendar: { enabled: true } } } });
    } else {
      expect(fork).toMatchObject({
        config: { "features.apps": false, apps: { _default: { enabled: false } } },
      });
      expect((fork as { config?: { apps?: object } } | undefined)?.config?.apps).not.toHaveProperty(
        "calendar",
      );
    }
  });

  it.each([
    {
      name: "repointed to another plugin",
      plugin: { pluginName: "notes" },
      expectedApps: { _default: { enabled: false } },
      absentApps: ["calendar-app"],
    },
    {
      name: "tightened to deny destructive actions",
      plugin: { pluginName: "calendar", allow_destructive_actions: false },
      expectedApps: { "calendar-app": { enabled: true, destructive_enabled: false } },
      absentApps: [],
    },
  ])("rebuilds a saved plugin grant from current policy when $name", async (testCase) => {
    const client = createFakeClient();
    const baseRequest = client.request.getMockImplementation()!;
    const apps = ["calendar-app", "notes-app"];
    client.request.mockImplementation(async (method, params) => {
      if (method === "config/read") {
        return { config: {}, layers: [] };
      }
      if (method === "plugin/installed") {
        return pluginInstalled(
          ["calendar", "notes"].map((name) =>
            pluginSummary(name, { installed: true, enabled: true }),
          ),
        );
      }
      if (method === "plugin/read") {
        const name = String((params as { pluginName?: unknown }).pluginName);
        return pluginDetail(name, [appSummary(`${name}-app`)]);
      }
      if (method === "app/installed" || method === "app/read") {
        return codexAppInventoryResponse(
          method,
          apps.map((id) => appInfo(id, true)),
          params as never,
        );
      }
      return baseRequest(method, params);
    });
    getSharedCodexAppServerClientMock.mockResolvedValue(client);
    readCodexAppServerBindingMock.mockReturnValue({
      ...readCodexAppServerBindingMock(),
      pluginAppPolicyContext: {
        fingerprint: "saved-calendar",
        apps: {
          "calendar-app": {
            configKey: "work",
            marketplaceName: CODEX_PLUGINS_MARKETPLACE_NAME,
            pluginName: "calendar",
            allowDestructiveActions: true,
            allowOpenWorld: true,
            destructiveApprovalMode: "allow",
            mcpServerNames: [],
          },
        },
        pluginAppIds: { work: ["calendar-app"] },
      },
    });

    await expect(
      runCodexAppServerSideQuestion(sideParams(), {
        pluginConfig: {
          codexPlugins: {
            enabled: true,
            plugins: {
              work: { marketplaceName: CODEX_PLUGINS_MARKETPLACE_NAME, ...testCase.plugin },
            },
          },
        },
      }),
    ).resolves.toEqual({ text: "Side answer." });

    const fork = client.request.mock.calls.find(([method]) => method === "thread/fork")?.[1] as
      | { config?: { apps?: Record<string, unknown> } }
      | undefined;
    expect(fork?.config?.apps).toMatchObject(testCase.expectedApps);
    expect(fork?.config?.apps).not.toHaveProperty("notes-app");
    for (const appId of testCase.absentApps) {
      expect(fork?.config?.apps).not.toHaveProperty(appId);
    }
  });

  it.each([
    { name: "one plugin app is not ready", failInventory: false, expectedApps: ["mail-app"] },
    { name: "the current policy cannot be read", failInventory: true, expectedApps: [] },
  ])("handles a side-fork rebuild when $name", async (testCase) => {
    const client = createFakeClient();
    const baseRequest = client.request.getMockImplementation()!;
    client.request.mockImplementation(async (method, params) => {
      if (method === "config/read") {
        return { config: {}, layers: [] };
      }
      if (method === "plugin/installed") {
        if (testCase.failInventory) {
          throw new Error("inventory unavailable");
        }
        return pluginInstalled(
          ["mail", "docs"].map((name) => pluginSummary(name, { installed: true, enabled: true })),
        );
      }
      if (method === "plugin/read") {
        const name = String((params as { pluginName?: unknown }).pluginName);
        return pluginDetail(name, [appSummary(`${name}-app`)]);
      }
      if (method === "app/installed" || method === "app/read") {
        return codexAppInventoryResponse(
          method,
          [appInfo("mail-app", true), appInfo("docs-app", false)],
          params as never,
        );
      }
      return baseRequest(method, params);
    });
    getSharedCodexAppServerClientMock.mockResolvedValue(client);
    const savedApp = (configKey: string, pluginName: string) => ({
      configKey,
      marketplaceName: CODEX_PLUGINS_MARKETPLACE_NAME,
      pluginName,
      allowDestructiveActions: false,
      allowOpenWorld: true,
      destructiveApprovalMode: "deny" as const,
      mcpServerNames: [],
    });
    readCodexAppServerBindingMock.mockReturnValue({
      ...readCodexAppServerBindingMock(),
      pluginAppPolicyContext: {
        fingerprint: "saved-two",
        apps: {
          "mail-app": savedApp("mail", "mail"),
          "docs-app": savedApp("docs", "docs"),
        },
        pluginAppIds: { mail: ["mail-app"], docs: ["docs-app"] },
      },
    });

    await expect(
      runCodexAppServerSideQuestion(sideParams(), {
        pluginConfig: {
          codexPlugins: {
            enabled: true,
            plugins: {
              mail: { marketplaceName: CODEX_PLUGINS_MARKETPLACE_NAME, pluginName: "mail" },
              docs: { marketplaceName: CODEX_PLUGINS_MARKETPLACE_NAME, pluginName: "docs" },
            },
          },
        },
      }),
    ).resolves.toEqual({ text: "Side answer." });

    const fork = client.request.mock.calls.find(([method]) => method === "thread/fork")?.[1] as
      | { config?: { apps?: Record<string, { enabled?: boolean }> } }
      | undefined;
    const enabledApps = Object.entries(fork?.config?.apps ?? {})
      .filter(([id, app]) => id !== "_default" && app.enabled)
      .map(([id]) => id);
    expect(enabledApps).toEqual(testCase.expectedApps);
  });

  it("skips app discovery when the saved grant is empty", async () => {
    const client = createFakeClient();
    getSharedCodexAppServerClientMock.mockResolvedValue(client);
    readCodexAppServerBindingMock.mockReturnValue({
      ...readCodexAppServerBindingMock(),
      pluginAppPolicyContext: { fingerprint: "saved-empty", apps: {}, pluginAppIds: {} },
    });

    await expect(
      runCodexAppServerSideQuestion(sideParams(), {
        pluginConfig: { codexPlugins: { enabled: true, allow_all_plugins: true } },
      }),
    ).resolves.toEqual({ text: "Side answer." });

    const methods = client.request.mock.calls.map(([method]) => method);
    expect(methods).not.toContain("plugin/installed");
    expect(methods).not.toContain("app/installed");
    const fork = client.request.mock.calls.find(([method]) => method === "thread/fork")?.[1];
    expect(fork).toMatchObject({
      config: { "features.apps": false, apps: { _default: { enabled: false } } },
    });
  });

  it("keeps ready saved apps when another configured plugin needs setup", async () => {
    const client = createFakeClient();
    const baseRequest = client.request.getMockImplementation()!;
    client.request.mockImplementation(async (method, params) => {
      if (method === "config/read") {
        return { config: {}, layers: [] };
      }
      if (method === "plugin/installed") {
        return pluginInstalled([
          pluginSummary("files", { installed: true, enabled: true }),
          pluginSummary("tasks", { installed: false, enabled: false }),
        ]);
      }
      if (method === "plugin/read") {
        const name = String((params as { pluginName?: unknown }).pluginName);
        return pluginDetail(name, [appSummary(`${name}-app`)]);
      }
      if (method === "app/installed" || method === "app/read") {
        return codexAppInventoryResponse(method, [appInfo("files-app", true)], params as never);
      }
      return baseRequest(method, params);
    });
    getSharedCodexAppServerClientMock.mockResolvedValue(client);
    readCodexAppServerBindingMock.mockReturnValue({
      ...readCodexAppServerBindingMock(),
      pluginAppPolicyContext: {
        fingerprint: "saved-files",
        apps: {
          "files-app": {
            configKey: "files",
            marketplaceName: CODEX_PLUGINS_MARKETPLACE_NAME,
            pluginName: "files",
            allowDestructiveActions: false,
            allowOpenWorld: true,
            destructiveApprovalMode: "deny",
            mcpServerNames: [],
          },
        },
        pluginAppIds: { files: ["files-app"] },
      },
    });

    await expect(
      runCodexAppServerSideQuestion(sideParams(), {
        pluginConfig: {
          codexPlugins: {
            enabled: true,
            plugins: {
              files: { marketplaceName: CODEX_PLUGINS_MARKETPLACE_NAME, pluginName: "files" },
              tasks: { marketplaceName: CODEX_PLUGINS_MARKETPLACE_NAME, pluginName: "tasks" },
            },
          },
        },
      }),
    ).resolves.toEqual({ text: "Side answer." });

    const methods = client.request.mock.calls.map(([method]) => method);
    expect(methods).not.toContain("plugin/install");
    const fork = client.request.mock.calls.find(([method]) => method === "thread/fork")?.[1] as
      | { config?: { apps?: Record<string, { enabled?: boolean }> } }
      | undefined;
    expect(fork?.config?.apps?.["files-app"]).toMatchObject({ enabled: true });
  });
});
