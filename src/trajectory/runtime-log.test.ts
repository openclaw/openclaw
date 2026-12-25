import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import {
  encodeLogRecord,
  publishTrajectoryLog,
  readLogRecord,
  readTrajectoryLog,
  trajectoryLogPath,
  visitTrajectoryLog,
  type LogRecord,
  type TrajectoryLogRange,
} from "./runtime-log.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);

it("preserves UTF-8 payloads and byte ranges across mixed log delimiters and chunks", async () => {
  const dir = tempDirs.make("trajectory-log-");
  const sessionId = "session-🦊";
  const file = trajectoryLogPath(path.join(dir, "agent.sqlite"), sessionId);
  const header = Buffer.from(JSON.stringify({ sessionId }) + "\n");
  const rows: Array<LogRecord & { payload: string }> = [
    {
      seq: 1,
      runId: "run-🌱",
      at: 1,
      observed: 2,
      bytes: 81_923,
      payload: JSON.stringify("🦊".repeat(20_480)),
    },
    { seq: 2, runId: "run", at: 1, observed: 2, bytes: 1, compressed: true, payload: "AQ==" },
  ];
  const record = ({ payload, ...metadata }: LogRecord & { payload: string }, separator: string) =>
    Buffer.from(JSON.stringify(metadata) + "\t" + payload + separator);
  const encoded = [record(rows[0]!, "\x1e"), record(rows[1]!, "\n")];
  await mkdir(path.dirname(file));
  await writeFile(file, Buffer.concat([header, ...encoded, Buffer.from('{"seq":3')]));

  const actual: LogRecord[] = [];
  const ranges: TrajectoryLogRange[] = [];
  await expect(
    visitTrajectoryLog(file, (id, row, range) => {
      expect(id).toBe(sessionId);
      actual.push(row);
      ranges.push(range);
    }),
  ).resolves.toEqual({ sessionId });
  expect(actual).toEqual(rows);
  const secondStart = header.length + encoded[0]!.length;
  expect(ranges.map(({ start, end }) => [start, end])).toEqual([
    [header.length, secondStart],
    [secondStart, secondStart + encoded[1]!.length],
  ]);
  const ranged: LogRecord[] = [];
  await visitTrajectoryLog(file, (_id, row) => ranged.push(row), ranges[1]);
  expect(ranged).toEqual(rows.slice(1));
});

it("preserves stored bytes when a compressed record is read and republished", async () => {
  const dir = tempDirs.make("trajectory-log-");
  const sessionId = "compressed";
  const file = trajectoryLogPath(path.join(dir, "agent.sqlite"), sessionId);
  const line = JSON.stringify({ text: "éclair 🦊 ".repeat(1024) });
  const record = await encodeLogRecord(
    { line, ts: "2026-01-01T00:00:00.000Z", type: "tool.result" },
    1,
    1,
  );
  expect(record.compressed).toBe("br");
  await publishTrajectoryLog(file, { sessionId, records: [record] }, () => {});
  const before = await readFile(file);

  const reopened = await readTrajectoryLog(file);
  expect(reopened?.records.map(readLogRecord)).toEqual([line]);
  await publishTrajectoryLog(file, reopened!, () => {});
  expect(await readFile(file)).toEqual(before);
});
