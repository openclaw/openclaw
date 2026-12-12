import { setImmediate } from "node:timers/promises";
import {
  createPluginRegistryFixture,
  registerTestPlugin,
} from "openclaw/plugin-sdk/plugin-test-contracts";
import { afterEach, expect, it, vi } from "vitest";
import { awaitGateBeforeSettlement, withinTest } from "../../../test/helpers/promise.js";
import { setRuntimeConfigSnapshot } from "../../config/runtime-snapshot.js";
import {
  loadSessionEntryReadOnly,
  upsertSessionEntryCore,
} from "../../config/sessions/session-accessor.js";
import { readSessionMembersInWorker } from "../../config/sessions/session-sharing-store.js";
import { addSessionMember } from "../../config/sessions/session-sharing-store.native.js";
import { preparePhysicalSessionStorePath } from "../../config/sessions/session-store-path.js";
import {
  currentExecRequestOwners,
  type ExecRequestOwner,
} from "../../infra/exec-request-context.js";
import { getPluginInstance } from "../../plugins/plugin-instance-scope.js";
import { isPluginReloadingError } from "../../plugins/plugin-replacement-retry.js";
import {
  clearActivePluginRegistry,
  createPluginRegistryOwner,
  disposePluginRegistryInstances,
  setActivePluginRegistry,
} from "../../plugins/runtime.js";
import { createPluginRecord } from "../../plugins/status.test-fixtures.js";
import { ensureProfileForEmail } from "../../state/user-profiles.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import {
  createCoreGatewayMethodDescriptors,
  createGatewayMethodRegistry,
} from "../methods/registry.js";
import { createDirectChatContext } from "../server-chat.agent-events.test-helpers.js";
import { handleGatewayRequest } from "../server-methods.js";
import { dispatchGatewayMethodInProcess } from "../server-plugin-in-process-dispatch.js";
import { roleClient, rolePolicyConfig } from "../session-sharing.test-utils.js";
import { pluginHostHookHandlers } from "./plugin-host-hooks.js";
import { initializeSessionReadContext } from "./sessions-read-cache.test-support.js";
import { seedSharingSession } from "./sessions-sharing-state.test-support.js";
import { sessionSharingHandlers } from "./sessions-sharing.js";
import { identifiedClient } from "./sessions-sharing.test-support.js";
import type { GatewayClient } from "./types.js";

afterEach(async () => {
  await clearActivePluginRegistry();
});

it.for(["parent", "nested"] as const)(
  "stops nested in-process work when its %s session loses access",
  async (lost, { signal }) => {
    await withOpenClawTestState({ scenario: "minimal", prepareProfileCatalog: true }, async () => {
      const cfg = rolePolicyConfig();
      cfg.agents = { entries: { main: {}, other: {}, control: {} } };
      setRuntimeConfigSnapshot(cfg);
      const creator = ensureProfileForEmail("nested-stop-creator@example.test");
      const member = roleClient("invited", "nested-stop-member");
      member.connId = "nested-stop-connection";
      const profileId = member.authenticatedUserProfile!.profileId;
      const sources = {
        parent: { agentId: "main", sessionKey: "agent:main:nested-parent", sessionId: "parent" },
        nested: { agentId: "other", sessionKey: "agent:other:nested-target", sessionId: "nested" },
        control: {
          agentId: "control",
          sessionKey: "agent:control:nested-control",
          sessionId: "control",
        },
      };
      const physical = new Set<string>();
      for (const source of Object.values(sources)) {
        await seedSharingSession(
          source.sessionKey,
          source.sessionId,
          {
            visibility: "read-only",
            createdActor: { type: "human", source: "profile", id: creator.id },
          },
          source.agentId,
        );
        addSessionMember(source, { identityId: profileId, addedBy: creator.id, addedAt: 1 });
        physical.add(await preparePhysicalSessionStorePath(source));
      }
      expect(physical.size).toBe(3);
      type Entered = { assertCurrent: () => void; owners: readonly ExecRequestOwner[] };
      const gates = new Map<string, ReturnType<typeof Promise.withResolvers<Entered>>>(
        Object.values(sources).map(({ sessionKey }) => [
          sessionKey,
          Promise.withResolvers<Entered>(),
        ]),
      );
      const release = Promise.withResolvers<void>();
      const completed: string[] = [];
      const { config, registry } = createPluginRegistryFixture();
      const pluginId = "nested-session-stop";
      registerTestPlugin({
        config,
        registry,
        record: createPluginRecord({ id: pluginId }),
        register(api) {
          api.session.controls.registerSessionAction({
            id: "hold",
            handler: async ({ sessionKey, client }) => {
              const gate = sessionKey && gates.get(sessionKey);
              const owners = currentExecRequestOwners();
              if (!gate || !owners?.length || !client?.assertCurrent) {
                throw new Error("Nested action did not acquire request custody");
              }
              gate.resolve({ assertCurrent: client.assertCurrent, owners });
              if (sessionKey === sources.parent.sessionKey) {
                await dispatchGatewayMethodInProcess("plugins.sessionAction", {
                  agentId: sources.nested.agentId,
                  sessionKey: sources.nested.sessionKey,
                  pluginId,
                  actionId: "hold",
                });
              } else {
                await release.promise;
              }
              client.assertCurrent();
              completed.push(sessionKey);
              return { result: { sessionKey } };
            },
          });
        },
      });
      const registryOwner = createPluginRegistryOwner(registry.registry);
      setActivePluginRegistry(registry.registry);
      const methodRegistry = createGatewayMethodRegistry(
        createCoreGatewayMethodDescriptors({
          ...pluginHostHookHandlers,
          ...sessionSharingHandlers,
        }),
        registry.registry,
      );
      const context = createDirectChatContext({
        getRuntimeConfig: () => cfg,
        getGatewayMethodRegistry: () => methodRegistry,
      });
      const dispatch = async (method: string, params: Record<string, unknown>, client = member) => {
        const respond = vi.fn();
        await handleGatewayRequest({
          req: { type: "req", id: `${method}:${String(params.sessionKey)}`, method, params },
          methodRegistry,
          client,
          isWebchatConnect: () => false,
          respond,
          context,
        });
        return respond.mock.calls[0];
      };
      const running: ReturnType<typeof dispatch>[] = [];
      try {
        await initializeSessionReadContext(context);
        for (const source of [sources.parent, sources.control]) {
          const work = dispatch("plugins.sessionAction", {
            agentId: source.agentId,
            sessionKey: source.sessionKey,
            pluginId,
            actionId: "hold",
          });
          running.push(work);
          void work.catch(() => {});
        }
        const [parent, nested, control] = await withinTest(
          Promise.all(
            Object.values(sources).map(({ sessionKey }, index) =>
              awaitGateBeforeSettlement(
                gates.get(sessionKey)!.promise,
                running[index === 2 ? 1 : 0]!.then((response) => {
                  throw new Error(
                    `Action ended before nested admission: ${JSON.stringify(response)}`,
                  );
                }),
                "Action ended before nested admission",
              ),
            ),
          ),
          signal,
        );
        const response = await dispatch(
          "session.members.remove",
          {
            sessionKey: sources[lost].sessionKey,
            agentId: sources[lost].agentId,
            identityId: profileId,
          },
          identifiedClient(creator.id),
        );
        expect(response?.slice(0, 2), JSON.stringify(response)).toMatchObject([
          true,
          { ok: true, workStop: "stopped" },
        ]);
        expect((await readSessionMembersInWorker(sources[lost])).members).toEqual([]);
        expect((await readSessionMembersInWorker(sources.control)).members).toMatchObject([
          { identityId: profileId },
        ]);
        expect
          .soft(parent!.owners.some((workOwner) => workOwner.signal.aborted))
          .toBe(lost === "parent");
        if (lost === "nested") {
          expect.soft(nested!.owners.some((workOwner) => workOwner.signal.aborted)).toBe(true);
          expect(parent!.assertCurrent).not.toThrow();
        }
        expect.soft(nested!.assertCurrent).toThrow();
        expect(control!.owners.every((workOwner) => !workOwner.signal.aborted)).toBe(true);
        expect(control!.assertCurrent).not.toThrow();
        release.resolve();
        await Promise.all(running);
        expect(completed).toEqual([sources.control.sessionKey]);
      } finally {
        release.resolve();
        await Promise.allSettled(running);
        await registryOwner.close();
        await disposePluginRegistryInstances(registry.registry);
      }
    });
  },
);

it("stops only the standalone session action whose writer lost access", async ({ signal }) => {
  await withOpenClawTestState({ scenario: "minimal", prepareProfileCatalog: true }, async () => {
    const cfg = rolePolicyConfig();
    cfg.agents = { entries: { main: {}, other: {} } };
    setRuntimeConfigSnapshot(cfg);
    const owner = ensureProfileForEmail("standalone-stop-owner@example.test");
    const member = roleClient("invited", "standalone-stop-member");
    member.connId = "standalone-stop-connection";
    const profileId = member.authenticatedUserProfile!.profileId;
    const sources = [
      { agentId: "main", sessionKey: "agent:main:standalone-stop", sessionId: "revoked" },
      { agentId: "other", sessionKey: "agent:other:standalone-stop", sessionId: "retained" },
    ] as const;
    const storePaths: string[] = [];
    for (const source of sources) {
      await seedSharingSession(
        source.sessionKey,
        source.sessionId,
        {
          visibility: "read-only",
          createdActor: { type: "human", source: "profile", id: owner.id },
        },
        source.agentId,
      );
      addSessionMember(source, {
        identityId: profileId,
        addedBy: owner.id,
        addedAt: 1,
      });
      storePaths.push(await preparePhysicalSessionStorePath(source));
    }
    expect(storePaths[0]).not.toBe(storePaths[1]);
    type Entered = { assertCurrent: () => void; owners: readonly ExecRequestOwner[] };
    const gates = new Map<string, ReturnType<typeof Promise.withResolvers<Entered>>>(
      sources.map(({ sessionKey }) => [sessionKey, Promise.withResolvers<Entered>()]),
    );
    const release = Promise.withResolvers<void>();
    const completed: string[] = [];
    const { config, registry } = createPluginRegistryFixture();
    const pluginId = "standalone-session-stop";
    registerTestPlugin({
      config,
      registry,
      record: createPluginRecord({ id: pluginId }),
      register(api) {
        api.session.controls.registerSessionAction({
          id: "hold",
          handler: async ({ sessionKey, client }) => {
            const gate = sessionKey && gates.get(sessionKey);
            const owners = currentExecRequestOwners();
            if (!gate || !owners?.length || !client?.assertCurrent) {
              throw new Error("Session action did not acquire request custody");
            }
            gate.resolve({ assertCurrent: client.assertCurrent, owners });
            await release.promise;
            client.assertCurrent();
            completed.push(sessionKey);
            return { result: { sessionKey } };
          },
        });
      },
    });
    const registryOwner = createPluginRegistryOwner(registry.registry);
    setActivePluginRegistry(registry.registry);
    const methodRegistry = createGatewayMethodRegistry(
      createCoreGatewayMethodDescriptors({ ...pluginHostHookHandlers, ...sessionSharingHandlers }),
      registry.registry,
    );
    const context = createDirectChatContext({
      getRuntimeConfig: () => cfg,
      getGatewayMethodRegistry: () => methodRegistry,
    });
    const dispatch = async (
      method: string,
      params: Record<string, unknown>,
      client: GatewayClient,
    ) => {
      const respond = vi.fn();
      await handleGatewayRequest({
        req: { type: "req", id: `${method}:${String(params.sessionKey)}`, method, params },
        methodRegistry,
        client,
        isWebchatConnect: () => false,
        respond,
        context,
      });
      return respond.mock.calls[0];
    };
    const running: ReturnType<typeof dispatch>[] = [];
    try {
      await initializeSessionReadContext(context);
      for (const source of sources) {
        const work = dispatch(
          "plugins.sessionAction",
          { agentId: source.agentId, sessionKey: source.sessionKey, pluginId, actionId: "hold" },
          member,
        );
        running.push(work);
        void work.catch(() => {});
      }
      const [revoked, retained] = await withinTest(
        Promise.all(
          sources.map(({ sessionKey }, index) =>
            awaitGateBeforeSettlement(
              gates.get(sessionKey)!.promise,
              running[index]!.then((response) => {
                throw new Error(
                  `Action admission ended before entering its handler: ${JSON.stringify(response)}`,
                );
              }),
              "Action admission ended before entering its handler",
            ),
          ),
        ),
        signal,
      );
      const response = await dispatch(
        "session.members.remove",
        { sessionKey: sources[0].sessionKey, identityId: profileId },
        identifiedClient(owner.id),
      );
      expect(response?.slice(0, 2), JSON.stringify(response)).toMatchObject([
        true,
        { ok: true, workStop: "stopped" },
      ]);
      expect((await readSessionMembersInWorker(sources[0])).members).toEqual([]);
      expect((await readSessionMembersInWorker(sources[1])).members).toMatchObject([
        { identityId: profileId },
      ]);
      expect.soft(revoked!.owners.every((workOwner) => workOwner.signal.aborted)).toBe(true);
      expect.soft(revoked!.assertCurrent).toThrow();
      expect(retained!.owners.every((workOwner) => !workOwner.signal.aborted)).toBe(true);
      expect(retained!.assertCurrent).not.toThrow();
      release.resolve();
      await Promise.all(running);
      expect(completed).toEqual([sources[1].sessionKey]);
    } finally {
      release.resolve();
      await Promise.allSettled(running);
      await registryOwner.close();
      await disposePluginRegistryInstances(registry.registry);
    }
  });
});

it.for(["access removal", "store routing"] as const)(
  "keeps session action custody through plugin replacement during %s",
  async (change, { signal }) => {
    await withOpenClawTestState({ scenario: "minimal", prepareProfileCatalog: true }, async () => {
      let cfg = rolePolicyConfig();
      setRuntimeConfigSnapshot(cfg);
      const owner = ensureProfileForEmail("reload-stop-owner@example.test");
      const member = roleClient("invited", "reload-stop-member");
      member.connId = "reload-stop-connection";
      const profileId = member.authenticatedUserProfile!.profileId;
      const source = {
        agentId: "main",
        sessionKey: change === "store routing" ? "agent:main:main" : "agent:main:reload-stop",
        sessionId: "reload-stop",
      };
      await seedSharingSession(source.sessionKey, source.sessionId, {
        visibility: "read-only",
        createdActor: { type: "human", source: "profile", id: owner.id },
      });
      addSessionMember(source, { identityId: profileId, addedBy: owner.id, addedAt: 1 });
      const originalStorePath = await preparePhysicalSessionStorePath(source);
      const destination = {
        ...source,
        sessionKey: "agent:main:rerouted",
        storePath: originalStorePath,
      };
      if (change === "store routing") {
        await upsertSessionEntryCore(destination, {
          updatedAt: 1,
          sessionId: "different-physical-session",
          label: "untouched",
          visibility: "read-only",
          createdActor: { type: "human", source: "profile", id: owner.id },
        });
        addSessionMember(destination, {
          identityId: profileId,
          addedBy: owner.id,
          addedAt: 1,
        });
        expect(loadSessionEntryReadOnly(destination)?.sessionId).not.toBe(source.sessionId);
      }
      const pluginId = "reload-session-stop";
      const completed: string[] = [];
      const fixture = (generation: string) => {
        const { config, registry } = createPluginRegistryFixture();
        const record = createPluginRecord({ id: pluginId });
        registerTestPlugin({
          config,
          registry,
          record,
          register(api) {
            api.session.controls.registerSessionAction({
              id: "write",
              handler: async ({ agentId, sessionKey, client }) => {
                client?.assertCurrent?.();
                if (change === "store routing") {
                  if (!agentId || !sessionKey) {
                    throw new Error("Session action lost its target");
                  }
                  await upsertSessionEntryCore({ agentId, sessionKey }, { label: generation });
                }
                completed.push(generation);
                return { result: { generation } };
              },
            });
          },
        });
        return { registry: registry.registry, instance: getPluginInstance(record)! };
      };
      const previous = fixture("previous");
      const replacement = fixture("replacement");
      const owners = [previous, replacement].map(({ registry }) =>
        createPluginRegistryOwner(registry),
      );
      const descriptors = createCoreGatewayMethodDescriptors({
        ...pluginHostHookHandlers,
        ...sessionSharingHandlers,
      });
      let methodRegistry = createGatewayMethodRegistry(descriptors, previous.registry);
      setActivePluginRegistry(previous.registry);
      const context = createDirectChatContext({
        getRuntimeConfig: () => cfg,
        getGatewayMethodRegistry: () => methodRegistry,
      });
      const dispatch = async (
        method: string,
        params: Record<string, unknown>,
        client: GatewayClient,
      ) => {
        const respond = vi.fn();
        await handleGatewayRequest({
          req: { type: "req", id: `${method}:reload-stop`, method, params },
          methodRegistry,
          client,
          isWebchatConnect: () => false,
          respond,
          context,
        });
        return respond.mock.calls[0];
      };
      const waiting = Promise.withResolvers<readonly ExecRequestOwner[]>();
      const registration = previous.registry.sessionActions[0]!;
      const original = registration.action.handler;
      registration.action = {
        ...registration.action,
        handler: async (...args) => {
          try {
            return await original(...args);
          } catch (error) {
            if (isPluginReloadingError(error)) {
              waiting.resolve(currentExecRequestOwners() ?? []);
            }
            throw error;
          }
        },
      };
      const release = previous.instance.reserveReplacement();
      previous.instance.quiesce();
      let running: ReturnType<typeof dispatch> | undefined;
      try {
        await initializeSessionReadContext(context);
        running = dispatch(
          "plugins.sessionAction",
          { agentId: source.agentId, sessionKey: source.sessionKey, pluginId, actionId: "write" },
          member,
        );
        const custody = await withinTest(
          awaitGateBeforeSettlement(
            waiting.promise,
            running.then((response) => {
              throw new Error(
                `Action ended before the replacement wait: ${JSON.stringify(response)}`,
              );
            }),
            "Action ended before the replacement wait",
          ),
          signal,
        );
        expect(custody).not.toHaveLength(0);
        await setImmediate();
        if (change === "store routing") {
          expect(custody.map(({ identity }) => identity)).toEqual(
            expect.arrayContaining([
              expect.objectContaining({
                agentId: source.agentId,
                sessionKey: source.sessionKey,
                sessionId: source.sessionId,
                storePath: originalStorePath,
              }),
            ]),
          );
          cfg = { ...cfg, session: { ...cfg.session, mainKey: "rerouted" } };
          setRuntimeConfigSnapshot(cfg);
        } else {
          const response = await dispatch(
            "session.members.remove",
            { sessionKey: source.sessionKey, identityId: profileId },
            identifiedClient(owner.id),
          );
          expect(response?.slice(0, 2), JSON.stringify(response)).toMatchObject([
            true,
            { ok: true, workStop: "stopped" },
          ]);
          expect((await readSessionMembersInWorker(source)).members).toEqual([]);
          expect.soft(custody.every((workOwner) => workOwner.signal.aborted)).toBe(true);
        }
        methodRegistry = createGatewayMethodRegistry(descriptors, replacement.registry);
        setActivePluginRegistry(replacement.registry);
        release();
        const result = await withinTest(running, signal);
        if (change === "store routing") {
          expect(loadSessionEntryReadOnly(destination)).toMatchObject({
            sessionId: "different-physical-session",
            label: "untouched",
          });
          if (result?.[0]) {
            expect(
              loadSessionEntryReadOnly({ ...source, storePath: originalStorePath })?.label,
            ).toBe("replacement");
          }
        } else {
          expect.soft(completed).toEqual([]);
          expect(result?.[0], JSON.stringify(result)).toBe(false);
        }
      } finally {
        release();
        await Promise.allSettled(running ? [running] : []);
        for (const registryOwner of owners) {
          await registryOwner.close();
        }
        await disposePluginRegistryInstances(previous.registry);
        await disposePluginRegistryInstances(replacement.registry);
      }
    });
  },
);
