import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { listOrphanAgentDirs } from "./doctor-state-integrity.orphan-dirs.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);
const cfg: OpenClawConfig = { agents: { ownership: "explicit", entries: { work: {} } } };

function state(...dirs: string[]) {
  const root = tempDirs.make("doctor-freeze-orphans-");
  for (const dir of dirs) {
    fs.mkdirSync(path.join(root, "agents", dir), { recursive: true });
  }
  return root;
}

describe("freeze: orphan agent folders", () => {
  it("lists former folders in order and leaves configured ones out (holds steady)", () => {
    const root = state("zed/agent", "Old/agent", "work/agent");
    expect(listOrphanAgentDirs(cfg, root)).toEqual([
      { dirName: "Old", agentId: "old" },
      { dirName: "zed", agentId: "zed" },
    ]);
    expect(fs.existsSync(path.join(root, "agents", "Old", "agent"))).toBe(true);
  });

  it("ignores a folder that only holds sessions (holds steady)", () => {
    expect(listOrphanAgentDirs(cfg, state("old/sessions"))).toEqual([]);
  });

  it("is quiet without an agents folder (holds steady)", () => {
    expect(listOrphanAgentDirs(cfg, state())).toEqual([]);
  });

  it("reports an unreadable agents root to the caller (holds steady)", () => {
    const root = state();
    fs.writeFileSync(path.join(root, "agents"), "not a directory");
    const seen: string[] = [];
    expect(listOrphanAgentDirs(cfg, root, (pathname) => seen.push(pathname))).toEqual([]);
    expect(seen).toEqual([path.join(root, "agents")]);
  });
});
