import { expectDefined } from "@openclaw/normalization-core";
import { expect, it, vi } from "vitest";
import type { AdmittedRunOperatorAuthority } from "../agents/admitted-run-context.js";
import { captureExecRequesterSource } from "../agents/bash-tools.exec-notify.js";
import { captureSessionEventTargetForHost } from "../auto-reply/reply/session-event-handoff.js";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "../config/runtime-snapshot.js";
import { readSessionEntryReadOnlyInWorker } from "../config/sessions/session-entry-read-runtime.js";
import { withPluginRuntimeGatewayRequestScope } from "../plugins/runtime/gateway-request-scope.js";
import type { ReplyOperation } from "../sessions/session-controller.contracts.js";
import {
  guardBrowserChannel,
  setOpenClawIdTunnelPrincipalLookup,
  type OpenClawIdTunnelPrincipal,
} from "./openclaw-id/tunnel-principal.js";
import type { QueuedOperatorRecoverySource } from "./operator-run-recovery-source.codec.js";
import {
  captureChatRunRecoveryStart,
  captureOrdinaryOperatorRecoverySource,
  captureQueuedOperatorRecoverySource,
} from "./operator-run-recovery-source.js";
import {
  restoreGatewayQueuedOperatorRecovery,
  restoreScheduledAutomationOperator,
} from "./operator-run-recovery.js";
import { withRecovery, type RecoveryFixture } from "./operator-run-recovery.test-support.js";
import { recordSessionOperatorSource } from "./session-operator-sources.js";
import { captureSessionRestartOperatorSource } from "./session-restart-requester-source.js";

// The restart saver reads a live run's restrictions; this run has none.
vi.mock("../sessions/session-controller.message-injection.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../sessions/session-controller.message-injection.js")>()),
  readReplyOperationPermissionCeiling: () => undefined,
  readReplyOperationAdmittedTurn: () => undefined,
}));

type Save = (
  authority: AdmittedRunOperatorAuthority,
  fixture: RecoveryFixture,
) => Promise<QueuedOperatorRecoverySource | undefined> | QueuedOperatorRecoverySource | undefined;

const savers: Array<[string, Save, refusal?: string]> = [
  ["shared ordinary capture", (authority) => captureOrdinaryOperatorRecoverySource(authority)],
  [
    "background command wake",
    async (operatorAuthority, { context, target }) =>
      captureExecRequesterSource(
        await withPluginRuntimeGatewayRequestScope({ context, isWebchatConnect: () => false }, () =>
          captureSessionEventTargetForHost(target.agentId, target.sessionKey, {
            operatorAuthority,
          }),
        ),
      ),
  ],
  [
    "session restart",
    (operatorAuthority) =>
      captureSessionRestartOperatorSource({
        personalToolParticipants: { resolve: () => ({ operatorAuthority }) },
      } as unknown as ReplyOperation),
  ],
  [
    "chat restart marker",
    (authority, { entry }) =>
      captureChatRunRecoveryStart({
        runId: "run",
        sessionKey: "agent:main:dashboard:saved-copy",
        entry,
        authority,
        originatingChannel: "webchat",
      })?.resumeAfterRestart.admittedSource,
  ],
  [
    "session principal source",
    async (authority, { target }) => {
      await recordSessionOperatorSource({
        ...target,
        authority,
        log: { warn: (message) => expect.fail(message) },
      });
      const entry = await readSessionEntryReadOnlyInWorker(target);
      const snapshot = entry?.operatorSources?.[authority.profileId];
      return snapshot && { kind: "gateway", snapshot };
    },
    "role-denies",
  ],
];

it.each(savers)(
  "%s keeps v2 automation authority out of ordinary recovery",
  async (_name, save, refusal = "requester-source-unavailable") => {
    const grant = { v: 2, clawId: "claw", generation: "g1", grantId: "owner-grant" } as const;
    const browser: OpenClawIdTunnelPrincipal = Object.freeze({
      kind: "owner",
      peerKey: `iroh:${"ab".repeat(32)}`,
      authority: grant,
    });
    guardBrowserChannel(browser, () => true);
    setOpenClawIdTunnelPrincipalLookup(
      () => undefined,
      undefined,
      () => grant,
    );
    try {
      await withRecovery(
        async (fixture) => {
          setRuntimeConfigSnapshot({});
          const common = { context: fixture.context, assertCurrent() {} };
          const stored = async (authority: AdmittedRunOperatorAuthority) =>
            structuredClone((await save(authority, fixture)) ?? { kind: "unavailable" });
          const scheduled = await restoreScheduledAutomationOperator({
            ...common,
            source: { kind: "gateway", snapshot: fixture.snapshot },
          });
          try {
            await expect(
              restoreGatewayQueuedOperatorRecovery({
                ...common,
                source: await stored(scheduled.authority),
              }),
            ).rejects.toMatchObject({ refusal });
            // Work the live run starts, and automations it creates, keep their real source.
            const live = await restoreGatewayQueuedOperatorRecovery({
              ...common,
              source: { kind: "unavailable" },
              liveAuthority: scheduled.authority,
            });
            expect(live.authority.originStartGrant).toBe("operator.cron");
            live.release();
            expect(captureQueuedOperatorRecoverySource(scheduled.authority)?.kind).toBe("gateway");
          } finally {
            scheduled.release();
          }
          const person = expectDefined(await fixture.restore(), "person's own work");
          try {
            const own = await restoreGatewayQueuedOperatorRecovery({
              ...common,
              source: await stored(person.authority),
            });
            expect(own.authority.profileId).toBe(person.authority.profileId);
            own.release();
          } finally {
            person.release();
          }
        },
        { openclawIdPrincipal: browser },
      );
    } finally {
      setOpenClawIdTunnelPrincipalLookup(undefined);
      clearRuntimeConfigSnapshot();
    }
  },
);
