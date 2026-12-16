#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");
const { createHash } = require("node:crypto");
const args = process.argv.slice(2);
const root = process.env.PROBE_STATE_ROOT;
const value = (name) => args[args.indexOf(name) + 1];
const allocationAttempt = process.env.BOAT_RUNNER_ATTEMPT || process.env.GITHUB_RUN_ATTEMPT;
const boxID = `bx_recoveryproof${allocationAttempt}`;
const runnerID = 940 + Number(allocationAttempt);
const hash = createHash("sha256")
  .update(
    [
      process.env.GITHUB_REPOSITORY,
      process.env.GITHUB_WORKFLOW_REF,
      process.env.GITHUB_RUN_ID,
      allocationAttempt,
      "nightly",
    ].join("\n"),
  )
  .digest("hex");
const leaseID = `cbx_${hash.slice(0, 12)}`;
const label = `release-nightly-${hash.slice(0, 20)}`;
fs.appendFileSync(path.join(root, "recovery-calls.jsonl"), JSON.stringify(args) + "\n");
if (args.includes("--help")) {
  console.log("  --receipt string");
  process.exit(0);
}
if (args[0] === "warmup") {
  if (value("--lease-id") !== leaseID || value("--slug") !== label) process.exit(2);
  process.exit(0);
}
if (args[0] === "inspect") {
  console.log(
    JSON.stringify({
      id: leaseID,
      serverId: boxID,
      labels: { ascii_box_created_at: "2026-12-15T00:00:00Z" },
      expiresAt: new Date(Date.now() + 86400000).toISOString(),
    }),
  );
  process.exit(0);
}
if (args[0] === "actions" && args[1] === "register") {
  if (
    process.env.GH_TOKEN !== "scoped-fixture-token" ||
    value("--id") !== leaseID ||
    value("--name") !== label
  )
    process.exit(3);
  fs.writeFileSync(
    value("--receipt"),
    JSON.stringify({ version: 1, leaseID, scope: "orgs/openclaw", runnerID, name: label }),
  );
  process.exit(0);
}
if (args[0] === "actions" && args[1] === "unregister") {
  const receipt = JSON.parse(fs.readFileSync(value("--receipt"), "utf8"));
  if (receipt.leaseID !== leaseID || receipt.name !== label || receipt.runnerID !== runnerID)
    process.exit(4);
  process.exit(0);
}
if (args.includes("login")) {
  if (fs.readFileSync(0, "utf8") !== "fixture-key") process.exit(5);
  process.exit(0);
}
if (args.includes("info")) {
  if (args.at(-1) !== boxID) process.exit(6);
  if (fs.existsSync(path.join(root, "recovery-deleted"))) {
    console.log(JSON.stringify({ event: "error", code: "not_found", status: 404 }));
    process.exit(1);
  }
  console.log(JSON.stringify({ sandbox: { id: boxID, createdAt: "2026-12-15T00:00:00Z" } }));
  process.exit(0);
}
if (args.includes("delete")) {
  if (value("delete") !== boxID) process.exit(7);
  fs.writeFileSync(path.join(root, "recovery-deleted"), "true");
  console.log(
    JSON.stringify({
      operation: {
        id: "bdop_" + "a".repeat(32),
        kind: "sandbox",
        targetId: boxID,
        status: "completed",
        completedAt: new Date().toISOString(),
      },
    }),
  );
  process.exit(0);
}
process.exit(8);
