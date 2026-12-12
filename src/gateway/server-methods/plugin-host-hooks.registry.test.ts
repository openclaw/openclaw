import {
  createPluginRegistryFixture,
  registerTestPlugin,
} from "openclaw/plugin-sdk/plugin-test-contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  clearActivePluginRegistry,
  createPluginRegistryOwner,
  getActivePluginRegistryVersion,
  disposePluginRegistryInstances,
  setActivePluginRegistry,
} from "../../plugins/runtime.js";
import { createPluginRecord } from "../../plugins/status.test-fixtures.js";
import * as profiles from "../../state/user-profile-list.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import {
  createCoreGatewayMethodDescriptors,
  createGatewayMethodRegistry,
} from "../methods/registry.js";
import { READ_SCOPE, WRITE_SCOPE, type OperatorScope } from "../operator-scopes.js";
import { createDirectChatContext } from "../server-chat.agent-events.test-helpers.js";
import { handleGatewayRequest } from "../server-methods.js";
import { roleClient, rolePolicyConfig } from "../session-sharing.test-utils.js";
import { pluginHostHookHandlers } from "./plugin-host-hooks.js";
import type { GatewayClient, GatewayRequestContext } from "./types.js";

describe("plugin host hook registry ownership", () => {
  afterEach(async () => {
    vi.restoreAllMocks();
    await clearActivePluginRegistry();
  });

  it("keeps an admitted action's agent ceiling while a fresh request sees a widening", async () => {
    await withOpenClawTestState({ scenario: "minimal", prepareProfileCatalog: true }, async () => {
      let cfg = rolePolicyConfig(["main"]);
      let shared = false;
      let effectCalls = 0;
      const client = roleClient("write", "plugin-resource-ceiling");
      const entered = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const { config, registry } = createPluginRegistryFixture();
      const pluginId = "held-resource-action";
      registerTestPlugin({
        config,
        registry,
        record: createPluginRecord({ id: pluginId }),
        register(api) {
          api.session.controls.registerSessionAction({
            id: "read",
            handler: async ({ client: caller }) => {
              expect(effectCalls).toBe(0);
              entered.resolve();
              await release.promise;
              caller?.assertCurrent?.();
              return {
                result: {
                  research: caller?.allowsAgent?.("research") ?? null,
                  shared: caller?.isSharedGateway?.() ?? null,
                },
              };
            },
          });
        },
      });
      const owner = createPluginRegistryOwner(registry.registry);
      setActivePluginRegistry(registry.registry);
      const methodRegistry = createGatewayMethodRegistry(
        createCoreGatewayMethodDescriptors(pluginHostHookHandlers),
        registry.registry,
      );
      vi.spyOn(profiles, "hasMultipleResidentSessionSharingIdentities").mockImplementation(
        () => shared,
      );
      const dispatch = async () => {
        effectCalls = 0;
        const respond = vi.fn();
        await handleGatewayRequest({
          req: {
            id: "held-action",
            type: "req",
            method: "plugins.sessionAction",
            params: { pluginId, actionId: "read" },
          },
          methodRegistry,
          client,
          isWebchatConnect: () => false,
          sessionMutationCommitGuard: () => {
            if (++effectCalls > 1) {
              throw new Error("effect already consumed");
            }
          },
          respond,
          context: {
            ...createDirectChatContext({ getRuntimeConfig: () => cfg }),
            getGatewayMethodRegistry: () => methodRegistry,
          },
        });
        expect(effectCalls).toBe(1);
        return respond.mock.calls[0]?.[1];
      };
      try {
        const held = dispatch();
        await entered.promise;
        cfg = rolePolicyConfig(["main", "research"]);
        shared = true;
        release.resolve();
        expect(await held).toMatchObject({ result: { research: false, shared: false } });
        expect(await dispatch()).toMatchObject({ result: { research: true, shared: true } });
      } finally {
        release.resolve();
        await owner.close();
        await disposePluginRegistryInstances(registry.registry);
      }
    });
  });

  it.each([
    ["plugins.uiDescriptors", WRITE_SCOPE],
    ["plugins.sessionAction", WRITE_SCOPE],
    ["plugins.sessionAction", READ_SCOPE],
  ] as const)(
    "%s with %s selects the registry attached to the admitted request",
    async (method, scope) => {
      const pluginId = "local-host-hooks";
      let shared = false,
        granted = true;
      const fixture = (label: string, requiredScope: OperatorScope) => {
        const { config, registry } = createPluginRegistryFixture();
        registerTestPlugin({
          config,
          registry,
          record: createPluginRecord({ id: pluginId }),
          register(api) {
            api.registerControlUiDescriptor({ id: "panel", surface: "session", label });
            api.session.controls.registerSessionAction({
              id: "describe",
              requiredScopes: [requiredScope],
              // The roster changes while the action awaits; the started action stays admitted.
              handler: async ({ client }) => {
                const before = client?.isSharedGateway?.();
                client?.assertCurrent?.();
                await Promise.resolve();
                shared = true;
                granted = false;
                let callerCurrentAfter = true;
                try {
                  client?.assertCurrent?.();
                } catch {
                  callerCurrentAfter = false;
                }
                return {
                  result: {
                    label,
                    sharedBefore: before ?? null,
                    sharedAfter: client?.isSharedGateway?.() ?? null,
                    allowsMain: client?.allowsAgent?.("main") ?? null,
                    callerCurrentAfter,
                  },
                };
              },
            });
          },
        });
        return registry.registry;
      };
      const local = fixture("Local registry", scope);
      const processDefault = fixture("Process default", WRITE_SCOPE);
      setActivePluginRegistry(local);
      const localGeneration = getActivePluginRegistryVersion();
      const localOwner = createPluginRegistryOwner(local);
      setActivePluginRegistry(processDefault);
      const methodRegistry = createGatewayMethodRegistry(
        createCoreGatewayMethodDescriptors(pluginHostHookHandlers),
        local,
      );
      vi.spyOn(profiles, "hasMultipleResidentSessionSharingIdentities").mockImplementation(
        () => shared,
      );
      const respond = vi.fn();
      try {
        await handleGatewayRequest({
          req: {
            id: "local-registry",
            type: "req",
            method,
            params: method === "plugins.sessionAction" ? { pluginId, actionId: "describe" } : {},
          },
          methodRegistry,
          client: { connect: { role: "operator", scopes: [scope] } } as GatewayClient,
          isWebchatConnect: () => false,
          hasCurrentClientAuthority: () => granted,
          respond,
          context: {
            getRuntimeConfig: () => ({}),
            getGatewayMethodRegistry: () => methodRegistry,
          } as GatewayRequestContext,
        });
        expect(respond.mock.calls).toHaveLength(1);
        expect(respond.mock.calls[0]?.slice(0, 2)).toMatchObject([
          true,
          method === "plugins.sessionAction"
            ? {
                ok: true,
                result: {
                  label: "Local registry",
                  sharedBefore: false,
                  sharedAfter: false,
                  allowsMain: true,
                  callerCurrentAfter: true,
                },
              }
            : {
                ok: true,
                generation: localGeneration,
                descriptors: [{ pluginId, id: "panel", label: "Local registry" }],
              },
        ]);
      } finally {
        await localOwner.close();
        await disposePluginRegistryInstances(local);
      }
    },
  );
});
