import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { bindHarnessReplyMedia } from "./reply-media.js";

describe("bindHarnessReplyMedia", () => {
  it("applies the admitted group's read deny to reply media in a forked session", async () => {
    const workspaceDir = await fs.mkdtemp(path.join(os.tmpdir(), "harness-reply-media-"));
    await fs.writeFile(path.join(workspaceDir, "plans.txt"), "plans\n");
    const readWorkspaceFile = vi.fn(async () => Buffer.from("plans\n"));
    const prepare = bindHarnessReplyMedia({
      attempt: {
        workspaceDir,
        sessionKey: "agent:main:fork:7a0f6c7e-61b5-4d0e-9d1f-0a4f2f1f3c55",
        messageProvider: "telegram",
        chatType: "group",
        groupId: "-1001000000001",
      },
      config: {
        channels: { telegram: { groups: { "-1001000000001": { tools: { deny: ["read"] } } } } },
      },
      assertActive: () => {},
      signal: new AbortController().signal,
    });
    const result = await prepare?.({
      kind: "payload",
      payload: { text: `MEDIA:${path.join(workspaceDir, "plans.txt")}` },
      readWorkspaceFile,
    });
    expect(readWorkspaceFile).not.toHaveBeenCalled();
    expect(result?.kind === "payload" ? (result.payload.mediaUrls ?? []) : undefined).toEqual([]);
  });
});
