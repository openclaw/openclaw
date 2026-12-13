import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { withPublishedDriverUpdate } from "./lib/upgrade-survivor/published-driver-update.mjs";

const [baseline, archive, expectedCommit] = process.argv.slice(2);
assert.match(baseline ?? "", /^2026\.\d+\.\d+$/u, "Pass an exact published baseline version");
assert.match(expectedCommit ?? "", /^[a-f0-9]{40}$/u, "Pass the exact candidate commit");
const tarball = fs.realpathSync(archive);
const buildInfo = "dist/build-info.json";
const build = JSON.parse(execFileSync("tar", ["-xOf", tarball, "package/" + buildInfo]));
assert.equal(build.commit, expectedCommit, "Candidate archive was built from another commit");
const root = fs.mkdtempSync(path.join(os.tmpdir(), "secrets-backup-upgrade-"));
const prefix = path.join(root, "prefix");
const packageRoot = path.join(prefix, "lib/node_modules/openclaw");
const cli = path.join(packageRoot, "openclaw.mjs");
const ref = (id, provider = "recovery", source = "env") => ({ source, provider, id });
const selected = ref("RECOVERY_OPENAI_KEY");
const other = ref("OTHER_OPENAI_KEY");
const google = ref("RECOVERY_GOOGLE_KEY");
const googleOther = ref("OTHER_GOOGLE_KEY");
const oldKey = "synthetic-old-openai";
const retainedKey = "synthetic-unselected-anthropic";
const provider = (apiKey, baseUrl = "https://api.openai.com/v1") => ({
  baseUrl,
  apiKey,
  models: [],
});
const providerTarget = (providerId, value) => ({
  type: "models.providers.apiKey",
  path: "models.providers." + providerId + ".apiKey",
  providerId,
  ref: value,
});
const plan = (targets, extra = {}) => ({ version: 1, protocolVersion: 1, targets, ...extra });
const json = (file) => JSON.parse(fs.readFileSync(file, "utf8"));
const writeJson = (file, value) =>
  fs.writeFileSync(file, JSON.stringify(value, null, 2) + "\n", { mode: 0o600 });
const environment = (state) => ({
  HOME: root,
  PATH: path.join(prefix, "bin") + path.delimiter + process.env.PATH,
  CI: "true",
  TMPDIR: process.env.TMPDIR ?? os.tmpdir(),
  TMP: process.env.TMP ?? os.tmpdir(),
  TEMP: process.env.TEMP ?? os.tmpdir(),
  OPENCLAW_STATE_DIR: state,
  OPENCLAW_CONFIG_PATH: path.join(state, "openclaw.json"),
  npm_config_prefix: prefix,
  RECOVERY_OPENAI_KEY: "synthetic-new-openai",
  OTHER_OPENAI_KEY: "synthetic-other-openai",
  RECOVERY_GOOGLE_KEY: "synthetic-new-google",
  OTHER_GOOGLE_KEY: "synthetic-other-google",
  RESOLVER_TOKEN: "synthetic-resolver-credential",
});
const state = (name) => {
  const env = environment(path.join(root, name));
  fs.mkdirSync(env.OPENCLAW_STATE_DIR, { recursive: true, mode: 0o700 });
  return { env, config: env.OPENCLAW_CONFIG_PATH };
};
const backups = (config) => [".bak", ".bak.1", ".bak.2", ".bak.3", ".bak.4"].map((s) => config + s);
const bytes = (files) => files.map((file) => fs.readFileSync(file));
const run = (bin, args, env) =>
  execFileSync(bin, args, { cwd: bin === cli ? packageRoot : root, env, stdio: "inherit" });
const cliJson = (args, env) =>
  JSON.parse(execFileSync(cli, [...args, "--json"], { cwd: packageRoot, env, encoding: "utf8" }));
const set = (entries, env) =>
  run(
    cli,
    [
      "config",
      "set",
      "--batch-json",
      JSON.stringify(entries.map(([path, value]) => ({ path, value }))),
    ],
    env,
  );
const apply = (file, env, extra = []) =>
  cliJson(["secrets", "apply", "--from", file, ...extra], env);
const audit = (env, extra = []) => cliJson(["secrets", "audit", ...extra], env);
const selectedPath = "models.providers.openai.apiKey";
const modelKey = (config) => config.models.providers.openai.apiKey;
const unchangedSettings = (before, after) => {
  assert.equal(after.gateway.port, before.gateway.port);
  assert.deepEqual(after.models.providers.anthropic, before.models.providers.anthropic);
  assert.equal(after.models.providers.openai.baseUrl, before.models.providers.openai.baseUrl);
};
const assertResolved = (report) => {
  assert.equal(report.summary.unresolvedRefCount, 0);
  assert.ok(report.resolution.refsChecked > 0, "Audit did not resolve the restored reference");
};
const restore = (name, snapshot, expected, target) => {
  const restored = state(name);
  writeJson(restored.config, snapshot);
  run(cli, ["doctor", "--fix", "--yes", "--non-interactive"], restored.env);
  run(cli, ["config", "validate", "--json"], restored.env);
  const value = json(restored.config).models.providers[target.providerId].apiKey;
  assert.deepEqual(value, expected, "Doctor changed the restored reference");
  assertResolved(audit(restored.env, expected.source === "exec" ? ["--allow-exec"] : []));
  const check = path.join(restored.env.OPENCLAW_STATE_DIR, "resolve-plan.json");
  writeJson(check, plan([{ ...target, ref: expected }]));
  assert.equal(
    apply(check, restored.env, ["--dry-run", "--allow-exec"]).checks.resolvabilityComplete,
    true,
  );
};

try {
  const main = state("main");
  run("npm", ["install", "--global", "--no-audit", "--no-fund", "openclaw@" + baseline], main.env);
  assert.equal(json(path.join(packageRoot, "package.json")).version, baseline);
  set(
    [
      ["gateway.mode", "local"],
      ["gateway.port", 18900],
      [
        "secrets.providers.recovery",
        { source: "env", allowlist: [selected.id, other.id, google.id, googleOther.id] },
      ],
      ["models.providers.openai", provider(oldKey)],
      ["models.providers.anthropic", provider(retainedKey, "https://api.anthropic.com")],
    ],
    main.env,
  );
  const operatorCopies = [".bak.manual", ".bak.20260808", ".bak.5"].map((s) => main.config + s);
  for (const file of operatorCopies) fs.copyFileSync(main.config, file);
  for (let generation = 1; generation <= 6; generation++) {
    set(
      [
        ["gateway.port", 18900 + generation],
        [selectedPath, generation === 3 ? other : oldKey],
      ],
      main.env,
    );
  }
  const managed = backups(main.config);
  assert.ok(
    managed.every((file) => fs.existsSync(file)),
    "Old CLI did not create all five backups",
  );
  assert.ok(
    managed.some((file) => typeof modelKey(json(file)) === "object"),
    "History lacks a mixed SecretRef config",
  );
  const operatorsBefore = bytes(operatorCopies);
  const recoveryProvider = json(main.config).secrets.providers.recovery;
  const legacy = state("legacy-google");
  set(
    [
      ["gateway.mode", "local"],
      ["secrets.providers.recovery", recoveryProvider],
      [
        "models.providers.google",
        provider(google, "https://generativelanguage.googleapis.com/v1beta"),
      ],
    ],
    legacy.env,
  );
  const legacyBackup = legacy.config + ".bak.1";
  const archivedGoogle = json(legacy.config);
  delete archivedGoogle.models.providers.google;
  archivedGoogle.skills = {
    entries: {
      "nano-banana-pro": {
        apiKey: googleOther,
        env: { GEMINI_API_KEY: "synthetic-old-google" },
      },
    },
  };
  writeJson(legacyBackup, archivedGoogle);
  const execState = state("exec-env");
  set(
    [
      ["gateway.mode", "local"],
      ["models.providers.openai", provider(oldKey)],
    ],
    execState.env,
  );
  for (let generation = 1; generation <= 5; generation++) {
    set([["gateway.port", 19000 + generation]], execState.env);
  }
  await withPublishedDriverUpdate({
    fromVersion: baseline,
    toVersion: build.version,
    tarball,
    env: main.env,
    runtime: root,
    timeoutMs: 900_000,
    extra: ["--no-restart"],
    run: (args, env) => run(cli, args, env),
  });
  assert.deepEqual(
    json(path.join(packageRoot, buildInfo)),
    build,
    "Old updater installed another build",
  );
  assert.deepEqual(bytes(operatorCopies), operatorsBefore);
  const before = [main.config, ...managed].map(json);
  assert.ok(
    before.slice(1).some((config) => typeof modelKey(config) === "object"),
    "Updater discarded mixed recovery history",
  );
  const migration = path.join(root, "migrate-openai.json");
  writeJson(migration, plan([providerTarget("openai", selected)]));
  const snapshot = bytes([main.config, ...managed]);
  assert.equal(apply(migration, main.env, ["--dry-run"]).checks.resolvabilityComplete, true);
  assert.deepEqual(bytes([main.config, ...managed]), snapshot, "Dry run changed recovery history");
  const priorAudit = audit(main.env);
  assert.ok(
    priorAudit.findings.some(
      (f) =>
        managed.includes(f.file) && f.code === "PLAINTEXT_FOUND" && f.jsonPath === selectedPath,
    ),
  );
  apply(migration, main.env);
  const live = json(main.config);
  assert.deepEqual(modelKey(live), selected);
  unchangedSettings(before[0], live);
  const retained = managed.map(json);
  for (const [index, recovered] of retained.entries()) {
    const original = before[index];
    assert.deepEqual(
      modelKey(recovered),
      typeof modelKey(original) === "object" ? modelKey(original) : selected,
    );
    unchangedSettings(original, recovered);
    assert.ok(!fs.readFileSync(managed[index], "utf8").includes(oldKey));
    if (process.platform !== "win32") assert.equal(fs.statSync(managed[index]).mode & 0o777, 0o600);
  }
  assert.deepEqual(bytes(operatorCopies), operatorsBefore, "Apply changed operator-owned copies");
  const afterAudit = audit(main.env);
  assertResolved(afterAudit);
  assert.ok(
    !afterAudit.findings.some(
      (f) =>
        managed.includes(f.file) && f.code === "PLAINTEXT_FOUND" && f.jsonPath === selectedPath,
    ),
  );
  for (const file of operatorCopies) {
    assert.ok(
      afterAudit.findings.some(
        (f) => f.file === file && f.code === "PLAINTEXT_FOUND" && f.jsonPath === selectedPath,
      ),
      "Audit omitted an operator copy",
    );
  }
  for (const [index, recovered] of retained.entries()) {
    restore("restore-" + index, recovered, modelKey(recovered), providerTarget("openai", selected));
  }

  const googlePlan = path.join(root, "migrate-google.json");
  writeJson(googlePlan, plan([providerTarget("google", google)]));
  apply(googlePlan, legacy.env);
  assert.ok(!fs.readFileSync(legacyBackup, "utf8").includes("synthetic-old-google"));
  restore("restore-google", json(legacyBackup), google, providerTarget("google", google));

  const resolver = path.join(root, "resolver");
  fs.writeFileSync(
    resolver,
    '#!/bin/sh\nprintf \'%s\n\' \'{"protocolVersion":1,"values":{"credential":"synthetic-resolved-openai"}}\'\n',
    { mode: 0o700 },
  );
  const execRef = ref("credential", "execmain", "exec");
  const execProvider = { source: "exec", command: resolver, jsonOnly: true };
  const execPlan = path.join(root, "migrate-exec.json");
  const execMigration = (definition) =>
    plan([providerTarget("openai", execRef)], { providerUpserts: { execmain: definition } });
  writeJson(
    execPlan,
    execMigration({ ...execProvider, env: { RESOLVER_TOKEN: execState.env.RESOLVER_TOKEN } }),
  );
  const execFiles = [execState.config, ...backups(execState.config)];
  const execBefore = bytes(execFiles);
  for (const mode of [["--dry-run"], []]) {
    const result = spawnSync(
      cli,
      ["secrets", "apply", "--from", execPlan, "--allow-exec", ...mode],
      { cwd: packageRoot, env: execState.env, encoding: "utf8" },
    );
    assert.notEqual(
      result.status,
      0,
      "Literal exec environment unexpectedly entered recovery history",
    );
    assert.match(result.stdout + result.stderr, /contains literal environment values/u);
    assert.deepEqual(
      bytes(execFiles),
      execBefore,
      "Rejected exec migration changed recovery history",
    );
  }
  writeJson(execPlan, execMigration({ ...execProvider, passEnv: ["RESOLVER_TOKEN"] }));
  apply(execPlan, execState.env, ["--allow-exec"]);
  for (const file of backups(execState.config)) {
    assert.deepEqual(json(file).secrets.providers.execmain.passEnv, ["RESOLVER_TOKEN"]);
    assert.ok(!fs.readFileSync(file, "utf8").includes(execState.env.RESOLVER_TOKEN));
  }
  restore(
    "restore-exec",
    json(backups(execState.config)[4]),
    execRef,
    providerTarget("openai", execRef),
  );
  console.log("Secret recovery round trip:", baseline, "->", build.commit);
} finally {
  fs.rmSync(root, { recursive: true, force: true });
}
