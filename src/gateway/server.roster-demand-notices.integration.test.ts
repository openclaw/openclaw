import { expectDefined } from "@openclaw/normalization-core/expect";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { expect, it, vi } from "vitest";
import { GATEWAY_CLIENT_CAPS } from "../../packages/gateway-protocol/src/client-info.js";
import { persistSessionTranscriptTurn } from "../config/sessions/session-accessor.js";
import { createNestedToolActivity } from "../sessions/nested-tool-activity.js";
import { emitSessionLifecycleEvent } from "../sessions/session-lifecycle-events.js";
import { openOpenClawStateDatabase } from "../state/openclaw-state-db.js";
import { withInvitedGuestGateway } from "./guest-session-access.test-support.js";
import * as kernelModule from "./server-kernel.js";
import { flushPendingSessionsChangedEvents } from "./server-methods/session-change-event.js";
import { subscribeGatewayWorkerPlacementMetadataChanges } from "./server-worker-placement-change-events.js";
import { loadGatewaySessionEntryReadOnlyAsync } from "./session-utils-store.js";
import { createWorkerSessionPlacementStore } from "./worker-environments/placement-store.js";
import { seedAttachedPlacementEnvironment } from "./worker-environments/placement-test-fixtures.js";

it("delivers standalone placement and partial collection notices outside roster demand", async ({
  signal,
}) => {
  using kernels = vi.spyOn(kernelModule, "createGatewayKernel");
  await withInvitedGuestGateway(
    signal,
    async ({ sender, invited, carol, gateway, events }) => {
      const rpc = { signal };
      const agentId = "main";
      const sessionKey = "agent:main:roster-notices";
      const unrelated = "agent:main:other-roster-chat";
      for (const key of [sessionKey, unrelated]) {
        await sender.request("sessions.create", { agentId, key, visibility: "shared" }, rpc);
        await sender.request(
          "session.members.add",
          { agentId, sessionKey: key, identityId: carol.id },
          rpc,
        );
      }
      await sender.request("sessions.subscribe", {}, rpc);
      await invited.request("sessions.subscribe", { eventSessionKeys: [unrelated] }, rpc);
      await gateway.client.request("sessions.subscribe", { eventSessionKeys: [sessionKey] }, rpc);
      const loaded = await loadGatewaySessionEntryReadOnlyAsync(sessionKey, { agentId });
      const sessionId = expectDefined(loaded.entry, "created session").sessionId;
      const target = { agentId, sessionKey, sessionId, storePath: loaded.storePath };
      const selected = (who: keyof typeof events, event: string) =>
        events[who].flatMap((frame) => {
          const payload = asOptionalRecord(frame.payload);
          return frame.event === event && payload?.sessionKey === sessionKey ? [payload] : [];
        });
      const placements = (who: keyof typeof events) =>
        selected(who, "sessions.changed").filter((p) => p.reason === "placement");
      const fence = async () => {
        await Promise.all(
          [sender, invited, gateway.client].map((peer) =>
            peer.request("sessions.list", { agentId }, rpc),
          ),
        );
      };
      await flushPendingSessionsChangedEvents();
      emitSessionLifecycleEvent({ agentId, sessionKey, reason: "placement", scope: "runtime" });
      await vi.waitFor(() => expect(placements("sender")).toHaveLength(1));
      await fence();
      expect(placements("invited")).toEqual([]);
      const database = openOpenClawStateDatabase();
      const store = createWorkerSessionPlacementStore({ database });
      const environmentId = "roster-machine";
      const profileId = "roster-profile";
      seedAttachedPlacementEnvironment(database, {
        environmentId,
        sessionId,
        ownerEpoch: 7,
        profileId,
      });
      const requested = await store.startDispatch({ agentId, sessionKey, sessionId });
      await store.transition({
        sessionId,
        from: "requested",
        to: "provisioning",
        expectedGeneration: requested.generation,
        patch: { environmentId },
      });
      const machineShapeNotifications = { onChanged: (_profileId: string) => {} };
      const kernel = await expectDefined(kernels.mock.results.at(-1)?.value, "started Gateway");
      const warn = vi.fn();
      const metadata = subscribeGatewayWorkerPlacementMetadataChanges({
        placements: store,
        environments: { machineShapeNotifications },
        runnerAvailability: { read: () => undefined, version: () => 0 },
        getSessionChangeContext: () => kernel.gatewayRequestContext,
        warn,
      });
      try {
        machineShapeNotifications.onChanged(profileId);
        await vi.waitFor(() => expect(placements("sender")).toHaveLength(2));
      } finally {
        await metadata.stop();
      }
      expect(warn).not.toHaveBeenCalled();
      await fence();
      expect(placements("guest")).toEqual([]);
      expect.soft(placements("invited").map((p) => p.sessionId)).toEqual([sessionId]);
      await invited.request("sessions.subscribe", { eventSessionKeys: [] }, rpc);
      await sender.request("sessions.messages.subscribe", { key: sessionKey }, rpc);
      const ids: string[] = [];
      for (const id of ["success", "partial"]) {
        const message = createNestedToolActivity({
          runId: "roster-run",
          scopeId: "roster-scope",
          afterEntryId: null,
          startOrder: ids.length,
          toolCallId: id,
          toolName: "agents_wait",
          input: { ids: ["child-run", "other-run"] },
          isError: false,
          startedAt: Date.now(),
          timestamp: Date.now(),
          result: {
            content: [{ type: "text", text: "Synthetic collection" }],
            details: {
              completed: [
                { runId: "child-run", sessionKey: "agent:main:subagent:fixture", status: "done" },
              ],
              errors: id === "partial" ? [{ runId: "other-run", error: "not_found" }] : [],
            },
          },
        });
        expect(message.details.subagentCollectionErrors).toBe(id === "partial" ? 1 : undefined);
        await persistSessionTranscriptTurn(target, {
          touchSessionEntry: true,
          messages: [{ eventId: id, message }],
          onMessageCommitted: ({ messageId }) => {
            ids.push(messageId);
          },
        });
        await vi.waitFor(() =>
          expect(selected("sender", "session.message").map((p) => p.messageId)).toEqual(ids),
        );
      }
      expect(ids).toHaveLength(2);
      await fence();
      const notices = selected("invited", "session.message");
      expect(selected("guest", "session.message")).toEqual([]);
      expect.soft(notices.map((p) => p.messageId)).toEqual(ids.slice(1));
      expect(notices.every((p) => !Object.hasOwn(p, "message"))).toBe(true);
    },
    { invitedCaps: [GATEWAY_CLIENT_CAPS.ROSTER_MESSAGE_BODIES_OPTIONAL] },
  );
});
