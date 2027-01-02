import { channel } from "node:diagnostics_channel";
import { performance } from "node:perf_hooks";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { afterEach, expect, it, vi } from "vitest";
import * as logging from "../../logging/logger.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import {
  applySessionEntryOperation,
  patchSessionEntryCore,
  patchSessionEntryTarget,
} from "./session-accessor.sqlite-entry.js";
import { createSessionCompoundWorkerFixture as fixture } from "./session-compound-worker.test-support.js";
import { describeSessionWriteCaller } from "./session-write-caller.js";

afterEach(() => vi.restoreAllMocks());

type Fixture = ReturnType<typeof fixture>;

async function recordContextTokensForCallerTest(f: Fixture) {
  await applySessionEntryOperation(
    f.scope,
    { kind: "fields", patch: { totalTokens: 42 } },
    { skipMaintenance: true, result: "none" },
  );
}

async function renameSessionForCallerTest(f: Fixture) {
  await patchSessionEntryCore(f.scope, () => ({ label: "renamed" }), { workerGuard: {} });
}

async function markTargetForCallerTest(f: Fixture) {
  await patchSessionEntryTarget({ ...f.scope, target: f.target }, () => ({ label: "target" }), {
    workerGuard: {},
  });
}

async function collectWrites(run: () => Promise<void>) {
  const events: Record<string, unknown>[] = [];
  const diagnostics = channel("openclaw.session.write");
  const collect = (event: unknown) => {
    if (isRecord(event)) {
      events.push(event);
    }
  };
  diagnostics.subscribe(collect);
  try {
    await run();
  } finally {
    diagnostics.unsubscribe(collect);
  }
  return events;
}

it.each([
  ["operation", "session-entry.patch", recordContextTokensForCallerTest],
  ["updater", "session-entry.patch", renameSessionForCallerTest],
  ["target", "session-entry-target.patch", markTargetForCallerTest],
] as const)(
  "names the code that queued a %s session entry write",
  async (_kind, operation, run) => {
    await withOpenClawTestState({ scenario: "minimal" }, async () => {
      const f = fixture();
      const events = await collectWrites(() => run(f));
      const write = events.find((event) => event.operation === operation);
      expect(write, JSON.stringify(events)).toBeDefined();
      expect(String(write?.caller).split(" < ")[0]).toBe(run.name);
    });
  },
);

it("names callers without local directories or runtime frames", () => {
  const captured = new Error("session write caller");
  captured.stack = [
    "Error: session write caller",
    "    at captureSessionWriteCaller (/home/someone/openclaw/dist/session-write-caller-a1.mjs:4:10)",
    "    at patchSessionEntryInScope (/home/someone/openclaw/dist/session-accessor-b2.mjs:9:3)",
    "    at patchSessionEntryCore (/home/someone/openclaw/dist/session-accessor-b2.mjs:7:3)",
    "    at runInAsyncScope (node:async_hooks:210:17)",
    "    at file:///home/someone/openclaw/dist/dashboard-session-title-c3.mjs:501:13",
    "    at SessionLane.claim [as claimWriter] (/home/someone/openclaw/dist/lane-e5.mjs:30:7)",
    "    at new LaneController (/home/someone/openclaw/dist/lane-e5.mjs:12:3)",
    "    at async Promise.all (index 0)",
    "    at async persistTitle (C:\\Users\\someone\\openclaw\\dist\\title-d4.mjs:20:5)",
    "    at processTicksAndRejections (native)",
  ].join("\n");
  const caller = describeSessionWriteCaller(captured);
  expect(caller).toBe(
    "dashboard-session-title-c3.mjs:501 < SessionLane.claim < LaneController < persistTitle",
  );
  expect(caller).not.toContain("someone");
});

it("adds the caller to the slow session write warning", async () => {
  await withOpenClawTestState({ scenario: "minimal" }, async () => {
    const f = fixture();
    let clock = 0;
    vi.spyOn(performance, "now").mockImplementation(() => (clock += 400));
    const warnings: unknown[][] = [];
    const getChildLogger = logging.getChildLogger;
    vi.spyOn(logging, "getChildLogger").mockImplementation((...args) => {
      const logger = getChildLogger(...args);
      vi.spyOn(logger, "warn").mockImplementation((...values) => {
        warnings.push(values);
        return undefined;
      });
      return logger;
    });
    await recordContextTokensForCallerTest(f);
    const slow = warnings
      .filter(([, message]) => message === "slow SQLite session write")
      .map(([fields]) => fields)
      .find((fields) => isRecord(fields) && fields.operation === "session-entry.patch");
    expect(isRecord(slow), JSON.stringify(warnings)).toBe(true);
    expect(String(isRecord(slow) ? slow.caller : undefined).split(" < ")[0]).toBe(
      "recordContextTokensForCallerTest",
    );
  });
});
