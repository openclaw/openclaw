import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { createOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import { getReplyPayloadMetadata } from "../reply-payload.js";
import { buildReplyMediaContextParams } from "./agent-runner-media-context.js";
import { createReplyMediaContext } from "./reply-media-paths.js";
import { createMockFollowupRun } from "./test-helpers.js";

let state: Awaited<ReturnType<typeof createOpenClawTestState>>;
beforeEach(async () => {
  state = await createOpenClawTestState({ layout: "state-only" });
});
afterEach(async () => {
  await state?.cleanup();
});

async function normalizeMainSessionReplyMedia(runtimePolicySessionKey?: string) {
  const config: OpenClawConfig = {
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
      runtimePolicySessionKey,
      messageProvider: "telegram",
      workspaceDir: state.workspaceDir,
      config,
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
  // The run's tools are sandboxed under the peer-scoped policy key, not the conversation key.
  const payload = await normalizeMainSessionReplyMedia("agent:main:telegram:default:direct:900");

  expect(payload.mediaUrls ?? []).toEqual([]);
  expect(getReplyPayloadMetadata(payload)?.assistantMediaFailures).toHaveLength(1);
});
