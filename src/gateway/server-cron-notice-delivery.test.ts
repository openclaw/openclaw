import "../test-utils/prepare-compiled-subprocesses.js";
import { expectDefined } from "@openclaw/normalization-core/expect";
import { expect, it, vi } from "vitest";
import * as sessionEventHandoff from "../auto-reply/reply/session-event-handoff.js";
import { getRuntimeConfigSnapshot, setRuntimeConfigSnapshot } from "../config/runtime-snapshot.js";
import { replaceSessionEntrySync } from "../config/sessions/session-accessor.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import type { CronServiceDeps } from "../cron/service/state.js";
import { peekSystemEvents } from "../infra/system-events.js";
import { readVisibleSessionTranscriptMessageEntries } from "../plugin-sdk/session-transcript-runtime.js";
import { captureSessionGeneration } from "../sessions/session-notice.js";
import { normalizeSessionDeliveryState } from "../utils/delivery-context.shared.js";
import { projectChatDisplayMessages } from "./chat-display-projection.core.js";
import * as cronJobTurnTarget from "./cron-job-turn-target.js";
import { createGatewayCronTargetResolver } from "./server-cron-targets.js";
import {
  createCronFixture,
  installRequesterCronAuthorityTestHooks,
  SESSION,
  SESSION_ID,
} from "./server-methods/requester-cron-authority.test-support.js";

await Promise.all([
  import("../auto-reply/dispatch.js"),
  import("../auto-reply/reply/get-reply-from-config.runtime.js").then((runtime) =>
    runtime.prewarmConfigDrivenReplyRuntime(),
  ),
]);
installRequesterCronAuthorityTestHooks();

const NOTICE = '⚠️ Automation "Health check" was auto-disabled: proof notice.';

async function readProjectedMessages(sessionKey: string) {
  const generation = await captureSessionGeneration({
    config: getRuntimeConfigSnapshot()!,
    agentId: "main",
    sessionKey,
  });
  const entries = await readVisibleSessionTranscriptMessageEntries({
    agentId: "main",
    sessionKey,
    sessionId: generation?.sessionId ?? SESSION_ID,
    ...(generation ? { storePath: generation.storePath } : {}),
  });
  return projectChatDisplayMessages(entries.map((entry) => entry.message));
}

async function shownNoticeRoles(
  sessionKey: string = SESSION,
  noticeTail = "was auto-disabled: proof notice.",
): Promise<unknown[]> {
  return (await readProjectedMessages(sessionKey))
    .filter((message) => JSON.stringify(message).includes(noticeTail))
    .map((message) => message.role);
}

async function createNoticeFixture(deps?: Parameters<typeof createCronFixture>[2]) {
  const config = {
    agents: { entries: { main: { model: "openai/gpt-4.1" } } },
    plugins: { enabled: false },
  } as OpenClawConfig;
  setRuntimeConfigSnapshot(config);
  const { context } = createCronFixture(undefined, config, deps);
  const job = await context.cron.add({
    name: "Health check",
    enabled: true,
    schedule: { kind: "every", everyMs: 3_600_000 },
    sessionTarget: "isolated",
    wakeMode: "next-heartbeat",
    payload: { kind: "agentTurn", message: "Check the dashboard." },
    delivery: { mode: "none" },
    owner: { agentId: "main", sessionKey: SESSION },
  });
  const resolver = createGatewayCronTargetResolver(process.env, { warn: vi.fn() }, () => context);
  const enqueueNotice = (text = NOTICE) =>
    resolver.enqueueSessionEvent(text, { agentId: "main", sessionKey: SESSION, jobId: job.id });
  return { context, job, enqueueNotice, resolver };
}

it("posts a scheduled job's sign-in notice to its owner without starting another model turn", async () => {
  const enqueue = vi.fn<NonNullable<CronServiceDeps["enqueueSessionEvent"]>>();
  const { context, job, resolver } = await createNoticeFixture({
    runIsolatedAgentJob: async () => ({
      status: "error",
      error: "Sign in again.",
      errorClassification: { kind: "reason", reason: "auth" },
    }),
    enqueueSessionEvent: enqueue,
  });
  enqueue.mockImplementation(resolver.enqueueSessionEvent);
  using handoff = vi
    .spyOn(sessionEventHandoff, "enqueueSessionEventForHost")
    .mockImplementation(() => {
      throw new Error("Sign-in notice started another model turn");
    });
  expect(await context.cron.run(job.id, "force")).toEqual({ ok: true, ran: true });
  expect(context.cron.getJob(job.id)?.state).toMatchObject({
    lastRunStatus: "error",
    lastErrorReason: "auth",
  });
  await vi.waitFor(() => expect(enqueue).toHaveBeenCalledOnce());
  await expect(enqueue.mock.results[0]?.value).resolves.toEqual({ ok: true });
  const text = [
    'Automation "Health check" failed',
    "OpenClaw couldn’t sign in to the model provider.",
    "Check the provider account under Models in the OpenClaw app.",
    "OpenClaw will check again on a later scheduled run.",
  ].join("\n");
  expect(enqueue).toHaveBeenCalledWith(
    text,
    expect.objectContaining({
      agentId: "main",
      sessionKey: SESSION,
      jobId: job.id,
      skipRepairAfterPost: true,
    }),
  );
  expect(await readProjectedMessages(SESSION)).toMatchObject([
    { role: "assistant", content: [{ type: "text", text }] },
  ]);
  expect(handoff).not.toHaveBeenCalled();
});

it("shows a cron system notice once when the owner conversation's model cannot run", async () => {
  const { enqueueNotice } = await createNoticeFixture();
  const handoff = vi.spyOn(sessionEventHandoff, "enqueueSessionEventForHost");
  try {
    await enqueueNotice();
    const receipt = expectDefined(handoff.mock.results[0]?.value, "notice receipt");
    const settled = await receipt.settled;
    expect(settled.status).not.toBe("completed");
    expect(await shownNoticeRoles()).toEqual(["assistant"]);
    expect(peekSystemEvents(SESSION)).toEqual([NOTICE]);
  } finally {
    handoff.mockRestore();
  }
});

it.each(["session replaced", "job removed"] as const)(
  "does not show a notice when its captured target is stale: %s",
  async (change) => {
    const { context, job, enqueueNotice } = await createNoticeFixture();
    const target = await cronJobTurnTarget.captureCronJobTurnTarget({
      job,
      agentId: "main",
      sessionKey: SESSION,
      context,
    });
    const capture = vi
      .spyOn(cronJobTurnTarget, "captureCronJobTurnTarget")
      .mockResolvedValue(target);
    try {
      if (change === "session replaced") {
        replaceSessionEntrySync(
          { sessionKey: SESSION },
          { sessionId: "replacement-session", lifecycleRevision: "replacement", updatedAt: 2 },
        );
      } else {
        await context.cron.remove(job.id);
      }
      const notice = `Cron stale-target proof: ${change}.`;
      const outcome = await enqueueNotice(notice);
      expect(await shownNoticeRoles(SESSION, notice)).toEqual([]);
      expect(outcome).toMatchObject({ ok: false });
      expect(peekSystemEvents(SESSION)).not.toContain(notice);
    } finally {
      capture.mockRestore();
    }
  },
);

it("declines the private notice and repair turn when the recorded conversation now resolves elsewhere", async () => {
  setRuntimeConfigSnapshot({ session: { scope: "global" } });
  const sessionKey = "agent:main:main";
  for (const key of [sessionKey, "global"]) {
    replaceSessionEntrySync(
      { agentId: "main", sessionKey: key },
      { sessionId: key === sessionKey ? "recorded" : "rebound", updatedAt: 1 },
    );
  }
  const resolver = createGatewayCronTargetResolver(process.env, { warn: vi.fn() });
  const handoff = vi.spyOn(sessionEventHandoff, "enqueueSessionEventForHost");
  try {
    expect(
      await resolver.enqueueSessionEvent(NOTICE, {
        jobId: "watcher",
        agentId: "main",
        sessionKey,
        deliver: false,
        requireExactSessionKey: true,
      }),
    ).toMatchObject({ ok: false });
    expect(await shownNoticeRoles(sessionKey)).toEqual([]);
    expect(await shownNoticeRoles("global")).toEqual([]);
    expect(handoff).not.toHaveBeenCalled();
  } finally {
    handoff.mockRestore();
  }
});

it("posts an upgrade question once without starting a model turn on retry", async () => {
  const { job, resolver } = await createNoticeFixture();
  using handoff = vi.spyOn(sessionEventHandoff, "enqueueSessionEventForHost");
  const text = "Do you want to turn Proactive check back on?";
  for (let attempt = 0; attempt < 2; attempt++) {
    expect(
      await resolver.enqueueSessionEvent(text, {
        agentId: "main",
        sessionKey: SESSION,
        jobId: job.id,
        noticeOnlyKey: `cron-proactive-opt-in:${job.id}`,
      }),
    ).toEqual({ ok: true });
  }
  expect(await shownNoticeRoles(SESSION, text)).toEqual(["assistant"]);
  expect(handoff).not.toHaveBeenCalled();
});

it("keeps the upgrade notice pending instead of notifying an unverified last sender", async () => {
  const { job, resolver } = await createNoticeFixture();
  using handoff = vi.spyOn(sessionEventHandoff, "enqueueSessionEventForHost");
  replaceSessionEntrySync(
    { agentId: "main", sessionKey: SESSION },
    {
      sessionId: SESSION_ID,
      updatedAt: 1,
      delivery: normalizeSessionDeliveryState({
        context: { channel: "telegram", to: "123456" },
        origin: { provider: "telegram", chatType: "direct" },
      }),
    },
  );
  const text = "Do you want to turn Proactive check back on?";
  expect(
    await resolver.enqueueSessionEvent(text, {
      agentId: "main",
      sessionKey: SESSION,
      jobId: job.id,
      noticeOnlyKey: `cron-proactive-opt-in:${job.id}`,
    }),
  ).toMatchObject({ ok: false });
  expect(await shownNoticeRoles(SESSION, text)).toEqual([]);
  expect(handoff).not.toHaveBeenCalled();
});
