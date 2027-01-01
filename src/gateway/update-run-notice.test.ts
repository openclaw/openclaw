import { expectDefined } from "@openclaw/normalization-core";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { captureRuntimeConfigAsyncReader } from "../config/io.runtime.js";
import {
  loadTranscriptEvents,
  upsertSessionEntryCore,
} from "../config/sessions/session-accessor.js";
import { withOwnedSessionTranscriptWrites } from "../config/sessions/transcript-write-context.js";
import { appendAssistantMessageToSessionTranscript } from "../config/sessions/transcript.js";
import { encodeRun } from "../infra/update-run-codec.js";
import {
  createUpdateRun,
  finishUpdateRun,
  getUpdateRun,
  recordUpdateRunPhase,
  recordUpdateRunVerification,
} from "../infra/update-run-ledger.js";
import {
  createOpenClawTestState,
  type OpenClawTestState,
} from "../test-utils/openclaw-test-state.js";
import { createUpdateRunNotifier } from "./update-run-notice.runtime.js";

describe("host-owned update notices", () => {
  let state: OpenClawTestState;
  beforeEach(async () => {
    state = await createOpenClawTestState({ prefix: "openclaw-update-notice-" });
    await captureRuntimeConfigAsyncReader()();
  });
  afterEach(() => state.cleanup());
  const target = () => ({
    agentId: "main",
    sessionKey: "agent:main:main",
    sessionId: "update-session",
    storePath: state.statePath("agents", "main", "sessions", "sessions.json"),
  });
  const messages = async () =>
    (await loadTranscriptEvents(target())).filter(
      (event) => asOptionalRecord(event)?.type === "message",
    );
  const assistantMessage = (text: string) => ({
    message: { role: "assistant", content: [{ type: "text", text }] },
  });
  const seedSession = (lifecycleRevision?: string, updatedAt = 1) =>
    upsertSessionEntryCore(target(), {
      sessionId: target().sessionId,
      updatedAt,
      lifecycleRevision,
    });

  it.each(["origin", "startup"])(
    "keeps captured %s notices out of an internal transcript",
    async (source) => {
      await seedSession();
      const noticeThread = {
        channel: "telegram",
        to: "123",
        accountId: "work",
        threadId: "89",
        ownerId: "original-bot",
      };
      const initial = createUpdateRun({
        trigger: "chat",
        origin: {
          sessionKey: target().sessionKey,
          ...(source === "origin" ? { noticeThread } : {}),
        },
      });
      const finished = expectDefined(
        finishUpdateRun(initial.runId, { status: "succeeded" }),
        "finished update",
      );
      const restart =
        source === "startup"
          ? {
              kind: "update" as const,
              status: "ok" as const,
              ts: 123,
              stats: { noticeThread },
            }
          : undefined;
      const notify = await createUpdateRunNotifier(
        initial,
        () => ({}),
        {},
        undefined,
        undefined,
        restart,
      );
      expect(await notify(finished, "finished")).toEqual({ delivered: false, owned: true });
      expect(await messages()).toEqual([]);
      expect(getUpdateRun(initial.runId)?.verification.noticeDelivered).toBe(false);
    },
  );

  it.each([
    ["succeeded", "verifying", "OpenClaw updated."],
    ["failed", "requested", "OpenClaw couldn’t finish the update."],
    ["failed", "staging", "The update failed while preparing the update."],
    ["failed", "validating", "The update failed while validating the update."],
    ["failed", "repairing", "OpenClaw couldn’t finish the repair."],
    ["failed", "activating", "The update failed while activating."],
    [
      "recovered",
      "activating",
      "The update failed while activating. The previous version (2026.10.4) is still running.",
    ],
    ["failed", "restarting", "The update failed while restarting the Gateway."],
    ["failed", "verifying", "The update failed while checking Gateway readiness."],
  ] as const)("delivers only the %s outcome in %s", async (kind, phase, outcome) => {
    const recovered = kind === "recovered";
    const status = kind === "succeeded" ? "succeeded" : "failed";
    const version = "2026.10.4";
    await seedSession();
    const advice = "Run openclaw update status, then retry openclaw update.";
    const initial = createUpdateRun({
      trigger: "chat",
      before: { version },
      origin: { sessionKey: target().sessionKey, nextAction: advice },
    });
    recordUpdateRunPhase(initial.runId, phase);
    recordUpdateRunVerification(initial.runId, {
      port: 19123,
      versionMatch: false,
      recovery: { serviceRestartSafe: true, version, service: recovered ? "healthy" : undefined },
    });
    const finished = expectDefined(
      finishUpdateRun(initial.runId, {
        status,
        ...(status === "failed" ? { reason: "restart-unhealthy" } : {}),
      }),
      "finished update",
    );

    const notify = await createUpdateRunNotifier(initial, () => ({}), {});
    expect(await notify(finished, "finished")).toEqual({ delivered: true, owned: true });
    expect(await messages()).toMatchObject([
      assistantMessage(
        status === "failed"
          ? `${outcome}\n\n[Check Settings → Updates in the Control UI](/settings/updates)`
          : outcome,
      ),
    ]);
    expect(getUpdateRun(initial.runId)).toMatchObject({
      status,
      origin: { nextAction: advice },
      verification: { port: 19123, versionMatch: false, noticeDelivered: true },
    });
  });

  it.each([false, true])(
    "delivers after attempt disposal unless the session was replaced (%s)",
    async (replaced) => {
      await seedSession("admitted-session");
      const run = createUpdateRun({ trigger: "chat", origin: { sessionKey: target().sessionKey } });
      const notify = await createUpdateRunNotifier(run, () => ({}), {});
      if (replaced) {
        await seedSession("replacement-session", 2);
      }
      const result = await withOwnedSessionTranscriptWrites(
        {
          sessionTarget: target(),
          withTranscriptWrite: async () => {
            throw new Error("attempt disposed before transcript write");
          },
        },
        () => notify(run, "parking"),
      );
      expect(result).toEqual({ delivered: !replaced, owned: !replaced });
      expect(await messages()).toMatchObject(
        replaced
          ? []
          : [assistantMessage("⏳ Preparing to restart OpenClaw… The update is not complete yet.")],
      );
      if (!replaced) {
        expect(getUpdateRun(run.runId)?.steps).toContainEqual(
          expect.objectContaining({ step: "notice:activating", status: "completed" }),
        );
      }
      expect(getUpdateRun(run.runId)?.phase).toBe("requested");
    },
  );

  it.each([true, false])(
    "uses the requester, not a selected chat stored by an older Gateway (chat: %s)",
    async (chat) => {
      await seedSession();
      const run = createUpdateRun({
        trigger: "control-ui",
        origin: {
          sessionKey: target().sessionKey,
          deliveryContext: { channel: "webchat" },
          ...(chat ? { requester: { channel: "webchat" } } : {}),
        },
      });
      const verifying = recordUpdateRunPhase(run.runId, "verifying");
      const notify = await createUpdateRunNotifier(verifying, () => ({}), {});
      await notify(verifying, "verifying");
      const finished = finishUpdateRun(run.runId, { status: "failed" })!;
      const recovered = await createUpdateRunNotifier(finished, () => ({}), {});
      await recovered(finished, "finished");
      expect(await messages()).toHaveLength(chat ? 2 : 0);
    },
  );

  it("records a targetless milestone once across notifier recreation", async () => {
    const initial = createUpdateRun({ trigger: "cli" });
    const run = recordUpdateRunPhase(initial.runId, "verifying");
    const notify = await createUpdateRunNotifier(run, () => ({}), {});
    expect(await notify(run, "verifying")).toEqual({ delivered: false, owned: false });
    const skipped = expectDefined(getUpdateRun(run.runId), "skipped notice");
    expect(skipped.steps).toContainEqual(
      expect.objectContaining({ step: "notice:verifying", status: "skipped" }),
    );
    expect(skipped.verification.noticeDelivered).toBeUndefined();
    const recovered = await createUpdateRunNotifier(skipped, () => ({}), {});
    expect(await recovered(skipped, "verifying")).toEqual({ delivered: false, owned: false });
    expect(getUpdateRun(run.runId)).toEqual(skipped);
  });

  it.each(["succeeded", "failed", "skipped", "rolled-back"] as const)(
    "keeps stored completion steps through compaction for %s",
    async (status) => {
      const initial = createUpdateRun({ trigger: "cli" });
      const step = { step: "notice:finished", status: "skipped" as const };
      const finished = finishUpdateRun(initial.runId, {
        status,
        reason: "managed-service-handoff-already-running",
      })!;
      const compacted = encodeRun(
        {
          ...finished,
          steps: [
            ...finished.steps,
            step,
            ...Array.from({ length: 80 }, (_, index) => ({
              step: `warning:noise-${index}`,
              status: "completed" as const,
              detail: "x".repeat(2_000),
            })),
          ],
        },
        {},
      );
      expect(JSON.parse(compacted.steps_json)).toContainEqual(
        expect.objectContaining({ step: "notice:finished", status: "skipped" }),
      );
    },
  );

  it("delivers a final notice after an intermediate destination skip", async () => {
    const initial = createUpdateRun({
      trigger: "chat",
      origin: { sessionKey: target().sessionKey },
    });
    const verifying = recordUpdateRunPhase(initial.runId, "verifying");
    const before = await createUpdateRunNotifier(verifying, () => ({}), {});
    await before(verifying, "verifying");
    expect(getUpdateRun(initial.runId)?.verification.noticeDelivered).toBeUndefined();
    await seedSession();
    const finished = finishUpdateRun(initial.runId, { status: "succeeded" })!;
    const after = await createUpdateRunNotifier(finished, () => ({}), {});
    expect(await after(finished, "finished")).toEqual({ delivered: true, owned: true });
    expect(await messages()).toHaveLength(1);
  });

  it.each([
    "legacy",
    "recovered",
    "kept-serving",
    "short",
    "native-readable",
    "recovery-guidance",
    "old-busy",
    "pending",
  ] as const)("reconciles only a previously admitted terminal completion (%s)", async (kind) => {
    const terminal = kind !== "pending";
    await seedSession();
    const initial = createUpdateRun({
      trigger: "chat",
      origin: { sessionKey: target().sessionKey },
    });
    const finished = expectDefined(
      finishUpdateRun(initial.runId, { status: "succeeded" }),
      "finished update",
    );
    const previousText =
      kind === "recovered"
        ? "⚠️ OpenClaw couldn't finish updating.\nThe previous version (2026.10.4) is still serving.\nUpdate failed while activating (managed-service-stop-failed).\nNext: Retry openclaw update."
        : kind === "short"
          ? "The update failed while activating. The previous version (2026.10.4) is still running.\n\n[Open Updates](/old/settings/updates)"
          : kind === "native-readable"
            ? "The update failed while activating. The previous version (2026.10.4) is still running.\n\n[Check Settings → Updates in the Control UI](/home/ops/settings/updates)"
            : kind === "kept-serving"
              ? "⚠️ OpenClaw couldn't finish updating.\nThe current version (2026.10.4) is still running.\nUpdate failed before the update started (managed-service-handoff-failed).\nNext: Retry openclaw update."
              : kind === "recovery-guidance"
                ? "The update didn’t start automatically. Check Settings → Updates in the OpenClaw app."
                : kind === "old-busy"
                  ? "A previous update still holds this installation."
                  : terminal
                    ? "⚠️ OpenClaw couldn't finish updating.\nFor details, open Settings → Updates in the OpenClaw app or run `openclaw update status` in your terminal."
                    : "🔁 Checking that OpenClaw is ready…";
    expect(
      await appendAssistantMessageToSessionTranscript({
        ...target(),
        expectedSessionId: target().sessionId,
        text: previousText,
        idempotencyKey: `update-run-finished:${initial.runId}`,
      }),
    ).toMatchObject({ ok: true });
    const notify = await createUpdateRunNotifier(initial, () => ({}), {});
    if (terminal) {
      expect(await notify(finished, "finished")).toEqual({ delivered: true, owned: true });
    } else {
      expect(await notify(finished, "finished")).toEqual({ delivered: false, owned: false });
    }
    expect(getUpdateRun(initial.runId)?.verification.noticeDelivered === true).toBe(terminal);
    expect(await messages()).toMatchObject([assistantMessage(previousText)]);
  });
});
