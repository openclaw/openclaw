import fs from "node:fs/promises";
import path from "node:path";
import { beforeEach, expect, it, vi } from "vitest";
import type { SessionEntry } from "../../config/sessions/types.js";
import {
  createSandboxMediaContexts,
  createSandboxMediaStageConfig,
  createSandboxWorkspacePreparation,
  withSandboxMediaTempHome as withHome,
} from "../stage-sandbox-media.test-harness.js";
import { stageReplyMedia } from "./stage-reply-media.js";

const workspace = vi.hoisted(() => vi.fn());
// mock-isolation: Staging decisions own synthetic workspaces without provisioning real sandboxes.
vi.mock("../../agents/sandbox/context.js", () => ({
  ensureSandboxWorkspaceForSession: workspace,
  prepareSandboxWorkspaceForSession: async (...args: unknown[]) =>
    createSandboxWorkspacePreparation(await workspace(...args)),
}));
beforeEach(() => {
  workspace.mockReset();
  workspace.mockResolvedValue(null);
});

async function stage(home: string, sessionEntry: SessionEntry) {
  const source = path.join(home, ".openclaw", "media", "inbound", "synthetic.png");
  await fs.mkdir(path.dirname(source), { recursive: true });
  await fs.writeFile(source, "image");
  const workspaceDir = path.join(home, "workspace");
  const contexts = createSandboxMediaContexts(source);
  const result = await stageReplyMedia({
    ...contexts,
    cfg: createSandboxMediaStageConfig(home),
    agentId: "main",
    sessionKey: "agent:main:main",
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

it("stages media into the workspace for Gateway-hosted sessions", () =>
  withHome("gateway-media-", async (home) => {
    const { workspaceDir, result } = await stage(home, entry);

    const staged = result.staged.get(0);
    expect(staged).toBeDefined();
    expect(await fs.readFile(path.resolve(workspaceDir, staged!), "utf8")).toBe("image");
  }));
