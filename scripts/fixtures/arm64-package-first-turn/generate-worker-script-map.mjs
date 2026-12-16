import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { writeFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";

// Preparation only. The measured process never imports this generator or source.
const commit = "96f801ec04d9ee392a91c74a353da2f2f5f9d321";
const sources = {
  "src/infra/runtime-process-manifest.ts":
    "ee6a8cae93b9e96cf8b56db963bb41a9111d7e7add994f23c8bd644a2fb63273",
  "src/infra/worker-diagnostic-script.ts":
    "b7967b1347bc34aca6e8b306678384c282a4809b2c15db0ca44662ccc19f778e",
  "extensions/memory-core/src/memory/local-file-watcher.ts":
    "f8884eb601057be6a86063d74f6613b05f2e424feb110ce92831c142face8ea5",
};
const sha = (value) => createHash("sha256").update(value).digest("hex");
const dataUrl = (value) => `data:text/javascript;base64,${Buffer.from(value).toString("base64")}`;
const read = (path) => {
  const text = execFileSync("git", ["show", `${commit}:${path}`], {
    encoding: "utf8",
    maxBuffer: 100_000,
  });
  assert.equal(sha(text), sources[path]);
  return text;
};

try {
  assert.equal(process.version, "v24.22.1");
  assert.equal(process.argv.length, 3);
  const manifestUrl = dataUrl(stripTypeScriptTypes(read("src/infra/runtime-process-manifest.ts")));
  const manifest = await import(manifestUrl);
  let namesSource = stripTypeScriptTypes(read("src/infra/worker-diagnostic-script.ts"));
  const anchor = 'process.platform !== "linux"';
  assert.equal(namesSource.split(anchor).length, 2);
  // Select the exact Linux branch when preparing on macOS. No naming algorithm
  // is reimplemented: aliases, qualified plugin names and truncation stay native.
  namesSource = namesSource.replace(anchor, "false");
  const dependency = '"./runtime-process-manifest.js"';
  assert.equal(namesSource.split(dependency).length, 2);
  namesSource = namesSource.replace(dependency, JSON.stringify(manifestUrl));
  const names = await import(dataUrl(namesSource));
  const physical = new Set();
  for (const entry of Object.values(
    manifest.createRuntimeProcessEntrypoints("file:///fixture/dist/infra/manifest.js"),
  )) {
    physical.add(`dist/${entry.distWorkerPath}`);
  }
  for (const entry of Object.values(manifest.pluginRuntimeProcessManifest)) {
    physical.add(`dist/${entry.distWorkerPath}`);
    physical.add(`node_modules/${entry.package.name}/dist/${entry.package.distWorkerPath}`);
  }
  for (const name of Object.keys(manifest.runtimeProcessDeployManifest)) {
    physical.add(`dist/worker/${name}.mjs`);
  }
  const scripts = [...physical].sort().map((path, index) => ({ id: index + 2, path }));
  const byName = new Map();
  for (const { id, path } of scripts) {
    const options = names.withWorkerRoleName(new URL(path, "file:///fixture/"));
    if (!options?.name) continue;
    const ids = byName.get(options.name) ?? [];
    ids.push(id);
    byName.set(options.name, ids);
  }
  const legacy = [
    "main",
    "postgres-bridge",
    "client-cred",
    "stall-observer",
    "dir-watch-host",
    "dir-watch-par",
    "skills-discover",
    "gw-state-own-hb",
    "handoff-pg",
    "handoff-runtime",
    "node-ws-git",
    "node-ws-manif",
    "agent-execution",
    "agent-schema",
    "state-owner",
    "state-lease-hb",
    "state-ownership",
    "state-read",
    "pkg-activation",
    "pkg-integrity",
    "model-cat-creds",
    "model-cat-read",
    "cron-read-only",
    "realtime-audio",
    "realtime-socket",
    "sess-tx-archive",
    "sess-tx-reports",
    "sess-transcript",
    "sess-tx-facts",
    "sess-tx-pub",
    "sess-tx-recon",
    "sqlite-ro-loc",
    "sqlite-ro-res",
    "codex-stdio",
    "update-cand-pg",
    "native-worker",
    "ws-quiesce-get",
    "ws-quiesce-free",
    "ws-quiesce-keep",
    "logbook-store",
    "team-reports",
    "workboard-store",
    "sqlite-store",
  ];
  const roles = [...legacy, ...[...byName.keys()].filter((name) => !legacy.includes(name)).sort()];
  const overrideSource = "extensions/memory-core/src/memory/local-file-watcher.ts";
  assert.equal(read(overrideSource).split('name: "memory-files"').length, 2);
  assert(!byName.has("memory-files"));
  const result = {
    schema: 1,
    sourceCommit: commit,
    sourceSha256: sources,
    scripts: [{ id: 1, path: "openclaw.mjs" }, ...scripts],
    roles: roles.map((name, index) => ({
      role: index + 1,
      name,
      scripts: name === "main" ? [1] : (byName.get(name) ?? []),
    })),
    matchEnums: { unknown: 0, unique: 1, ambiguous: 2 },
    explicitOverrides: [
      { name: "memory-files", source: overrideSource, line: 54, classified: false },
    ],
  };
  writeFileSync(process.argv[2], `${JSON.stringify(result, null, 2)}\n`);
  console.log(
    JSON.stringify({
      scripts: result.scripts.length,
      roles: result.roles.length,
      ambiguousRoles: result.roles.filter((row) => row.scripts.length > 1).length,
    }),
  );
} catch {
  console.error("[generate-worker-script-map] FAILED (exit 1)");
  process.exitCode = 1;
}
