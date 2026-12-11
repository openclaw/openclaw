import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  checkFit,
  validateRoleReport,
  verifyReleasedArchive,
} from "./released-writer-compatibility.mjs";

const report = (names, status = "passed") => ({
  success: true,
  testResults: [{ assertionResults: names.map((title) => ({ title, status })) }],
});
const before = ["released-before-control", "published-failing-candidate"];
const candidate = ["corrected-candidate", "committed-hybrid-refusal"];

test("requires the complete successful before and candidate roles", () => {
  assert.equal(validateRoleReport(report(before), "before").length, 2);
  assert.equal(validateRoleReport(report(candidate), "candidate").length, 2);
  for (const value of [
    report([]),
    report(before.slice(1)),
    report([...before, before[0]]),
    report(before, "pending"),
    report(before, "skipped"),
    { ...report(before), success: false },
  ]) {
    assert.throws(() => validateRoleReport(value, "before"));
  }
  assert.throws(() => validateRoleReport(report(before), "candidate"));
});

test("refuses a wrong platform or an incomplete physical envelope", () => {
  const fit = {
    platform: "linux",
    arch: "x64",
    memory: 16 * 1024 ** 3,
    available: 24 * 1024 ** 3,
    remaining: 22 * 1024 ** 3,
  };
  checkFit(fit);
  for (const change of [
    { arch: "arm64" },
    { platform: "darwin" },
    { memory: 8 * 1024 ** 3 },
    { available: fit.available - 1 },
  ]) {
    assert.throws(() => checkFit({ ...fit, ...change }));
  }
});

test("rejects an actual truncated release archive before installation", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "released-writer-archive-"));
  try {
    const file = path.join(dir, "archive.tgz");
    fs.writeFileSync(file, "truncated archive");
    await assert.rejects(verifyReleasedArchive(file));
  } finally {
    fs.rmSync(dir, { recursive: true });
  }
});

test("the maintained CID settlement refuses an actual malformed ownership file", async () => {
  const { spawnSync } = await import("node:child_process");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "released-writer-cid-"));
  try {
    fs.writeFileSync(path.join(dir, "before.cid"), "not-a-container");
    const result = spawnSync(
      "/bin/bash",
      ["scripts/e2e/released-writer-compatibility-docker.sh", "settle", "unused", dir, "before"],
      { encoding: "utf8" },
    );
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /CID is incomplete/);
    assert.equal(fs.existsSync(path.join(dir, "before-settlement.txt")), false);
  } finally {
    fs.rmSync(dir, { recursive: true });
  }
});
