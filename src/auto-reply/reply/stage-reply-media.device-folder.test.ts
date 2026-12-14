import fs from "node:fs/promises";
import path from "node:path";
import { expect, it } from "vitest";
import type { SessionEntry } from "../../config/sessions/types.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { cleanOldMedia } from "../../media/store.js";
import {
  createSandboxMediaContexts,
  withSandboxMediaTempHome as withHome,
} from "../stage-sandbox-media.test-harness.js";
import { stageReplyMedia } from "./stage-reply-media.js";

async function stage(
  home: string,
  sessionEntry: SessionEntry,
  sessionKey = "agent:main:main",
  cfg: OpenClawConfig = {},
) {
  const source = path.join(home, ".openclaw", "media", "inbound", "synthetic.png");
  await fs.mkdir(path.dirname(source), { recursive: true });
  await fs.writeFile(source, sessionEntry.sessionId);
  const workspaceDir = path.join(home, "workspace");
  const contexts = createSandboxMediaContexts(source);
  const result = await stageReplyMedia({
    ...contexts,
    cfg,
    agentId: "main",
    sessionKey,
    workspaceDir,
    sessionEntry,
  });
  return { source, workspaceDir, ctx: contexts.ctx, result };
}

const entry: SessionEntry = { sessionId: "session", updatedAt: 1 };

it("keeps device-folder media in managed storage instead of the Gateway workspace", () =>
  withHome("device-folder-media-", async (home) => {
    const { source, workspaceDir, ctx, result } = await stage(home, {
      ...entry,
      deviceFolder: { deviceId: "device", path: "/folder" },
    });

    expect(result.staged.size).toBe(0);
    expect(ctx.media?.[0]?.path).toBe(source);
    await expect(fs.stat(workspaceDir)).rejects.toMatchObject({ code: "ENOENT" });
  }));

it("keeps host inputs readable per session without populating the shared workspace", () =>
  withHome("gateway-media-", async (home) => {
    const first = await stage(home, entry, "agent:main:direct:first");
    const second = await stage(home, { ...entry, sessionId: "second" }, "agent:main:direct:second");
    const firstPath = first.result.staged.get(0)!;
    expect(await fs.readFile(firstPath, "utf8")).toBe("session");
    expect(await fs.readFile(second.result.staged.get(0)!, "utf8")).toBe("second");
    expect(first.ctx.media?.[0]?.workspaceDir).not.toBe(second.ctx.media?.[0]?.workspaceDir);
    await expect(fs.stat(first.workspaceDir)).rejects.toMatchObject({ code: "ENOENT" });

    await fs.utimes(firstPath, 1, 1);
    await cleanOldMedia(3_600_000, { recursive: true, pruneEmptyDirs: true });
    await expect(fs.stat(firstPath)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(fs.readFile(second.result.staged.get(0)!, "utf8")).resolves.toBe("second");
  }));

it.each([
  {
    source: "session permissions",
    session: { ...entry, permissionMode: "workspace" as const },
    cfg: {},
  },
  { source: "tool configuration", session: entry, cfg: { tools: { fs: { workspaceOnly: true } } } },
])("keeps inputs readable when $source restricts tools to the workspace", ({ session, cfg }) =>
  withHome("workspace-media-", async (home) => {
    const { workspaceDir, result } = await stage(home, session, "agent:main:main", cfg);
    const staged = result.staged.get(0)!;
    expect(path.relative(workspaceDir, staged).split(path.sep)[0]).toBe("media");
    expect(await fs.readFile(staged, "utf8")).toBe("session");
  }),
);
