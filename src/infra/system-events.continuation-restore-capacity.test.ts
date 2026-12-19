import { readFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { flushLogger, setLoggerOverride } from "../logging/logger.js";
import { withTestDir } from "../test-helpers/temp-dir.js";
import {
  consumeSelectedSystemEventEntries,
  drainSystemEventEntries,
  enqueueRequiredSystemEventEntry,
  peekSystemEventEntries,
  resetSystemEventsForTest,
  restoreConsumedSystemEventEntries,
} from "./system-events.js";

afterEach(resetSystemEventsForTest);

it("keeps a full pool's trace open while restored occurrences are still queued", async () => {
  await withTestDir({ prefix: "system-event-restore-trace-" }, async (dir) => {
    const file = path.join(dir, "events.log");
    const sessionKey = "agent:main:restore-trace";
    setLoggerOverride({ level: "info", consoleLevel: "silent", file });
    try {
      for (let index = 0; index < 20; index++) {
        expect(enqueueRequiredSystemEventEntry(`Wake ${index}`, { sessionKey })).not.toBeNull();
      }
      expect(() => enqueueRequiredSystemEventEntry("Refused", { sessionKey })).toThrow(
        "queue is full",
      );
      const consumed = consumeSelectedSystemEventEntries(
        sessionKey,
        peekSystemEventEntries(sessionKey).slice(0, 2),
      );
      expect(consumed).toHaveLength(2);
      restoreConsumedSystemEventEntries(sessionKey, consumed);
      expect(peekSystemEventEntries(sessionKey)).toHaveLength(20);
      expect(drainSystemEventEntries(sessionKey)).toHaveLength(20);
      await flushLogger();
      const logs = (await readFile(file, "utf8"))
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line)["1"]);
      const emptied = logs.filter((log) => log.depth === 0);
      expect(emptied).toHaveLength(1);
      expect(emptied[0]).toMatchObject({
        accepted: 22,
        refused: 1,
        terminal: { retired: 2, drained: 20, adopted: 0, cancelled: 0, replaced: 0 },
      });
    } finally {
      setLoggerOverride(null);
    }
  });
});
