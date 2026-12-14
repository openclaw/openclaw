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
import { captureSessionActionModelScope } from "../../plugins/runtime/session-action-model-scope.js";
import { createPluginRecord } from "../../plugins/status.test-fixtures.js";
import * as profiles from "../../state/user-profile-list.js";
import {
  createCoreGatewayMethodDescriptors,
  createGatewayMethodRegistry,
} from "../methods/registry.js";
import { ADMIN_SCOPE, READ_SCOPE, WRITE_SCOPE, type OperatorScope } from "../operator-scopes.js";
import { handleGatewayRequest } from "../server-methods.js";
import { createContext } from "../server-plugin-in-process-dispatch.test-support.js";
import * as sessionSharing from "../session-sharing-preparation.js";
import { pluginHostHookHandlers } from "./plugin-host-hooks.js";
import type { GatewayClient } from "./types.js";

describe("plugin host hook registry ownership", () => {
  afterEach(async () => {
    vi.restoreAllMocks();
    await clearActivePluginRegistry();
  });

  it.each([
    ["plugins.uiDescriptors", WRITE_SCOPE, true],
    ["plugins.sessionAction", WRITE_SCOPE, true],
    ["plugins.sessionAction", ADMIN_SCOPE, true],
    ["plugins.sessionAction", READ_SCOPE, true],
    ["plugins.sessionAction", WRITE_SCOPE, false],
  ] as const)(
    "%s with %s selects the registry attached to the admitted request (target: %s)",
    async (method, scope, hasTarget) => {
      const pluginId = "local-host-hooks";
      const getRuntimeConfig = vi.fn(() => ({ agents: { entries: { main: {} } } }));
      const prepare = vi.spyOn(sessionSharing, "prepareSessionMutationFacts");
      const physical = {
        agentId: "main",
        canonicalKey: "agent:main:main",
        storePath: "plugin-registry/sessions.json",
      };
      if (scope === ADMIN_SCOPE) {
        prepare.mockRejectedValue(new Error("Session storage is unavailable"));
      } else {
        prepare.mockResolvedValue({
          storageTarget: physical,
          bindCreation: vi.fn(),
          prepareRead: () => undefined,
          readCurrent: () => ({
            target: {
              ...physical,
              storeKey: physical.canonicalKey,
              storeKeys: [physical.canonicalKey],
              entry: { sessionId: "registry-session", updatedAt: 0 },
            },
            membership: new Set<string>(),
          }),
          release: vi.fn(),
        });
      }
      let shared = false,
        granted = true;
      const settled = Promise.withResolvers<void>();
      let activeAfterSettlement: Promise<boolean | undefined> | undefined;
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
              handler: async ({ client }) => {
                const target = captureSessionActionModelScope(pluginId);
                expect(target?.active).toBe(true);
                expect(target?.target?.agentId).toBe(
                  scope !== READ_SCOPE && hasTarget ? "main" : undefined,
                );
                activeAfterSettlement = settled.promise.then(
                  () => captureSessionActionModelScope(pluginId)?.active,
                );
                getRuntimeConfig.mockClear();
                client?.assertCurrent?.();
                expect(getRuntimeConfig).not.toHaveBeenCalled();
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
      const context = createContext([], getRuntimeConfig);
      context.getGatewayMethodRegistry = () => methodRegistry;
      try {
        await handleGatewayRequest({
          req: {
            id: "local-registry",
            type: "req",
            method,
            params:
              method === "plugins.sessionAction"
                ? {
                    pluginId,
                    actionId: "describe",
                    ...(hasTarget ? { agentId: "main", sessionKey: "agent:main:main" } : {}),
                  }
                : {},
          },
          methodRegistry,
          client: { connect: { role: "operator", scopes: [scope] } } as GatewayClient,
          isWebchatConnect: () => false,
          hasCurrentClientAuthority: () => granted,
          respond,
          context,
        });
        expect(respond.mock.calls).toHaveLength(1);
        expect(respond.mock.calls[0]?.[0]).toBe(true);
        settled.resolve();
        if (method === "plugins.sessionAction") {
          expect(await activeAfterSettlement).toBe(false);
        }
        expect(respond.mock.calls[0]?.slice(0, 2)).toMatchObject([
          true,
          method === "plugins.sessionAction"
            ? {
                ok: true,
                result: {
                  label: "Local registry",
                  sharedBefore: false,
                  sharedAfter: true,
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
