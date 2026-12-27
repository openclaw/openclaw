import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import type { OpenClawConfig } from "../config/config.js";
import {
  formatMemoryCalendarDay,
  isSameMemoryCalendarDay,
  resolveMemoryWorkspace,
  resolveMemoryWorkspaces,
} from "./workspace.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);
const workspace = (workspaceDir: string, ...agentIds: string[]) => ({ workspaceDir, agentIds });
it.each([
  ["returns no workspaces for an explicitly empty roster", { agents: { entries: {} } }, []],
  [
    "uses default agent fallback",
    { agents: { entries: { main: {} }, defaults: { workspace: "/workspace" } } },
    [workspace("/workspace", "main")],
  ],
] as const)("%s", (_name, cfg, expected) => {
  expect(resolveMemoryWorkspaces(cfg)).toEqual(expected);
});

it("canonicalizes agents and dedupes non-adjacent symlinks without a default owner", async () => {
  const root = tempDirs.make("openclaw-memory-workspace-");
  const dir = path.join(root, "workspace");
  const alias = path.join(root, "alias");
  const other = path.join(root, "other");
  await fs.mkdir(dir);
  await fs.symlink(dir, alias, process.platform === "win32" ? "junction" : "dir");
  const cfg: OpenClawConfig = {
    agents: {
      ownership: "explicit",
      entries: {
        "Team Alpha": { workspace: dir },
        "team-alpha": { workspace: dir },
        gamma: { workspace: other },
        beta: { workspace: alias },
      },
    },
  };
  expect(
    resolveMemoryWorkspaces(cfg, {
      primaryWorkspaceDir: "/main",
      primaryAgentId: "main",
    }),
  ).toEqual([
    workspace(dir, "team-alpha", "beta"),
    workspace(other, "gamma"),
    workspace("/main", "main"),
  ]);
  expect(resolveMemoryWorkspace(cfg, alias)).toEqual(workspace(dir, "team-alpha", "beta"));
});

it("preserves timezone-aware day selection and local fallback", () => {
  const epochMs = Date.parse("2026-04-02T06:30:00.000Z");
  const localDate = new Date(epochMs);
  const localDay = `${localDate.getFullYear()}-${String(localDate.getMonth() + 1).padStart(2, "0")}-${String(localDate.getDate()).padStart(2, "0")}`;
  for (const [timestamp, timezone, expected] of [
    [epochMs, "America/Los_Angeles", "2026-04-01"],
    [epochMs, "UTC", "2026-04-02"],
    [epochMs, "America/Los_Angeles", "2026-04-01"],
    [epochMs, "Invalid/Timezone", localDay],
    [epochMs, undefined, localDay],
    [Number.NaN, "America/Los_Angeles", "NaN-NaN-NaN"],
    [epochMs, "America/Los_Angeles", "2026-04-01"],
    [Date.parse("2026-04-02T07:00:00.000Z"), "America/Los_Angeles", "2026-04-02"],
  ] as const) {
    expect(formatMemoryCalendarDay(timestamp, timezone)).toBe(expected);
  }
  const sameDay = (first: string, second: string) =>
    isSameMemoryCalendarDay(Date.parse(first), Date.parse(second), "America/Los_Angeles");
  expect(sameDay("2026-04-02T06:30:00.000Z", "2026-04-02T06:50:00.000Z")).toBe(true);
  expect(sameDay("2026-04-02T06:59:59.000Z", "2026-04-02T07:00:00.000Z")).toBe(false);
});
