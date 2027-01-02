import { AsyncLocalStorage } from "node:async_hooks";
import { expect, it, onTestFinished } from "vitest";
import { createDeferred } from "../../test/helpers/promise.js";
import { withGatewayToolCallerIdentity } from "../agents/tools/gateway-caller-context.js";
import type { ChannelGatewayContext } from "../channels/plugins/types.adapters.js";
import { ownedTranscriptWriteContext } from "../config/sessions/transcript-write-context-store.js";
import {
  assertOwnedTranscriptWriteCommit,
  withOwnedSessionTranscriptWrites,
} from "../config/sessions/transcript-write-context.js";
import {
  bindLegacyPluginSdkResourceHost,
  getLegacyPluginSdkResourceHost,
  LegacyPluginSdkResourceHost,
} from "../plugins/legacy-sdk-resource-host.js";
import { getActivePluginRegistry, setActivePluginRegistry } from "../plugins/runtime.js";
import {
  getPluginRegistryForContext,
  withPluginRuntimeGatewayRequestScope,
} from "../plugins/runtime/gateway-request-scope.js";
import { resetGatewayWorkAdmission } from "../process/gateway-work-admission.js";
import { DEFAULT_ACCOUNT_ID } from "../routing/session-key.js";
import { createGatewayMethodRegistry } from "./methods/registry.js";
import {
  createTestPlugin,
  createTestChannelRegistry,
  createTestChannelManager,
  waitForAbort,
  type TestAccount,
} from "./server-channels.test-support.js";
import type { GatewayRequestHandlerOptions } from "./server-methods/types.js";
import { withOperatorToolGatewayAuthority } from "./server-plugin-in-process-authority.js";
import { dispatchGatewayMethodInProcess } from "./server-plugin-in-process-dispatch.js";
import { createContext } from "./server-plugin-in-process-dispatch.test-support.js";
import { createSyntheticPluginRuntimeClient } from "./server-plugin-runtime-client.js";

function gatewayContext(gateway: string) {
  const context = createContext();
  context.getGatewayMethodRegistry = () =>
    createGatewayMethodRegistry([
      {
        name: "health",
        scope: "operator.read",
        owner: { kind: "core", area: "channel-startup" },
        handler: ({ respond }: GatewayRequestHandlerOptions) => respond(true, { gateway }),
      },
    ]);
  return context;
}

it.each(["operator client", "agent run", "operator tool", "plugin-reload"] as const)(
  "keeps channel requests bound to their Gateway after the initiating %s ends",
  async (caller) => {
    const previousRegistry = getActivePluginRegistry();
    resetGatewayWorkAdmission();
    onTestFinished(() => {
      resetGatewayWorkAdmission();
      setActivePluginRegistry(previousRegistry ?? createTestChannelRegistry());
    });
    const continueChannelRequest = createDeferred();
    const observedGateway = createDeferred<{ gateway: string }>();
    const ownerContext = gatewayContext("channel-owner");
    const callerContext = gatewayContext("starting-client");
    const resourceHost = new LegacyPluginSdkResourceHost();
    onTestFinished(() => resourceHost.close());
    const turn = new AsyncLocalStorage<string>();
    const ownerMarker = new AsyncLocalStorage<string>();
    const observations: unknown[] = [];
    const targetA = {
      agentId: "main",
      sessionId: "A",
      sessionKey: "agent:main:a",
      storePath: "/tmp/channel-start-sessions.json",
    };
    const targetB = {
      agentId: "main",
      sessionId: "B",
      sessionKey: "agent:main:b",
      storePath: "/tmp/channel-start-sessions.json",
    };
    const observe = () => {
      observations.push({
        turn: turn.getStore(),
        owner: ownerMarker.getStore(),
        writer: ownedTranscriptWriteContext.getStore(),
        host: getLegacyPluginSdkResourceHost(),
        registry: getPluginRegistryForContext(),
      });
    };
    const startAccount = async ({ abortSignal }: ChannelGatewayContext<TestAccount>) => {
      try {
        observe();
        await continueChannelRequest.promise;
        observe();
        assertOwnedTranscriptWriteCommit(targetB);
        observedGateway.resolve(
          await dispatchGatewayMethodInProcess<{ gateway: string }>(
            "health",
            {},
            {
              syntheticScopes: ["operator.read"],
              operatorRoleActor: { kind: "system" },
            },
          ),
        );
      } catch (error) {
        observedGateway.reject(error);
      }
      await waitForAbort(abortSignal);
    };
    const resolveGatewayContext = () => ownerContext;
    bindLegacyPluginSdkResourceHost(resolveGatewayContext, resourceHost);
    const manager = resourceHost.run(() =>
      ownerMarker.run("gateway", () => createTestChannelManager({ resolveGatewayContext })),
    );
    const registry = createTestChannelRegistry(createTestPlugin({ startAccount }));
    setActivePluginRegistry(registry);
    const callerLifetime = new AbortController();

    try {
      await withPluginRuntimeGatewayRequestScope(
        {
          context: callerContext,
          client: createSyntheticPluginRuntimeClient({
            scopes: ["operator.read"],
            operatorRoleActor: { kind: "system" },
          }),
          isWebchatConnect: () => false,
          signal: callerLifetime.signal,
          hasCurrentClientAuthority: () => !callerLifetime.signal.aborted,
        },
        () => {
          const start = () =>
            turn.run("installing-turn", () =>
              withOwnedSessionTranscriptWrites(
                {
                  sessionTarget: targetA,
                  assertCommitAllowed: () => {},
                  withTranscriptWrite: async (write) => await write(),
                },
                async () => {
                  assertOwnedTranscriptWriteCommit(targetA);
                  expect(() => assertOwnedTranscriptWriteCommit(targetB)).toThrow(
                    "session writer claim changed",
                  );
                  return manager.startChannel("discord", DEFAULT_ACCOUNT_ID, {
                    manual: caller !== "plugin-reload",
                    ...(caller === "plugin-reload" ? { reason: "plugin-reload" as const } : {}),
                  });
                },
              ),
            );
          if (caller === "agent run" || caller === "plugin-reload") {
            return withGatewayToolCallerIdentity(
              {
                agentId: "main",
                sessionKey: "agent:main:main",
                operationalRunInstance: { runId: "channel-start", instanceId: "starting-run" },
                receiptAuthority: () => callerLifetime.signal.throwIfAborted(),
              },
              start,
            );
          }
          return caller === "operator tool"
            ? withOperatorToolGatewayAuthority(
                { scopes: ["operator.read"], operatorRoleActor: { kind: "system" } },
                start,
              )
            : start();
        },
      );
      callerLifetime.abort();
      const requestResult = expect(observedGateway.promise).resolves.toEqual({
        gateway: "channel-owner",
      });
      continueChannelRequest.resolve();
      await requestResult;
      expect(observations).toEqual([
        { turn: undefined, owner: "gateway", writer: undefined, host: resourceHost, registry },
        { turn: undefined, owner: "gateway", writer: undefined, host: resourceHost, registry },
      ]);
    } finally {
      continueChannelRequest.resolve();
      await manager.stopChannel("discord");
    }
  },
);
