import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, expect, it } from "vitest";
import { useAutoCleanupTempDirTracker } from "../helpers/temp-dir.js";

const dirs = useAutoCleanupTempDirTracker(afterEach);
it("exports the first failed action, not its private prose or an unconfirmed replacement", () => {
  const dir = dirs.make("qa-restart-evidence-");
  const leaf = path.join(dir, "flow");
  const logs = path.join(leaf, "artifacts/gateway-runtime");
  fs.mkdirSync(logs, { recursive: true });
  const id = "gateway-restart-full-access-live";
  const row = {
    evidenceOccurrenceId: "2927c7c0-c03a-48d2-ba4d-1772ef304c0d",
    status: "fail",
    steps: [
      { status: "fail", details: "PRIVATE first" },
      { status: "fail", details: "PRIVATE later" },
    ],
    restartTrace: { failedAction: { id: "2.14", kind: "assertion" }, turn: "session-model-output" },
  };
  const time = (s: number) => new Date(s * 1000).toISOString();
  const summary = {
    run: { status: "completed", scenarioIds: [id] },
    scenarios: [row],
    metrics: {
      gatewayProcessRssSamples: ["start", "finish"].map((b, i) => ({
        label: "scenario:" + id + ":" + b,
        at: time(i ? 5 : 2),
      })),
    },
  };
  for (const base of [dir, leaf]) {
    fs.writeFileSync(path.join(base, "qa-suite-summary.json"), JSON.stringify(summary));
  }
  const log = (s: number, msg: string) => time(s) + " [gateway] " + msg;
  const lines = [
    log(1, "http server listening (initial)"),
    log(3, "restart mode: in-process restart"),
    log(4, "http server listening (replacement)"),
    log(6, "received SIGTERM; shutting down"),
  ];
  const collect = () => {
    fs.writeFileSync(path.join(logs, "gateway.stdout.log"), lines.join("\n"));
    const output = execFileSync(
      process.execPath,
      [
        fileURLToPath(new URL("../../scripts/qa/restart-evidence.mjs", import.meta.url)),
        path.join(dir, "missing"),
        dir,
      ],
      { encoding: "utf8" },
    );
    expect(output).not.toContain("PRIVATE");
    return JSON.parse(output);
  };
  const [pinned, , recovery] = collect();
  expect(pinned).toMatchObject({
    status: "unknown",
    turn: { occurred: null },
    gatewayRestarts: { count: null },
  });
  expect(recovery).toMatchObject({
    firstFailure: { step: 1, action: "2.14", class: "assertion" },
    turn: { occurred: true },
    gatewayRestarts: { count: 1 },
  });
  lines.splice(2, 1);
  expect(collect()[2].gatewayRestarts.count).toBeNull();
});
