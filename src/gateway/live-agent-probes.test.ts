import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { setRuntimeTimeoutDefaults } from "../../packages/normalization-core/src/timeout-defaults.js";

const runExecMock = vi.hoisted(() => vi.fn());
// mock-isolation: Child execution is the external I/O boundary; this fixture must not spawn a CLI.
vi.mock("../process/exec.js", () => ({ runExec: runExecMock }));

import {
  assertLiveImageProbeReply,
  buildLiveCronProbeMessage,
  createLiveCronProbeSpec,
  resolveOpenClawCliProcessArgs,
  runOpenClawCliJson,
  shouldRunLiveImageProbe,
} from "./live-agent-probes.js";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

const childTimeouts = '{"gateway.live-probe":90000,"gateway.live-probe.child-grace":2000}';
const publishedMain = { "gateway.live-probe": 4_000 };
const splitFlag = ["--timeout", "60000"];
const joinedFlag = ["--timeout=60000"];

it.each([
  ["absent child settings", undefined, undefined, [], ["--timeout", "30000"], 75_000],
  ["invalid child settings", "not JSON", undefined, [], ["--timeout", "30000"], 75_000],
  ["child main and grace", childTimeouts, undefined, [], ["--timeout", "90000"], 92_000],
  ["published main", childTimeouts, publishedMain, [], ["--timeout", "4000"], 6_000],
  [
    "published grace",
    childTimeouts,
    { "gateway.live-probe.child-grace": 3_000 },
    [],
    ["--timeout", "90000"],
    93_000,
  ],
  ["explicit split flag", childTimeouts, publishedMain, splitFlag, splitFlag, 62_000],
  ["explicit joined flag", childTimeouts, publishedMain, joinedFlag, joinedFlag, 62_000],
  [
    "maximum child settings",
    '{"gateway.live-probe":2147000000,"gateway.live-probe.child-grace":2147000000}',
    undefined,
    [],
    ["--timeout", "2147000000"],
    2_147_483_647,
  ],
] as const)(
  "runs standalone CLI probes with %s",
  async (_label, raw, published, flags, expectedFlags, timeoutMs) => {
    vi.stubGlobal("__openclawStandaloneRootUrl", "file:///standalone/runtime/");
    vi.stubEnv(
      "OPENCLAW_TIMEOUTS",
      '{"gateway.live-probe":1000,"gateway.live-probe.child-grace":750}',
    );
    setRuntimeTimeoutDefaults(published);
    runExecMock.mockClear().mockResolvedValueOnce({ stdout: '{"ok":true}', stderr: "" });
    const baseEnv = raw === undefined ? {} : { OPENCLAW_TIMEOUTS: raw };
    try {
      await expect(
        runOpenClawCliJson(["cron", "list", ...flags], { ...baseEnv, VITEST: "true" }),
      ).resolves.toEqual({ ok: true });
      expect(runExecMock).toHaveBeenCalledExactlyOnceWith(
        process.execPath,
        ["cron", "list", ...expectedFlags],
        expect.objectContaining({ cwd: process.cwd(), baseEnv, timeoutMs }),
      );
    } finally {
      setRuntimeTimeoutDefaults(undefined);
    }
  },
);

it.each([
  [false, "scripts/run-node.mjs"],
  [true, "openclaw.mjs"],
] as const)("selects CLI entry for built=%s", (built, entry) => {
  expect(resolveOpenClawCliProcessArgs(["cron", "list"], built)).toEqual([
    path.resolve(entry),
    "cron",
    "list",
  ]);
});

it("accepts only cat for the shared image probe reply", () => {
  expect(assertLiveImageProbeReply("cat")).toBeUndefined();
  expect(assertLiveImageProbeReply("metadata unavailable.cat")).toBeUndefined();
  expect(() => assertLiveImageProbeReply("horse")).toThrow("image check expected 'cat'");
  expect(() => assertLiveImageProbeReply("caterpillar")).toThrow("image check expected 'cat'");
});

it("skips the shared image probe for text-only live agents unless forced", () => {
  expect(shouldRunLiveImageProbe({ agent: "claude" })).toBe(true);
  expect(shouldRunLiveImageProbe({ agent: "opencode" })).toBe(false);
  expect(shouldRunLiveImageProbe({ agent: "opencode", override: "1" })).toBe(true);
  expect(shouldRunLiveImageProbe({ agent: "claude", override: "0" })).toBe(false);
});

it("preserves target and model in live cron probe calls", () => {
  const spec = createLiveCronProbeSpec({
    agentId: "codex",
    sessionKey: "agent:codex:acp:test",
    model: "openai/gpt-5.6-luna@openai:manual",
  });
  const retryPrompt = (agent: string) =>
    buildLiveCronProbeMessage({
      agent,
      argsJson: spec.argsJson,
      attempt: 1,
      exactReply: spec.name,
    });
  const claudeRetryPrompt = retryPrompt("claude-cli");
  expect(claudeRetryPrompt).toContain("mcp__openclaw__automations");
  expect(claudeRetryPrompt).toContain("CronCreate");
  const args: { job?: unknown } = JSON.parse(spec.argsJson);
  expect(args.job).toEqual(
    expect.objectContaining({
      sessionTarget: "session:agent:codex:acp:test",
      agentId: "codex",
      sessionKey: "agent:codex:acp:test",
      delivery: { mode: "none" },
      payload: expect.objectContaining({ model: "openai/gpt-5.6-luna@openai:manual" }),
    }),
  );
});

it("builds a cron probe spec when the process clock is outside the Date range", () => {
  vi.spyOn(Date, "now").mockReturnValue(8_640_000_000_000_001);
  const spec = createLiveCronProbeSpec();
  const args: { job?: { schedule?: { at?: string } } } = JSON.parse(spec.argsJson);
  expect([spec.at, args.job?.schedule?.at]).toEqual(Array(2).fill("1970-01-01T00:00:00.000Z"));
});
