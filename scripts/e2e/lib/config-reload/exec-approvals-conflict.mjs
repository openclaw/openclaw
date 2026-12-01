import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

const stateDir = process.env.OPENCLAW_STATE_DIR;
assert(stateDir, "isolated state directory required");
const legacyPath = path.join(stateDir, "exec-approvals.json");
const defaults = {
  security: "allowlist",
  ask: "on-miss",
  askFallback: "deny",
  autoAllowSkills: false,
};
const canonical = {
  version: 1,
  defaults,
  agents: {
    main: {
      security: "allowlist",
      allowlist: Array.from({ length: 154 }, (_, index) => ({
        id: `synthetic-canonical-${index}`,
        pattern: `/opt/synthetic-policy/command-${index}`,
      })),
    },
  },
};
const legacy = {
  version: 1,
  defaults,
  agents: {
    main: {
      security: "allowlist",
      allowlist: [
        {
          id: "synthetic-legacy",
          pattern: "/opt/synthetic-policy/legacy",
          lastUsedAt: 1782864000000,
        },
      ],
    },
  },
};
const legacyBytes = `${JSON.stringify(legacy, null, 2)}\n`;
const mode = process.argv[2];
if (mode === "seed") {
  fs.mkdirSync(stateDir, { recursive: true });
  fs.writeFileSync(legacyPath, `${JSON.stringify(canonical, null, 2)}\n`, { mode: 0o600 });
} else {
  const db = new DatabaseSync(path.join(stateDir, "state", "openclaw.sqlite"));
  try {
    const row = db
      .prepare("SELECT * FROM exec_approvals_config WHERE config_key = 'current'")
      .get();
    assert(row, "Doctor must seed canonical exec approvals before conflict");
    const policy = JSON.parse(row.raw_json);
    assert.deepEqual(policy.defaults, canonical.defaults);
    assert.deepEqual(policy.agents, canonical.agents);
    assert.equal(row.agent_count, 1);
    assert.equal(row.allowlist_count, 154);
    assert.equal(row.socket_path, null);
    assert.equal(row.has_socket_token, 0);
    if (mode === "conflict") {
      // No matching receipt: these bytes differ from the 154-entry seed imported by Doctor.
      fs.writeFileSync(legacyPath, legacyBytes, { mode: 0o600 });
    } else {
      assert.equal(mode, "assert");
      assert.equal(
        fs.readFileSync(legacyPath, "utf8"),
        legacyBytes,
        "retained legacy bytes changed",
      );
      const log = fs.readFileSync("/tmp/config-reload-e2e.log", "utf8");
      const warning = log
        .split("\n")
        .find((line) => line.includes("legacy-exec-approvals-conflict:"));
      assert(warning, "missing retained-conflict warning");
      assert(warning.includes(legacyPath), "warning must name the conflicting file");
      assert(
        warning.includes("Stop the Gateway and node hosts, then reconcile this file"),
        "warning must explain the next step",
      );
      assert(
        warning.includes("preserve existing SQLite policy"),
        "warning must preserve canonical policy",
      );
      assert(
        !/Failing check exec-approvals|status=78|exit(?:ed)?[ =:]78/.test(log),
        "Gateway refused conflict",
      );
      console.log(warning);
      console.log(
        "exec-approvals conflict: canonical 154 entries preserved; legacy 1 entry retained; warning names file and next step",
      );
    }
  } finally {
    db.close();
  }
}
