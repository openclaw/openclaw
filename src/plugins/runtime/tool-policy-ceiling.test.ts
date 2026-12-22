import path from "node:path";
import { afterAll, expect, it } from "vitest";
import { replaceSessionEntry } from "../../config/sessions/session-accessor.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import { useSessionStoreTempDirs } from "../../test-utils/session-state-cleanup.js";
import { readToolPolicyCeilingOrigin } from "./tool-policy-ceiling.js";

const sessionDirs = useSessionStoreTempDirs(afterAll, "openclaw-tool-policy-ceiling-");

it("caps only with a requesting group's recorded conversation", async () => {
  const storePath = path.join(sessionDirs.make(), "sessions.json");
  const cfg = { session: { store: storePath } };
  const write = (sessionKey: string, patch: Partial<SessionEntry>) =>
    replaceSessionEntry({ storePath, sessionKey }, {
      sessionId: `${sessionKey}-session`,
      updatedAt: Date.now(),
      ...patch,
    } as SessionEntry);
  const group = "agent:main:discord:channel:ops";
  const direct = "agent:main:telegram:direct:3333";
  await write(group, {
    chatType: "channel",
    groupId: "ops",
    groupChannel: "#ops",
    space: "guild-1",
  });
  await write(direct, { chatType: "direct" });
  const thread = "agent:main:discord:channel:246:thread:777";
  await write(thread, { chatType: "channel", groupId: "777" });

  expect(await readToolPolicyCeilingOrigin(cfg, group)).toEqual({
    sessionKey: group,
    chatType: "channel",
    groupId: "ops",
    groupChannel: "#ops",
    groupSpace: "guild-1",
  });
  // A thread without its own entry falls back to the parent channel's entry.
  expect(await readToolPolicyCeilingOrigin(cfg, thread)).toMatchObject({
    groupId: "777",
    groupParentId: "246",
  });
  expect(await readToolPolicyCeilingOrigin(cfg, direct)).toBeUndefined();
  expect(await readToolPolicyCeilingOrigin(cfg, undefined)).toBeUndefined();
});
