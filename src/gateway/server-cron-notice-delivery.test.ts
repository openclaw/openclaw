import "../test-utils/prepare-compiled-subprocesses.js";
import { expectDefined } from "@openclaw/normalization-core/expect";
import { expect, it, vi } from "vitest";
import * as sessionEventHandoff from "../auto-reply/reply/session-event-handoff.js";
import { getRuntimeConfigSnapshot, setRuntimeConfigSnapshot } from "../config/runtime-snapshot.js";
import { replaceSessionEntrySync } from "../config/sessions/session-accessor.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { peekSystemEvents } from "../infra/system-events.js";
import { readVisibleSessionTranscriptMessageEntries } from "../plugin-sdk/session-transcript-runtime.js";
import { captureSessionGeneration } from "../sessions/session-notice.js";
import { projectChatDisplayMessages } from "./chat-display-projection.core.js";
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

async function shownNoticeRoles(sessionKey: string = SESSION): Promise<unknown[]> {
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
  // Roles of what chat shows; JSON escapes the notice's quotes, so match its unquoted tail.
  return projectChatDisplayMessages(entries.map((entry) => entry.message))
    .filter((message) => JSON.stringify(message).includes("was auto-disabled: proof notice."))
    .map((message) => message.role);
}

it("shows a cron system notice once when the owner conversation's model cannot run", async () => {
  // The owner conversation runs on a provider with no usable account, like a signed-out one.
  const config = {
    agents: { entries: { main: { model: "openai/gpt-4.1" } } },
    plugins: { enabled: false },
  } as OpenClawConfig;
  setRuntimeConfigSnapshot(config);
  const { context } = createCronFixture(undefined, config);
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
  const handoff = vi.spyOn(sessionEventHandoff, "enqueueSessionEventForHost");
  try {
    await createGatewayCronTargetResolver(
      process.env,
      { warn: vi.fn() },
      () => context,
    ).enqueueSessionEvent(NOTICE, {
      agentId: "main",
      sessionKey: SESSION,
      jobId: job.id,
    });
    const receipt = expectDefined(handoff.mock.results[0]?.value, "notice receipt");
    const settled = await receipt.settled;
    expect(settled.status).not.toBe("completed");
    // Shown once, as the posted notice rather than the turn's input.
    expect(await shownNoticeRoles()).toEqual(["assistant"]);
    // The failed repair turn recorded no input, so the next turn gets the notice as context.
    expect(peekSystemEvents(SESSION)).toEqual([NOTICE]);
  } finally {
    handoff.mockRestore();
  }
});
it("posts a private notice only to the recorded transcript and declines its rebound repair turn", async () => {
  const config: OpenClawConfig = { session: { scope: "global" } };
  setRuntimeConfigSnapshot(config);
  const sessionKey = "agent:main:main";
  for (const key of [sessionKey, "global"]) {
    replaceSessionEntrySync(
      { agentId: "main", sessionKey: key },
      { sessionId: key === sessionKey ? "recorded" : "rebound", updatedAt: 1 },
    );
  }
  const enqueue = createGatewayCronTargetResolver(process.env, {
    warn: vi.fn(),
  }).enqueueSessionEvent;
  const handoff = vi.spyOn(sessionEventHandoff, "enqueueSessionEventForHost");
  try {
    expect(
      await enqueue(NOTICE, {
        jobId: "watcher",
        agentId: "main",
        sessionKey,
        deliver: false,
        requireExactSessionKey: true,
      }),
    ).toMatchObject({ ok: false });
    expect(await shownNoticeRoles(sessionKey)).toEqual(["assistant"]);
    expect(await shownNoticeRoles("global")).toEqual([]);
    expect(handoff).not.toHaveBeenCalled();
  } finally {
    handoff.mockRestore();
  }
});
