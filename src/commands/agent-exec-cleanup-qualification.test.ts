import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import {
  recordInvocationCleanup,
  remainingInvocation,
  witnessInvocation,
} from "./agent-exec-cleanup-directory.test-support.js";
import { markExecCleanup, observeExecCleanup } from "./agent-exec-cleanup-qualification.js";

const dirs = useAutoCleanupTempDirTracker(afterEach);
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

const transportCase = process.env.OPENCLAW_TEST_EXEC_REPORT_CONTROL;
if (transportCase === "pass" || transportCase === "fail" || transportCase === "early") {
  it("carries the post-body cleanup receipt through the JSON reporter", async ({ task }) => {
    // Run only in the explicit reporter control. Exercise a real failed assertion
    // both before and after metadata is assigned, under the normal test wrapper.
    const observed = observeExecCleanup("0123456789ab");
    observed.consume("OCX-0123456789ab:drained/none/unknown!");
    expect(transportCase, "early reporter control").not.toBe("early");
    await recordInvocationCleanup(task.meta, observed);
    expect(transportCase, "post-body reporter control").toBe("pass");
  });
}

it("collects only known producer fields across split ConPTY chunks", () => {
  const nonce = "ab1234567890";
  vi.stubEnv("OPENCLAW_TEST_EXEC_CLEANUP_RECEIPT", nonce);
  const sink = vi.spyOn(process.stderr, "write").mockReturnValue(true);
  const root = path.resolve("private-synthetic-root");
  markExecCleanup("accepted");
  markExecCleanup(
    "rm",
    {
      code: "EBUSY",
      path: path.join(root, "tmp", "pg", "0".repeat(25), "owner.sqlite-journal"),
      message: "private synthetic data",
    },
    root,
  );
  const seen = observeExecCleanup(nonce);
  const terminal =
    sink.mock.calls.map(([text]) => text).join("") +
    "OCX-" +
    nonce +
    ":rm/EBUSY/compact//private synthetic data!" +
    "OCX-aaaaaaaaaaaa:drained/none/unknown!";
  for (let offset = 0; offset < terminal.length; offset += 3) {
    seen.consume(terminal.slice(offset, offset + 3));
  }
  expect(seen.receipt()).toEqual({
    events: ["accepted/none/unknown", "rm/EBUSY/compact"],
    truncated: false,
  });
  expect(terminal.slice(0, terminal.indexOf("//"))).not.toContain("private-synthetic-root");
});

it("bounds observed events and ignores arbitrary errors and outside paths", () => {
  const nonce = "0123456789ab";
  vi.stubEnv("OPENCLAW_TEST_EXEC_CLEANUP_RECEIPT", nonce);
  const sink = vi.spyOn(process.stderr, "write").mockReturnValue(true);
  markExecCleanup(
    "restore",
    { code: "private-errno", path: path.resolve("external", "private-name") },
    path.resolve("inside"),
  );
  const seen = observeExecCleanup(nonce);
  seen.consume(String(sink.mock.calls[0]![0]).repeat(40));
  expect(seen.receipt()).toEqual({
    events: Array(32).fill("restore/other/unknown"),
    truncated: true,
  });
});

it("reports only token and database metadata inside the witnessed invocation", async () => {
  const parent = dirs.make("exec-observe-");
  const root = await fs.mkdtemp(path.join(parent, "openclaw-agent-exec-"));
  const witnessed = await witnessInvocation(parent, path.basename(root));
  const ordinary = path.join(
    root,
    "tmp",
    "plugin-captures",
    "12345678-1234-1234-1234-123456789abc",
  );
  const compact = path.join(root, "tmp", "pg", "a".repeat(25));
  for (const dir of [
    ordinary,
    compact,
    path.join(root, "state"),
    path.join(root, "agents", "private-name", "agent"),
  ]) {
    await fs.mkdir(dir, { recursive: true });
  }
  await fs.writeFile(path.join(ordinary, "owner.sqlite"), "private contents");
  await fs.writeFile(path.join(compact, "owner.sqlite-journal"), "private contents");
  await fs.writeFile(path.join(root, "state", "openclaw.sqlite"), "private contents");
  await fs.writeFile(
    path.join(root, "agents", "private-name", "agent", "openclaw-agent.sqlite-shm"),
    "private contents",
  );
  const expected = {
    status: "present",
    ordinary: { database: 1, companion: 0 },
    compact: { database: 0, companion: 1 },
    stateDb: { database: 1, companion: 0 },
    agentDb: { database: 0, companion: 1 },
  };
  expect(await remainingInvocation(witnessed)).toEqual(expected);
  const displaced = path.join(parent, "retired");
  await fs.rename(root, displaced);
  expect(await remainingInvocation(witnessed)).toEqual({ status: "absent" });
  await fs.symlink(displaced, root, process.platform === "win32" ? "junction" : "dir");
  expect(await remainingInvocation(witnessed)).toEqual({ status: "unverified" });
});
