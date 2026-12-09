import { readFile } from "node:fs/promises";
import path from "node:path";
import type { Page } from "playwright";
import { afterEach, expect, it, vi } from "vitest";
import { startTranscriptLayoutAudit } from "../../scripts/lib/control-ui-transcript-layout-audit.ts";
import { useAutoCleanupTempDirTracker } from "../helpers/temp-dir.js";

const temporary = useAutoCleanupTempDirTracker(afterEach);

it("writes screencast frame timestamps in Unix seconds", async () => {
  const directory = temporary.make("transcript-layout-");
  const page = {
    evaluateHandle: vi.fn().mockResolvedValue({
      evaluate: vi.fn().mockResolvedValue({}),
      dispose: vi.fn(),
    }),
    screencast: {
      start: ({ onFrame }: NonNullable<Parameters<Page["screencast"]["start"]>[0]>) =>
        onFrame?.({
          data: Buffer.from("frame"),
          timestamp: 1_768_000_000_125,
          viewportWidth: 1440,
          viewportHeight: 1000,
        }),
      stop: vi.fn(),
    },
  } as unknown as Page;

  const audit = await startTranscriptLayoutAudit(page, directory, "trace", "chromium");
  await audit.finish();

  const report = JSON.parse(
    await readFile(path.join(directory, "trace.transcript-layout.json"), "utf8"),
  );
  expect(report.images).toEqual([
    { file: "frame-0000.jpg", timestamp: 1_768_000_000.125, deviceWidth: 1440, deviceHeight: 1000 },
  ]);
});
