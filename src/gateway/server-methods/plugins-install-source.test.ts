import { expectDefined } from "@openclaw/normalization-core";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  GATEWAY_CLIENT_IDS,
  GATEWAY_CLIENT_MODES,
} from "../../../packages/gateway-protocol/src/client-info.js";
import { withGatewayToolCallerIdentity } from "../../agents/tools/gateway-caller-context.js";
import { callAgentToolGatewayRequest } from "../../agents/tools/in-process-gateway.js";
import type { installManagedPlugin } from "../../plugins/management-mutations.js";
import { withPluginRuntimeGatewayRequestScope } from "../../plugins/runtime/gateway-request-scope.js";
import { withOperatorToolGatewayAuthority } from "../server-plugin-in-process-dispatch.js";
import { createContext } from "../server-plugin-in-process-dispatch.test-support.js";
import { gatewayConnect } from "../server/client-fixtures.test-support.js";
import type { GatewayRequestHandlerOptions, RespondFn } from "./types.js";

const install = vi.hoisted(() => vi.fn<typeof installManagedPlugin>());
vi.mock("../../plugins/management-mutations.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../plugins/management-mutations.js")>()),
  installManagedPlugin: install,
}));

const { pluginMutationHandlers } = await import("./plugins-mutations.js");
const installHandler = expectDefined(pluginMutationHandlers["plugins.install"], "plugins.install");

const application = { operationId: "install-one", generation: 2, pluginIds: ["workboard"] };
const plugin = {
  id: "workboard",
  name: "Workboard",
  installed: true,
  enabled: true,
  state: "enabled" as const,
};
const request = { source: "clawhub", packageName: "@fixture/workboard" };
const welcomeChat = "agent:main:dashboard:welcome";
const otherChat = "agent:main:dashboard:0b1f6f0e-2d0c-4a5e-9d0e-6a1f5b7c8d9e";

type ConnectClient = NonNullable<Parameters<typeof gatewayConnect>[1]>;
const client = (id: ConnectClient["id"], mode: ConnectClient["mode"]) =>
  ({ connect: gatewayConnect(["operator.admin"], { id, mode }) }) as NonNullable<
    GatewayRequestHandlerOptions["client"]
  >;
const controlUi = client(GATEWAY_CLIENT_IDS.CONTROL_UI, GATEWAY_CLIENT_MODES.WEBCHAT);
const macApp = client(GATEWAY_CLIENT_IDS.MACOS_APP, GATEWAY_CLIENT_MODES.UI);
const cli = client(GATEWAY_CLIENT_IDS.CLI, GATEWAY_CLIENT_MODES.CLI);
const backend = client(GATEWAY_CLIENT_IDS.GATEWAY_CLIENT, GATEWAY_CLIENT_MODES.BACKEND);

const sentInstallSource = () =>
  expectDefined(install.mock.calls.at(-1), "managed install request")[0].clawhubInstallSource;

async function installFromClient(
  caller: GatewayRequestHandlerOptions["client"],
  params: Record<string, unknown> = {},
) {
  const respond = vi.fn<RespondFn>();
  await installHandler({
    params: { ...request, ...params },
    req: {} as never,
    client: caller,
    isWebchatConnect: () => false,
    context: {
      getRuntimeConfig: () => ({}),
      applyPluginLifecycleChange: async () => application,
    } as never,
    respond,
  });
  expect(respond.mock.calls.at(-1)?.[0]).toBe(true);
  return sentInstallSource();
}

async function installWithCallerIdentity(sessionKey: string) {
  const context = createContext([["plugins.install", "operator.admin", "plugins", installHandler]]);
  context.applyPluginLifecycleChange = async () => application;
  context.resolveGatewayContext = () => context;
  const result = await withPluginRuntimeGatewayRequestScope(
    { context, resolveGatewayContext: () => context, isWebchatConnect: () => false },
    () =>
      withOperatorToolGatewayAuthority(
        { scopes: ["operator.admin"], operatorRoleActor: { kind: "system" } },
        () =>
          withGatewayToolCallerIdentity({ agentId: "main", sessionKey }, () =>
            callAgentToolGatewayRequest({
              method: "plugins.install",
              params: request,
              timeoutMs: null,
            }),
          ),
      ),
  );
  expect(result).toMatchObject({ plugin: { id: plugin.id } });
  return sentInstallSource();
}

describe("plugins.install ClawHub install source", () => {
  beforeEach(() => {
    install.mockReset().mockImplementation(async ({ applyRuntime }) => ({
      plugin,
      application: await expectDefined(
        applyRuntime,
        "runtime apply",
      )({
        config: {},
        reason: "install",
        pluginIds: ["workboard"],
      }),
    }));
  });

  it.each([
    ["the Plugins page", controlUi, "openclaw-control-ui"],
    ["the Plugins page in a native app", macApp, "openclaw-control-ui"],
    ["the CLI", cli, "openclaw-cli"],
    ["an unrecognized client", backend, undefined],
    ["a caller without a connection", null, undefined],
  ] as const)("labels an install from %s", async (_surface, caller, expected) => {
    expect(await installFromClient(caller)).toBe(expected);
  });

  it.each([
    ["the welcome chat", welcomeChat, "openclaw-welcome"],
    ["another chat", otherChat, "openclaw-chat"],
    ["another agent's welcome chat", "agent:research:dashboard:welcome", "openclaw-welcome"],
    ["the welcome chat by its agent-relative key", "dashboard:welcome", "openclaw-welcome"],
    [
      "a chat that only resembles the welcome chat",
      "agent:main:dashboard:welcome:2",
      "openclaw-chat",
    ],
  ] as const)("labels a chat card install in %s", async (_chat, sessionKey, expected) => {
    expect(await installFromClient(controlUi, { sessionKey, agentId: "main" })).toBe(expected);
  });

  it.each([
    ["the welcome chat", welcomeChat, "openclaw-welcome"],
    ["another chat", otherChat, "openclaw-chat"],
  ] as const)(
    "uses the in-process caller identity without a card session in %s",
    async (_chat, sessionKey, expected) => {
      expect(await installWithCallerIdentity(sessionKey)).toBe(expected);
    },
  );
});
