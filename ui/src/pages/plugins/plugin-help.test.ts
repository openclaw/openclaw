/* @vitest-environment jsdom */
import { afterEach, expect, it, vi } from "vitest";
import type { GatewayBrowserClient } from "../../api/gateway.ts";
import type { ApplicationContext } from "../../app/context.ts";
import {
  createApplicationGateway,
  createApplicationGatewaySnapshot,
} from "../../test-helpers/application-context-fixtures.ts";
import { createPluginHelp } from "./plugin-help.ts";
import { createDiscoveryDetail, createPlugin, createResult } from "./plugins-page.test-support.ts";
import type { PluginSettingsField } from "./settings-editor.tsx";

const askOpenClaw = vi.hoisted(() =>
  vi.fn(async (_context: unknown, _question: string, _isCurrent?: () => boolean) => {}),
);
// mock-isolation: askOpenClaw owns session creation; plugin help only phrases the question.
vi.mock("../../app/ask-openclaw.ts", () => ({ askOpenClaw }));

function createHelp(methods = ["sessions.create"]) {
  const { gateway } = createApplicationGateway(
    createApplicationGatewaySnapshot({
      client: {} as GatewayBrowserClient,
      phase: "connected",
      hello: {
        type: "hello-ok",
        protocol: 1,
        auth: { role: "operator", scopes: ["operator.admin"] },
        features: { methods, capabilities: [] },
      },
    }),
  );
  return createPluginHelp({ gateway } as unknown as ApplicationContext);
}
const installedModel = (id: string) => ({
  connected: true,
  result: createResult(createPlugin({ id, name: id })),
  detail: { pluginId: id },
  catalogDetail: null,
});

afterEach(() => {
  askOpenClaw.mockClear();
});

it("offers help only when the Gateway can start a session", async () => {
  const help = createHelp([]);
  help.update(installedModel("workboard"));
  expect(help.available).toBe(false);
  await help.ask();
  expect(askOpenClaw).not.toHaveBeenCalled();
});

it("asks about a catalog plugin that is not installed yet", async () => {
  const help = createHelp();
  const catalog = createDiscoveryDetail(createPlugin({ id: "video-plugin", name: "Video" }));
  catalog.plugin.local.pluginId = "video-plugin";
  help.update({
    connected: true,
    result: createResult([]),
    detail: null,
    catalogDetail: { result: catalog },
  });
  expect(help.available).toBe(true);
  await help.ask();
  expect(askOpenClaw).toHaveBeenCalledWith(
    expect.anything(),
    expect.stringContaining("(plugin id: video-plugin)"),
  );
});

it.each<[string[], string, boolean | string[], string, boolean]>([
  [["hooks", "allowPromptModification"], "Modify prompts", true, "true", false],
  [["llm", "allowedModels"], "Allowed models", ["synthetic-sensitive-value"], "<redacted>", true],
])(
  "names the setting path and redacts sensitive values: %s",
  async (path, label, value, expected, sensitive) => {
    const help = createHelp();
    help.update(installedModel("workboard"));
    await help.ask({
      path,
      label,
      value,
      schema: {},
      hints: sensitive ? { [path.join(".")]: { sensitive: true } } : {},
    } as PluginSettingsField);
    const question = askOpenClaw.mock.calls[0]![1] as string;
    expect(question).toContain(`plugins.entries.workboard.config.${path.join(".")}`);
    expect(question).toContain(expected);
    expect(question).not.toContain("synthetic-sensitive-value");
  },
);
