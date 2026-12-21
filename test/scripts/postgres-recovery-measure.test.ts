import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  recoveryPublishMs,
  phaseCounts,
  requirePreparedReceipt,
  verifyCapture,
  verifyPublication,
  verifyReuse,
  workspaceAck,
  copySnapshot,
} from "../../scripts/perf/postgres-recovery-update-witness.mjs";

const hash = (s: string) => createHash("sha256").update(s).digest("hex");
const live = "/work/state/openclaw.sqlite";
const runId = "run-a";
const source = {
  namespace: "src_state",
  oid: "100",
  storeId: "state-a",
  version: 42,
  minReader: 41,
  hasLogicalMinReader: true,
  logicalMinReader: 41,
  anchorSha256: hash("source"),
};
const image = {
  ...source,
  namespace: "restore_" + "a".repeat(32),
  oid: "201",
  anchorSha256: hash("captured"),
};
const payload = { rows: 4096, bytes: "67117056", sha256: hash("fixture-payload") };
const capture = { runId, image, payload };
const row = {
  run_id: runId,
  source_path: live,
  anchor_name: hash(live) + ".sqlite",
  source_generation: hash("before"),
  image_generation: hash("image"),
  database_identity: hash("database"),
  anchor_sha256: image.anchorSha256,
  retired: 0,
  refresh_metadata: 1,
};
const ns = [image.namespace];

describe("online PostgreSQL measurement witnesses", () => {
  it("binds the manifest image to the original ready receipt and physical capture", () => {
    requirePreparedReceipt(runId, row, runId, live);
    verifyCapture(source, image, row, [], ns, payload, payload);
    verifyReuse(capture, runId, { ...image }, { ...payload });
  });
  it.each([
    ["run_id", "other"],
    ["source_path", "/different"],
    ["retired", 1],
    ["refresh_metadata", 0],
    ["image_generation", null],
    ["source_generation", null],
    ["anchor_name", "other.sqlite"],
  ] as const)("rejects invalid capture row %s", (key, value) => {
    expect(() => requirePreparedReceipt(runId, { ...row, [key]: value }, runId, live)).toThrow();
  });
  it("rejects an empty or foreign run owner", () => {
    expect(() => requirePreparedReceipt(undefined, row, runId, live)).toThrow();
    expect(() => requirePreparedReceipt("other", row, runId, live)).toThrow();
    expect(() => verifyReuse(capture, "other", image, payload)).toThrow("creating run");
  });
  it.each([
    ["namespace", "restore_" + "b".repeat(32)],
    ["oid", "202"],
    ["storeId", "other"],
    ["version", 43],
    ["minReader", 42],
    ["logicalMinReader", null],
    ["hasLogicalMinReader", false],
    ["anchorSha256", hash("other")],
  ] as const)("rejects substituted manifest image %s", (key, value) => {
    expect(() => verifyReuse(capture, runId, { ...image, [key]: value }, payload)).toThrow(
      "physical image",
    );
  });
  it("rejects a capture pointing to the live or pre-existing namespace, or missing at prepare", () => {
    expect(() =>
      verifyCapture(source, source, row, [], [source.namespace], payload, payload),
    ).toThrow();
    expect(() => verifyCapture(source, image, row, ns, ns, payload, payload)).toThrow();
    expect(() => verifyCapture(source, image, row, [], [], payload, payload)).toThrow();
  });
  it("does not let a matching final image legitimize a bad original capture", () => {
    for (const change of [
      { storeId: "other" },
      { version: 43 },
      { minReader: 42 },
      { logicalMinReader: null },
      { anchorSha256: hash("wrong") },
    ]) {
      expect(() =>
        verifyCapture(source, { ...image, ...change }, row, [], ns, payload, payload),
      ).toThrow();
    }
  });
  it("rejects equal-size changed payloads both at capture and at publication", () => {
    const changed = { ...payload, sha256: hash("changed-row") };
    expect(() => verifyCapture(source, image, row, [], ns, payload, changed)).toThrow(
      "captured payload",
    );
    expect(() => verifyReuse(capture, runId, image, changed)).toThrow("reused payload");
  });
  it("requires exactly the observed state decision for the measured source", () => {
    const copied = "Recovery image copied: " + live + ", 4096 bytes, 4ms";
    const reused = "Recovery image reused: " + live + ", 4096 bytes, 2ms";
    verifyPublication(copied, live, "copied");
    verifyPublication(reused, live, "reused");
    expect(() => verifyPublication(copied, live, "reused")).toThrow();
    expect(() => verifyPublication(reused.replace(live, "/unrelated"), live, "reused")).toThrow();
    expect(() => verifyPublication(copied + "\n" + reused, live, "reused")).toThrow();
  });
  it("requires a successful late write and exact workspace file readback", () => {
    const dir = "/fixture/workspace",
      content = "last acknowledged value";
    const file = {
      name: "MEMORY.md",
      path: dir + "/MEMORY.md",
      missing: false,
      content,
      hash: hash(content),
    };
    const read = { agentId: "main", workspace: dir, file };
    expect(workspaceAck({ ...read, ok: true }, dir, content, true)).toBe(hash(content));
    expect(workspaceAck(read, dir, content)).toBe(hash(content));
    expect(() => workspaceAck(read, dir, content, true)).toThrow();
    for (const bad of [
      { ...read, workspace: "/other" },
      { ...read, file: { ...file, name: "TOOLS.md" } },
      { ...read, file: { ...file, path: dir + "/TOOLS.md" } },
      { ...read, file: { ...file, missing: true } },
      { ...read, file: { ...file, content: "old" } },
      { ...read, file: { ...file, hash: hash("old") } },
    ]) {
      expect(() => workspaceAck(bad, dir, content)).toThrow();
    }
  });
  it("takes one publication duration, never a sum or an ambiguous trace", () => {
    const phase = "cli.bootstrap.state-upgrade.recovery-publish ";
    const orig = "[gateway] startup trace: " + phase + "123.4ms ok\n";
    const mirror = "[gateway] startup trace: process.bootstrap." + phase + "123.4ms ok\n";
    expect(recoveryPublishMs(orig, mirror)).toBe(123.4);
    expect(() => recoveryPublishMs(orig + orig, mirror)).toThrow();
    expect(() => recoveryPublishMs(orig, mirror.replace("123.4", "124.4"))).toThrow();
    expect(() => recoveryPublishMs("", mirror)).toThrow();
  });
  const snap = (calls: number) => ({ epoch: "one-reset", calls, rows: calls * 4100 });
  it("distinguishes a moved copy from eliminated full-window work", () => {
    const a = {
      beforePrepare: snap(0),
      afterPrepare: snap(0),
      beforeStop: snap(0),
      afterReady: snap(1),
      afterStop: snap(1),
    };
    const b = { ...a, afterPrepare: snap(1), beforeStop: snap(1) };
    const left = phaseCounts(a, 4096),
      right = phaseCounts(b, 4096);
    expect(left.full).toEqual(right.full);
    expect([left.prepare.calls, right.prepare.calls]).toEqual([0, 1]);
    expect([left.stopThroughReady.calls, right.stopThroughReady.calls]).toEqual([1, 0]);
    expect(() => phaseCounts({ ...b, afterReady: { ...snap(1), epoch: "reset" } }, 4096)).toThrow();
    expect(() => phaseCounts({ ...b, afterReady: snap(0) }, 4096)).toThrow();
    expect(() => phaseCounts({ ...a, afterReady: snap(0), afterStop: snap(0) }, 4096)).toThrow();
  });
  it("counts the seeded-table copy from this live namespace, not an observer read or other store", async () => {
    let pattern: RegExp | undefined;
    const client = {
      query: async (_: string, [p]: [string]) => {
        pattern = new RegExp(p, "u");
        return { rows: [{ epoch: "t", dealloc: "0", calls: "1", rows: "4100" }] };
      },
    };
    expect(await copySnapshot(client, "src_state")).toEqual({ epoch: "t", calls: 1, rows: 4100 });
    const cols = '"state_key","value_json","updated_at_ms"';
    const from = '"src_state"."config_machine_state"';
    const stmt =
      'INSERT INTO "' +
      image.namespace +
      '"."config_machine_state" (' +
      cols +
      ") SELECT " +
      cols +
      " FROM " +
      from;
    expect(pattern).toBeDefined();
    expect(stmt).toMatch(pattern!);
    expect(stmt.replace(from, '"agent"."config_machine_state"')).not.toMatch(pattern!);
    expect("SELECT " + cols + " FROM " + from).not.toMatch(pattern!);
  });
});
