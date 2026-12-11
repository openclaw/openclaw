import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { readJson, writeJson } from "../fixtures/common.mjs";

const artifacts = process.env.OPENCLAW_UPGRADE_SURVIVOR_ARTIFACT_ROOT;
const configPath = process.env.OPENCLAW_CONFIG_PATH;
const root = process.env.OPENCLAW_UPGRADE_SURVIVOR_RUNTIME_ROOT;
assert(artifacts && configPath && root, "Missing isolated survivor paths");
const token = process.env.GATEWAY_AUTH_TOKEN_REF;
assert(token, "Missing survivor Gateway token");
const apiKey = "sk-survivor-migrated-provider-key";
const ref = (id) => ({ source: "env", provider: "default", id });
const tokenRef = ref("SURVIVOR_GATEWAY_TOKEN");
const apiKeyRef = ref("SURVIVOR_API_KEY");
const ring = [".bak", ".bak.1", ".bak.2", ".bak.3", ".bak.4"].map((suffix) => configPath + suffix);
const operatorBackup = configPath + ".bak.manual";
const backups = [...ring, operatorBackup];
const planPath = path.join(artifacts, "secrets-plan.json");
const protectedCopies = [configPath + ".pre-update", path.join(root, "operator-config.json")];
const read = (file) => fs.readFileSync(file, "utf8");
const values = (file) => {
  const config = readJson(file);
  return [config.gateway?.auth?.token, config.models?.providers?.openai?.apiKey];
};
const snapshot = () => [configPath, ...backups].map(read);

function cli(label, args, expectedStatus = 0) {
  const result = spawnSync("openclaw", args, {
    encoding: "utf8",
    timeout: 900_000,
    maxBuffer: 16 * 1024 * 1024,
    env: {
      ...process.env,
      SURVIVOR_GATEWAY_TOKEN: token,
      SURVIVOR_API_KEY: apiKey,
    },
  });
  fs.writeFileSync(path.join(artifacts, `${label}.out`), result.stdout ?? "");
  fs.writeFileSync(path.join(artifacts, `${label}.err`), result.stderr ?? "");
  console.log(`${label}: exit=${result.status}`);
  if (expectedStatus === null) {
    assert(
      Number.isInteger(result.status) && result.status !== 0,
      `${label} unexpectedly succeeded`,
    );
  } else {
    assert.equal(
      result.status,
      expectedStatus,
      `${label} failed: ${result.stderr}\n${result.stdout}`,
    );
  }
  return result.stdout;
}

function audit(label, expectedStatus = 0) {
  return JSON.parse(cli(label, ["secrets", "audit", "--json"], expectedStatus));
}

function assertScrubbed(file) {
  assert.deepEqual(values(file), [undefined, undefined], `${file} retained a selected field`);
  assert(!read(file).includes(token) && !read(file).includes(apiKey), `${file} retained plaintext`);
}

function assertUnselectedProfile(report) {
  assert.notEqual(report.status, "clean", "Unselected auth profile was reported clean");
  assert(
    report.findings.some(
      (finding) => finding.code === "PLAINTEXT_FOUND" && finding.profileId === "openai:default",
    ),
    "Audit lost the intentionally unselected auth profile",
  );
}

if (process.argv[2] === "seed") {
  cli("baseline-config-set-help", ["config", "set", "--help"]);
  cli("baseline-update-help", ["update", "--help"]);
  cli("baseline-gateway", [
    "config",
    "set",
    "gateway",
    JSON.stringify({
      mode: "local",
      bind: "loopback",
      port: 18789,
      auth: { mode: "token", token },
    }),
    "--strict-json",
  ]);
  cli("baseline-provider", [
    "config",
    "set",
    "models.providers.openai",
    JSON.stringify({
      baseUrl: "https://api.openai.com/v1",
      api: "openai-responses",
      apiKey,
      models: [],
    }),
    "--strict-json",
  ]);
  for (const zone of [
    "UTC",
    "Europe/Vienna",
    "America/New_York",
    "Asia/Tokyo",
    "Europe/London",
    "Pacific/Auckland",
  ]) {
    cli(`baseline-history-${zone.replaceAll("/", "-")}`, [
      "config",
      "set",
      "agents.defaults.userTimezone",
      JSON.stringify(zone),
      "--strict-json",
    ]);
  }
  assert.deepEqual(values(configPath), [token, apiKey]);
  for (const file of ring) {
    assert.deepEqual(values(file), [token, apiKey]);
  }
  fs.copyFileSync(ring[2], operatorBackup);
  for (const file of protectedCopies) {
    fs.copyFileSync(configPath, file);
  }
  writeJson(path.join(artifacts, "secrets-baseline.json"), {
    version: readJson(path.join(process.argv[3], "package.json")).version,
    build: readJson(path.join(process.argv[3], "dist", "build-info.json")),
    timezones: [configPath, ...ring].map((file) => readJson(file).agents.defaults.userTimezone),
    operatorBackup: read(operatorBackup),
  });
} else if (process.argv[2] === "assert") {
  cli("candidate-secrets-apply-help", ["secrets", "apply", "--help"]);
  cli("candidate-config-validate-help", ["config", "validate", "--help"]);
  assert.deepEqual(values(configPath), [token, apiKey]);
  assert(
    ring.some((file) => values(file).every((value, index) => value === [token, apiKey][index])),
    "Updater lost all CLI-created credential history",
  );
  const baseline = readJson(path.join(artifacts, "secrets-baseline.json"));
  assert.equal(
    read(operatorBackup),
    baseline.operatorBackup,
    "Updater changed named recovery history",
  );
  const timezones = ring.map((file) => readJson(file).agents.defaults.userTimezone);
  assert(
    Array.from({ length: ring.length + 1 }, (_, rotations) =>
      [...Array(rotations).fill(baseline.timezones[0]), ...baseline.timezones.slice(1)].slice(
        0,
        ring.length,
      ),
    ).some((expected) => JSON.stringify(expected) === JSON.stringify(timezones)),
    "Updater changed recovery history beyond normal rotation",
  );
  const protectedBytes = protectedCopies.map(read);
  for (const bytes of protectedBytes) {
    assert(bytes.includes(token) && bytes.includes(apiKey));
  }
  writeJson(planPath, {
    version: 1,
    protocolVersion: 1,
    targets: [
      { type: "gateway.auth.token", path: "gateway.auth.token", ref: tokenRef },
      {
        type: "models.providers.apiKey",
        path: "models.providers.openai.apiKey",
        providerId: "openai",
        ref: apiKeyRef,
      },
    ],
    options: {
      scrubEnv: false,
      scrubAuthProfilesForProviderTargets: false,
      scrubLegacyAuthJson: false,
    },
  });
  const beforeAudit = audit("secrets-audit-before");
  assertUnselectedProfile(beforeAudit);
  assert(
    beforeAudit.findings.some(
      (finding) => backups.includes(finding.file) && finding.code === "PLAINTEXT_FOUND",
    ),
    "Audit did not report plaintext in CLI-created history",
  );
  const malformed = configPath + ".bak.operator";
  fs.writeFileSync(malformed, "{ malformed operator backup\n", { flag: "wx", mode: 0o600 });
  const beforeFailure = snapshot();
  const malformedAudit = audit("secrets-audit-malformed", 2);
  assert(
    malformedAudit.findings.some(
      (finding) => finding.file === malformed && finding.code === "REF_UNRESOLVED",
    ),
    "Malformed backup did not make the audit incomplete",
  );
  cli("secrets-apply-malformed", ["secrets", "apply", "--from", planPath, "--json"], null);
  assert.deepEqual(snapshot(), beforeFailure, "Failed apply consumed recovery history");
  assert.equal(read(malformed), "{ malformed operator backup\n");
  fs.unlinkSync(malformed);
  const before = [
    readJson(configPath),
    ...ring.slice(0, -1).map(readJson),
    readJson(operatorBackup),
  ];
  cli("secrets-apply", ["secrets", "apply", "--from", planPath, "--json"]);
  assert.deepEqual(values(configPath), [tokenRef, apiKeyRef]);
  for (const [index, file] of backups.entries()) {
    assertScrubbed(file);
    const expected = before[index];
    delete expected.gateway?.auth?.token;
    delete expected.models?.providers?.openai?.apiKey;
    assert.deepEqual(readJson(file), expected, `${file} lost unrelated recovery data`);
  }
  assert.deepEqual(
    protectedCopies.map(read),
    protectedBytes,
    "Separate operator snapshots changed",
  );
  const afterAudit = audit("secrets-audit-after");
  assertUnselectedProfile(afterAudit);
  assert(
    !afterAudit.findings.some((finding) => backups.includes(finding.file)),
    "Scrubbed backups still have audit findings",
  );
  fs.copyFileSync(ring[0], configPath);
  cli("restored-config-validate", ["config", "validate", "--json"]);
  cli("restored-config-write", ["config", "set", "logging.level", '"warn"', "--strict-json"]);
  cli("restored-config-revalidate", ["config", "validate", "--json"]);
  assert.equal(readJson(configPath).logging.level, "warn");
  for (const file of backups) {
    assertScrubbed(file);
  }
  assert.deepEqual(protectedCopies.map(read), protectedBytes);
  writeJson(path.join(artifacts, "secrets-backup-migration.json"), {
    baseline: readJson(path.join(artifacts, "secrets-baseline.json")).version,
    auditStatus: afterAudit.status,
    backupCount: backups.length,
    malformedApplyPreservedHistory: true,
    restoredConfigWritable: true,
  });
} else {
  throw new Error("Expected seed or assert");
}
