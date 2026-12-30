import { expectDefined } from "@openclaw/normalization-core";
import { describe, expect, it, vi } from "vitest";
import { createOperationalRunInstanceRef } from "../agents/admitted-run-context.js";
import { createTestAdmittedRunContext } from "../agents/admitted-run-context.test-support.js";
import { captureRequesterOrigin } from "../agents/requester-origin.js";
import {
  getGatewayToolCallerIdentity,
  resolveGatewayToolOperatorSelection,
  withGatewayToolCallerIdentity,
  withGatewayPersonalToolUser,
} from "../agents/tools/gateway-caller-context.js";
import {
  claimAgentRunDelegatedAuthority,
  releaseAgentRunDelegatedAuthority,
  clearAgentRunContext,
} from "../infra/agent-run-registry.js";
import { rotateDeviceToken } from "../infra/device-pairing-tokens.js";
import {
  getPluginRuntimeGatewayRequestScope,
  withPluginRuntimeGatewayRequestScope,
} from "../plugins/runtime/gateway-request-scope.js";
import { createReplyTurnParticipants } from "../sessions/session-controller.tool-authority.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { expectCollected } from "../test-utils/retention.js";
import {
  captureGatewayDeviceRevocation,
  invalidateGatewayDeviceRevocation,
} from "./device-revocation.js";
import { prepareGatewayOperatorRunAuthority } from "./operator-run-authority.js";
import {
  createOperatorRecoveryFixture,
  pairedOperator,
  persistDevices,
} from "./operator-run-recovery.test-support.js";
import type { GatewayClient, GatewayRequestContext } from "./server-methods/types.js";
import {
  captureOperatorToolGatewayContinuationContext,
  withOperatorToolGatewayAuthority,
} from "./server-plugin-in-process-dispatch.js";
import {
  createContext,
  createOperatorClient,
} from "./server-plugin-in-process-dispatch.test-support.js";

async function prepareRequesterReference(
  stateDir: string,
  client: GatewayClient,
  context: GatewayRequestContext,
  deviceId: string,
) {
  const device = { ...pairedOperator(), deviceId };
  const saved = await createOperatorRecoveryFixture({
    stateDir,
    clientInfo: { id: "cli", mode: "cli" },
    context,
    profileId: expectDefined(client.authenticatedUserProfile, "authenticated requester").profileId,
    config: context.getRuntimeConfig(),
    scopes: [...(client.connect.scopes ?? [])],
    device,
  });
  Object.assign(client, saved.client);
  return device;
}

describe("retained requester continuation", () => {
  it.each([
    ["released", true],
    ["device revoked", true],
    ["gateway replaced", true],
    ["released", false],
    ["device revoked", false],
    ["gateway replaced", false],
  ] as const)(
    "keeps admitted policy and fences closed requester owners (%s, origin: %s)",
    async (boundary, hasOrigin) =>
      withOpenClawTestState({ scenario: "minimal", prepareProfileCatalog: true }, async (state) => {
        const client = createOperatorClient({
          profileName: "retained-requester",
          scopes: ["operator.read", "operator.write"],
        });
        const context = createContext();
        let gatewayCurrent = true;
        let connected = true;
        let receiptCurrent = true;
        const resolveGatewayContext = () => (gatewayCurrent ? context : undefined);
        context.resolveGatewayContext = resolveGatewayContext;
        await prepareRequesterReference(
          state.stateDir,
          client,
          context,
          "retained-requester-device",
        );
        const device = captureGatewayDeviceRevocation(
          context,
          { deviceId: "retained-requester-device", role: "operator" },
          () => connected,
          undefined,
          { isCurrent: () => true, subscribe: () => () => {} },
        );
        const source = await prepareGatewayOperatorRunAuthority({
          client,
          context,
          hasCurrentClientAuthority: device.isCurrent,
          sourceAuthority: null,
        });
        const requesterOrigin = captureRequesterOrigin({
          sessionKey: "agent:main:requester",
          operatorProfileId: client.authenticatedUserProfile?.profileId,
        });
        if (!source || !requesterOrigin) {
          throw new Error("Expected authenticated requester authority");
        }
        const admitted = createTestAdmittedRunContext("ended-requester");
        const approvalAuthority = claimAgentRunDelegatedAuthority(admitted.operationalRunInstance);
        let captured: Awaited<ReturnType<typeof captureOperatorToolGatewayContinuationContext>>;
        try {
          captured = await withPluginRuntimeGatewayRequestScope(
            {
              client,
              context,
              resolveGatewayContext,
              hasCurrentClientAuthority: device.isCurrent,
              isWebchatConnect: () => false,
            },
            () =>
              withOperatorToolGatewayAuthority({ scopes: client.connect.scopes ?? [] }, () =>
                withGatewayToolCallerIdentity(
                  {
                    agentId: "main",
                    sessionKey: "agent:main:requester",
                    requesterOrigin: hasOrigin ? requesterOrigin : undefined,
                    operatorAuthority: source.authority,
                    operationalRunInstance: admitted.operationalRunInstance,
                    approvalAuthority,
                    receiptAuthority: () => {
                      if (!receiptCurrent) {
                        throw new Error("agent tool caller authority is no longer active");
                      }
                    },
                    fullPermission: true,
                    sessionEventToolsAllow: ["sessions_send"],
                  },
                  async () => {
                    expect(getGatewayToolCallerIdentity()?.approvalAuthority).toBe(
                      approvalAuthority,
                    );
                    const pending = captureOperatorToolGatewayContinuationContext(undefined, {
                      retainRequester: true,
                    });
                    if (!pending) {
                      throw new Error("Expected retained requester owner");
                    }
                    return await pending;
                  },
                ),
              ),
          );
          if (!captured) {
            throw new Error("Requester transfer did not capture its source");
          }
          receiptCurrent = false;
          connected = false;
          source.release();
          device.release();
          expect(captured.run(() => getGatewayToolCallerIdentity())).toBeUndefined();
          await captured.runWithRequester(async () => {
            const caller = getGatewayToolCallerIdentity();
            expect(caller?.agentId).toBe("main");
            expect(caller?.sessionKey).toBe("agent:main:requester");
            expect(caller?.approvalAuthority).toBeUndefined();
            expect(caller?.operationalRunInstance).toBeUndefined();
            expect(caller?.receiptAuthority).toBeUndefined();
            expect(caller?.fullPermission).toBeUndefined();
            expect(caller?.sessionEventToolsAllow).toBeUndefined();
            const selection = resolveGatewayToolOperatorSelection({ requireRequesterOrigin: true });
            expect(selection.requesterOrigin).toEqual(hasOrigin ? requesterOrigin : undefined);
            selection.assertCurrent();
            return selection;
          });
          if (boundary === "released") {
            captured.release();
          } else if (boundary === "device revoked") {
            await rotateDeviceToken({ deviceId: "retained-requester-device", role: "operator" });
            invalidateGatewayDeviceRevocation(context, "retained-requester-device", "operator");
          } else {
            gatewayCurrent = false;
          }
          const effect = vi.fn(async () => {});
          await expect(captured.runWithRequester(effect)).rejects.toThrow();
          expect(effect).not.toHaveBeenCalled();
          expect(getGatewayToolCallerIdentity()).toBeUndefined();
        } finally {
          captured?.release();
          releaseAgentRunDelegatedAuthority(approvalAuthority);
          clearAgentRunContext(admitted.operationalRunInstance.runId);
          source.release();
          device.release();
        }
      }),
  );

  it("retains Bob selected through Alice with their scope intersection and Bob's source fence", async () => {
    await withOpenClawTestState(
      { scenario: "minimal", prepareProfileCatalog: true },
      async (state) => {
        const alice = createOperatorClient({
          profileName: "selecting-alice",
          scopes: ["operator.write"],
        });
        const bob = createOperatorClient({
          profileName: "selected-bob",
          scopes: ["operator.read", "operator.write", "operator.approvals"],
        });
        const context = createContext();
        const resolveGatewayContext = () => context;
        context.resolveGatewayContext = resolveGatewayContext;
        const alicePairing = await prepareRequesterReference(
          state.stateDir,
          alice,
          context,
          "selecting-alice-device",
        );
        const bobPairing = await prepareRequesterReference(
          state.stateDir,
          bob,
          context,
          "selected-bob-device",
        );
        persistDevices(state.stateDir, [alicePairing, bobPairing], "both");
        let aliceConnected = true;
        let bobConnected = true;
        let receiptCurrent = true;
        const aliceDevice = captureGatewayDeviceRevocation(
          context,
          { deviceId: "selecting-alice-device", role: "operator" },
          () => aliceConnected,
          undefined,
          { isCurrent: () => true, subscribe: () => () => {} },
        );
        const bobDevice = captureGatewayDeviceRevocation(
          context,
          { deviceId: "selected-bob-device", role: "operator" },
          () => bobConnected,
          undefined,
          { isCurrent: () => true, subscribe: () => () => {} },
        );
        const aliceSource = await prepareGatewayOperatorRunAuthority({
          client: alice,
          context,
          hasCurrentClientAuthority: aliceDevice.isCurrent,
          sourceAuthority: null,
        });
        const bobSource = await prepareGatewayOperatorRunAuthority({
          client: bob,
          context,
          hasCurrentClientAuthority: bobDevice.isCurrent,
          sourceAuthority: null,
        });
        const sessionKey = "agent:main:selected-requester";
        const aliceOrigin = captureRequesterOrigin({
          sessionKey,
          operatorProfileId: alice.authenticatedUserProfile?.profileId,
        });
        const bobOrigin = captureRequesterOrigin({
          sessionKey,
          operatorProfileId: bob.authenticatedUserProfile?.profileId,
        });
        if (!aliceSource || !bobSource || !aliceOrigin || !bobOrigin) {
          throw new Error("Expected both authenticated participant sources");
        }
        const selectedBobOrigin = {
          ...bobOrigin,
          delegatedCreatorProfileId: aliceSource.authority.profileId,
        };
        const participants = createReplyTurnParticipants({
          operatorAuthority: aliceSource.authority,
          requesterOrigin: aliceOrigin,
        });
        participants.accept({
          operatorAuthority: bobSource.authority,
          requesterOrigin: bobOrigin,
        });
        let captured: Awaited<ReturnType<typeof captureOperatorToolGatewayContinuationContext>>;
        try {
          captured = await withPluginRuntimeGatewayRequestScope(
            {
              client: alice,
              context,
              resolveGatewayContext,
              hasCurrentClientAuthority: aliceDevice.isCurrent,
              isWebchatConnect: () => false,
            },
            () =>
              withOperatorToolGatewayAuthority(
                {
                  authenticatedUserProfile: alice.authenticatedUserProfile,
                  scopes: alice.connect.scopes ?? [],
                },
                () =>
                  withGatewayToolCallerIdentity(
                    {
                      agentId: "main",
                      sessionKey,
                      requesterOrigin: aliceOrigin,
                      operatorAuthority: aliceSource.authority,
                      personalToolParticipants: participants,
                      operationalRunInstance:
                        createOperationalRunInstanceRef("finished-alice-selector"),
                      receiptAuthority: () => {
                        if (!receiptCurrent) {
                          throw new Error("agent tool caller authority is no longer active");
                        }
                      },
                      fullPermission: true,
                    },
                    () =>
                      withGatewayPersonalToolUser(bobSource.authority.profileId, async () => {
                        const selected = resolveGatewayToolOperatorSelection({
                          requireRequesterOrigin: true,
                        });
                        expect(selected.requesterOrigin).toEqual(selectedBobOrigin);
                        expect(selected.operatorAuthority).toBe(bobSource.authority);
                        const pending = captureOperatorToolGatewayContinuationContext(undefined, {
                          retainRequester: true,
                        });
                        if (!pending) {
                          throw new Error("Expected selected participant custody");
                        }
                        return await pending;
                      }),
                  ),
              ),
          );
          if (!captured) {
            throw new Error("Selected participant source was not captured");
          }
          participants.close();
          receiptCurrent = false;
          aliceConnected = false;
          bobConnected = false;
          aliceSource.release();
          bobSource.release();
          aliceDevice.release();
          bobDevice.release();
          expect(captured.scopes).toEqual(["operator.read", "operator.write"]);
          expect(captured.operatorAuthority?.scopes).toEqual(["operator.read", "operator.write"]);
          expect(captured.operatorAuthority?.profileId).toBe(bobSource.authority.profileId);
          const retained = await captured.runWithRequester(async () => {
            const caller = getGatewayToolCallerIdentity();
            expect(caller?.operationalRunInstance).toBeUndefined();
            expect(caller?.receiptAuthority).toBeUndefined();
            expect(caller?.fullPermission).toBeUndefined();
            expect(caller?.personalToolParticipants).toBeUndefined();
            const selection = resolveGatewayToolOperatorSelection({ requireRequesterOrigin: true });
            expect(selection.requesterOrigin).toEqual(selectedBobOrigin);
            expect(selection.requesterOrigin).not.toEqual(aliceOrigin);
            expect(selection.operatorAuthority?.scopes).toEqual([
              "operator.read",
              "operator.write",
            ]);
            const client = getPluginRuntimeGatewayRequestScope()?.client;
            expect(client?.internal?.operatorRunAuthority).toBe(selection.operatorAuthority);
            expect(client?.connect.scopes).toEqual(["operator.read", "operator.write"]);
            selection.assertCurrent();
            await expect(
              withGatewayPersonalToolUser(aliceSource.authority.profileId, async () =>
                resolveGatewayToolOperatorSelection({ requireRequesterOrigin: true }),
              ),
            ).rejects.toThrow("Selecting user requires an active personal-tool turn");
            return selection;
          });
          await rotateDeviceToken({ deviceId: "selected-bob-device", role: "operator" });
          invalidateGatewayDeviceRevocation(context, "selected-bob-device", "operator");
          const effect = vi.fn(async () => {});
          await expect(captured.runWithRequester(effect)).rejects.toThrow();
          expect(effect).not.toHaveBeenCalled();
          captured.release();
          expect(retained.assertCurrent).toThrow();
          expect(getGatewayToolCallerIdentity()).toBeUndefined();
        } finally {
          captured?.release();
          participants.close();
          aliceSource.release();
          bobSource.release();
          aliceDevice.release();
          bobDevice.release();
        }
      },
    );
  });

  it("does not retain the ended caller's tools or stop signal", async () => {
    const context = createContext();
    const resolveGatewayContext = () => context;
    context.resolveGatewayContext = resolveGatewayContext;
    const sessionKey = "agent:main:ended-requester";
    // Declared outside `capture`: the request scope outlives the turn and must not close over it.
    const requestScope = { context, resolveGatewayContext, isWebchatConnect: () => false };
    const capture = async (stop: AbortController) => {
      const session = { messages: ["last model request"] };
      const captured = await withPluginRuntimeGatewayRequestScope(requestScope, () =>
        withGatewayToolCallerIdentity(
          {
            agentId: "main",
            sessionKey,
            runtimePolicySessionKey: "agent:main:policy",
            requesterOrigin: captureRequesterOrigin({ sessionKey }),
            approvalSignals: [stop.signal],
            assertToolAllowed: () => expect(session.messages).toHaveLength(1),
          },
          async () =>
            await captureOperatorToolGatewayContinuationContext(undefined, {
              retainRequester: true,
            }),
        ),
      );
      return {
        captured: expectDefined(captured, "retained requester continuation"),
        session: new WeakRef(session),
        signal: new WeakRef(stop.signal),
      };
    };

    const stopped = new AbortController();
    stopped.abort(new Error("stopped before capture"));
    await expect(capture(stopped)).rejects.toThrow("stopped before capture");

    const { captured, session, signal } = await capture(new AbortController());
    try {
      await expectCollected(session, signal);
      expect(captured.runtimePolicySessionKey).toBe("agent:main:policy");
      await captured.runWithRequester(async () => {
        expect(getGatewayToolCallerIdentity()?.sessionKey).toBe(sessionKey);
      });
    } finally {
      captured.release();
    }
  });
});
