import { afterAll, afterEach, expect, it } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { openOpenClawAgentDatabase } from "./openclaw-agent-db.js";
import { openOpenClawStateDatabase } from "./openclaw-state-db.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);
const removed: { isOpen: boolean }[] = [];
const posixIt = it.skipIf(process.platform === "win32");
afterAll(() => {
  expect(removed.filter((db) => db.isOpen)).toEqual([]);
});

posixIt("closes databases whose directory was removed by test cleanup", () => {
  const env = { ...process.env, OPENCLAW_STATE_DIR: tempDirs.make("removed-databases-") };
  const opened = [
    openOpenClawStateDatabase({ env }).db,
    openOpenClawAgentDatabase({ agentId: "main", env }).db,
  ];
  expect(opened.map((db) => db.isOpen)).toEqual([true, true]);
  removed.push(...opened);
});
