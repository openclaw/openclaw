import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readDesktopOverlay } from "./session-catalog-desktop.js";
import {
  desktopFixtureDataDir,
  writeDesktopMetadata,
} from "./session-catalog-desktop.test-support.js";
import type { DirtyDirectoryWatch } from "./session-catalog-tree-watch.js";

const createWatch = vi.hoisted(() => vi.fn());

vi.mock("./session-catalog-tree-watch.js", () => ({
  createDirtyDirectoryWatch: createWatch,
}));

function writeTitle(dataDir: string, title: string): Promise<void> {
  return writeDesktopMetadata(dataDir, "fixture", { cliSessionId: "fixture-session", title });
}

describe("Claude Desktop overlay cache", () => {
  let home: string;
  let now: number;
  let dirty: "all" | Set<string>;
  let watch: DirtyDirectoryWatch;
  let closeWatch = vi.fn(async () => {});

  beforeEach(async () => {
    home = await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-desktop-overlay-"));
    vi.stubEnv("LOCALAPPDATA", path.join(home, "other-profile"));
    now = Date.UTC(2026, 0, 1);
    dirty = new Set();
    closeWatch = vi.fn(async () => {});
    watch = {
      takeDirty: () => dirty,
      close: closeWatch,
    };
    createWatch.mockReset().mockReturnValue(watch);
    vi.spyOn(performance, "now").mockImplementation(() => now);
  });

  afterEach(async () => {
    await watch.close();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    await fs.rm(home, { recursive: true, force: true });
  });

  it("retains clean coverage but refreshes metadata when watch coverage becomes unknown", async () => {
    const dataDir = desktopFixtureDataDir(home);
    await writeTitle(dataDir, "Before");
    const first = await readDesktopOverlay(home);
    expect(first.active.get("fixture-session")?.title).toBe("Before");

    await writeTitle(dataDir, "After");
    expect(await readDesktopOverlay(home)).toBe(first);
    expect(first.active.get("fixture-session")?.title).toBe("Before");

    dirty = "all";
    const refreshed = await readDesktopOverlay(home);
    expect(refreshed.active.get("fixture-session")?.title).toBe("After");
  });

  it("discovers a new Windows Desktop store at the sixty-second backstop", async () => {
    vi.spyOn(process, "platform", "get").mockReturnValue("win32");
    vi.spyOn(os, "homedir").mockReturnValue(home);
    const localAppData = path.join(home, "redirected-local-app-data");
    vi.stubEnv("LOCALAPPDATA", localAppData);
    const absent = await readDesktopOverlay(home);
    expect(absent.active.size).toBe(0);
    expect(closeWatch.mock.calls).toHaveLength(createWatch.mock.calls.length);

    await writeTitle(
      path.join(localAppData, "Claude-Data", "anthropicpbc.claude_fnn82j28hfe8t"),
      "Created",
    );
    now += 59_999;
    expect(await readDesktopOverlay(home)).toBe(absent);

    now += 1;
    const refreshed = await readDesktopOverlay(home);
    expect(refreshed.active.get("fixture-session")?.title).toBe("Created");
  });
});
