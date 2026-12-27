import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { createOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import { getReplyPayloadMetadata } from "../reply-payload.js";
import { buildReplyMediaContextParams } from "./agent-runner-media-context.js";
import type { FollowupRun } from "./queue/types.js";
import { createReplyMediaContext } from "./reply-media-paths.js";
import { createMockFollowupRun } from "./test-helpers.js";

let state: Awaited<ReturnType<typeof createOpenClawTestState>>;
beforeEach(async () => {
  state = await createOpenClawTestState({ layout: "state-only" });
});
afterEach(async () => {
  await state?.cleanup();
});

async function normalizeMainSessionReplyMedia(
  run: Partial<FollowupRun["run"]> = {},
  tools?: OpenClawConfig["tools"],
) {
  const config: OpenClawConfig = {
    tools,
    agents: {
      defaults: {
        sandbox: {
          mode: "non-main",
          scope: "session",
          workspaceAccess: "none",
          workspaceRoot: state.path("sandboxes"),
        },
      },
    },
  };
  const hostFile = path.join(state.workspaceDir, "notes.txt");
  await fs.writeFile(hostFile, "host workspace bytes");
  const followupRun = createMockFollowupRun({
    run: {
      sessionKey: "agent:main:main",
      messageProvider: "telegram",
      workspaceDir: state.workspaceDir,
      config,
      ...run,
    },
  });
  return await createReplyMediaContext(
    buildReplyMediaContextParams(followupRun, "agent:main:main", config),
  ).normalizePayload({ text: "Here it is.", mediaUrls: [hostFile] });
}

it("stages host media for an unsandboxed main-session run", async () => {
  const payload = await normalizeMainSessionReplyMedia();

  assert(payload.mediaUrl);
  expect(await fs.readFile(payload.mediaUrl, "utf8")).toBe("host workspace bytes");
});

it("keeps host media from a sandboxed direct chat that shares the main session", async () => {
  const payload = await normalizeMainSessionReplyMedia({
    runtimePolicySessionKey: "agent:main:telegram:default:direct:900",
  });

  expect(payload.mediaUrls ?? []).toEqual([]);
  expect(getReplyPayloadMetadata(payload)?.assistantMediaFailures).toHaveLength(1);
});

const toolPolicyCeilingOrigin = {
  sessionKey: "agent:main:main",
  messageProvider: "telegram",
  chatType: "direct",
  conversationId: "2222",
  senderId: "2222",
} as const;

it.each([
  {
    name: "resumed turn",
    run: {
      internalEventExecution: { toolPolicyCeilingOrigin, onStarted: vi.fn(), onTerminal: vi.fn() },
    },
  },
  { name: "follow-up of a resumed turn", run: { sessionEventOrigin: { toolPolicyCeilingOrigin } } },
])("keeps host media the original sender may not read from a $name's reply", async ({ run }) => {
  const payload = await normalizeMainSessionReplyMedia(run, {
    toolsBySender: { "id:2222": { deny: ["read"] } },
  });

  expect(payload.mediaUrls ?? []).toEqual([]);
  expect(getReplyPayloadMetadata(payload)?.assistantMediaFailures).toHaveLength(1);
});
