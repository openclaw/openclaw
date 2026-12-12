import { randomUUID } from "node:crypto";
import {
  createPluginRegistryFixture,
  registerTestPlugin,
} from "openclaw/plugin-sdk/plugin-test-contracts";
import { expect, it, vi } from "vitest";
import { createConversationGrantFixture } from "../../../extensions/knowledge/test-api.js";
import {
  clearActivePluginRegistry,
  createPluginRegistryOwner,
  disposePluginRegistryInstances,
  setActivePluginRegistry,
} from "../../plugins/runtime.js";
import { createPluginRecord } from "../../plugins/status.test-fixtures.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import {
  createCoreGatewayMethodDescriptors,
  createGatewayMethodRegistry,
} from "../methods/registry.js";
import { createDirectChatContext } from "../server-chat.agent-events.test-helpers.js";
import { handleGatewayRequest } from "../server-methods.js";
import { pluginHostHookHandlers } from "./plugin-host-hooks.js";
import type { GatewayClient } from "./types.js";

const fixture = createConversationGrantFixture();
const GROUP = "agent:main:discord:channel:123";

it("a routed grant consumes its one-use effect guard only at durable commit", async () => {
  await withOpenClawTestState({ scenario: "minimal", prepareProfileCatalog: true }, async () => {
    const f = fixture();
    const { config, registry } = createPluginRegistryFixture();
    registerTestPlugin({
      config,
      registry,
      record: createPluginRecord({ id: "knowledge" }),
      register: (api) => f.register(api),
    });
    const owner = createPluginRegistryOwner(registry.registry);
    setActivePluginRegistry(registry.registry);
    const methodRegistry = createGatewayMethodRegistry(
      createCoreGatewayMethodDescriptors(pluginHostHookHandlers),
      registry.registry,
    );
    const dispatch = async (sessionKey: string, sessionMutationCommitGuard: () => void) => {
      const respond = vi.fn();
      await handleGatewayRequest({
        req: {
          id: randomUUID(),
          type: "req",
          method: "plugins.sessionAction",
          params: {
            pluginId: "knowledge",
            actionId: "stores_grant",
            payload: {
              expectedRevision: await f.revision(),
              sessionKey,
              access: "read",
            },
          },
        },
        methodRegistry,
        client: {
          connId: "knowledge-grant-one-use",
          connect: { role: "operator", scopes: ["operator.admin"] },
        } as GatewayClient,
        isWebchatConnect: () => false,
        sessionMutationCommitGuard,
        respond,
        context: {
          ...createDirectChatContext({ getRuntimeConfig: () => f.config }),
          getGatewayMethodRegistry: () => methodRegistry,
        },
      });
      expect(respond.mock.calls).toHaveLength(1);
      expect(respond.mock.calls[0]?.[0]).toBe(true);
      return respond.mock.calls[0]?.[1];
    };
    try {
      const control = GROUP + ":thread:control";
      expect(await dispatch(control, () => {})).toMatchObject({
        ok: true,
        result: { outcome: "applied" },
      });
      expect(await f.grants()).toStrictEqual({ [control]: "read" });
      let effectCalls = 0;
      const response = await dispatch(GROUP, () => {
        if (++effectCalls > 1) {
          throw new Error("effect already consumed");
        }
      });
      expect({ response, effectCalls, grants: await f.grants() }).toMatchObject({
        response: { ok: true, result: { outcome: "applied" } },
        effectCalls: 1,
        grants: { [control]: "read", [GROUP]: "read" },
      });
    } finally {
      await owner.close();
      await disposePluginRegistryInstances(registry.registry);
      await clearActivePluginRegistry();
    }
  });
});
