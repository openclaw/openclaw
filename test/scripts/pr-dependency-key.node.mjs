import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { runInNewContext } from "node:vm";
import { projectDependencyInputs } from "../../scripts/pr-lib/materialize-dependencies.mjs";

const wrapper = readFileSync(new URL("../../scripts/pr", import.meta.url), "utf8");
const start = wrapper.indexOf("function dependencyKey(");
const end = wrapper.indexOf("\nfunction materializeDependencies(", start);
assert.ok(start > 0 && end > start);
const source = wrapper.slice(start, end);
const runtime = { platform: "darwin", arch: "arm64", modules: "147" };
const hash = (value) => createHash("sha256").update(value).digest("hex");
const row = (name, content, mode = "100644") =>
  `${mode} blob ${createHash("sha1").update(content).digest("hex")}\t${name}`;
const rows = [
  row("package.json", "manifest"),
  row("pnpm-lock.yaml", "lock"),
  row("scripts/prepare.mjs", "read schema.sql"),
  row("schema.sql", "schema"),
  row("src/page.ts", "unrelated"),
];
const audit = {
  files: ["scripts/prepare.mjs", "schema.sql"],
  directories: [],
  presence: ["src"],
  runtime,
  auditSha256: hash(rows.slice(0, -1).join("\0")),
};
const expectedKey = (identity) =>
  hash(JSON.stringify([identity, runtime.platform, runtime.arch, runtime.modules]));

function decide(input, tree, policy, readBlob, project = projectDependencyInputs) {
  const context = {
    createHash,
    projectDependencyInputs: project,
    process: { ...runtime, versions: { modules: runtime.modules } },
    console: { error: assert.fail, log: assert.fail },
  };
  const key = runInNewContext(`${source}\ndependencyKey`, context);
  return structuredClone(key(input, tree, policy, readBlob));
}

test("dependency key reasons preserve audited reuse and conservative key bytes", () => {
  const shared = decide(rows, "first-tree", audit);
  assert.deepEqual(shared, {
    key: expectedKey([rows.slice(0, -1), [true]]),
    scope: "audited-inputs",
    reason: null,
  });
  assert.deepEqual(
    decide([...rows.slice(0, -1), row("src/page.ts", "changed")], "next-tree", audit),
    shared,
  );
  assert.notEqual(decide(rows.slice(0, -1), "first-tree", audit).key, shared.key);

  const cases = [
    [rows, null, "audit-missing"],
    ...Object.keys(runtime).map((field) => [
      rows,
      { ...audit, runtime: { ...runtime, [field]: "different" } },
      "runtime-mismatch",
    ]),
    [[...rows, row("dist/index.js", "built")], audit, "tracked-dist"],
    [rows.filter((entry) => !entry.endsWith("\tschema.sql")), audit, "audit-inputs-changed"],
    [
      [...rows.slice(0, 3), row("schema.sql", "src/page.ts", "120000"), rows[4]],
      audit,
      "audit-inputs-changed",
    ],
    [
      [rows[0], rows[1], row("scripts/prepare.mjs", "read new-input.ts"), ...rows.slice(3)],
      audit,
      "audit-inputs-changed",
    ],
    [[...rows, row("patches/new.patch", "patch")], audit, "audit-inputs-changed"],
    [[...rows, row("workspace/package.json", "workspace")], audit, "audit-inputs-changed"],
  ];
  for (const [input, policy, reason] of cases) {
    assert.deepEqual(decide(input, "first-tree", policy), {
      key: expectedKey("first-tree"),
      scope: "full-tree",
      reason,
    });
    assert.equal(decide(input, "next-tree", policy).key, expectedKey("next-tree"));
  }
  assert.throws(() => decide(rows, "first-tree", { ...audit, runtime: null }));
  assert.throws(() => decide(rows, "first-tree", { ...audit, files: null }));
});

test("a new test command or asset list changes the install once and keeps recovery exact", () => {
  const blobs = new Map();
  function entry(path, manifest) {
    const bytes = Buffer.from(
      typeof manifest === "string" ? manifest : `${JSON.stringify(manifest, null, 2)}\n`,
    );
    const oid = createHash("sha1").update(`blob ${bytes.length}\0`).update(bytes).digest("hex");
    blobs.set(oid, bytes);
    return `100644 blob ${oid}\t${path}`;
  }
  const read = (oid, limit) => {
    assert.equal(limit, 1024 * 1024);
    return blobs.get(oid);
  };
  const blob = (record) => record.split(" ")[2].split("\t")[0];
  const scripts = { prepare: "node scripts/prepare.mjs", "test:unit": "node --test a" };
  const plugin = "extensions/example/package.json";
  const assets = (staticAssets) => entry(plugin, { openclaw: { build: { staticAssets } } });
  const asset = { source: "a.js", output: "a.js" };
  const base = [entry("package.json", { scripts }), assets([asset]), ...rows.slice(1, -1)];
  const policy = {
    ...audit,
    auditSha256: hash(base.join("\0")),
    manifestMetadata: {
      "package.json": { blob: blob(base[0]), field: "testCommands" },
      [plugin]: { blob: blob(base[1]), field: "staticAssets" },
    },
  };
  const command = entry("package.json", { scripts: { ...scripts, "test:unit": "node --test b" } });
  const list = assets([asset, { source: "b.js", output: "b.js" }]);
  const notes = row("patches/README.md", "notes");
  const sourceA = rows.at(-1);
  const sourceB = row("src/page.ts", "changed");
  const triggers = ["binding.gyp", "package.json5", "package.yaml"];
  const nearMisses = triggers.flatMap((name) => [
    row(`workspace/not-${name}`, "ignored"),
    row(`workspace/${name}.bak/file`, "ignored"),
    row(name.replace(".", "-"), "ignored"),
  ]);
  const keys = new Set();
  for (const [root, extension] of [base, [command, base[1]], [base[0], list], [command, list]]) {
    const raw = [root, extension, ...base.slice(2)];
    const current = decide([...raw, notes, sourceA, ...nearMisses], "tree-a", policy, read);
    assert.equal(current.scope, "audited-inputs");
    assert.equal(current.key, expectedKey([raw, [true]]));
    assert.deepEqual(decide([...raw, sourceB], "tree-b", policy, read), current);
    assert.deepEqual(projectDependencyInputs([...raw, notes], policy, read).inputs, raw);
    keys.add(current.key);
  }
  assert.equal(keys.size, 4);

  const changed = [command, list, ...base.slice(2)];
  const duplicate = blobs
    .get(blob(command))
    .toString()
    .replace('"scripts":', '"scripts": {}, "scripts":');
  const large = { ...scripts, "test:unit": "a".repeat(1024 * 1024) };
  const invalid = [
    [entry("package.json", { scripts: large }), list],
    [entry("package.json", { scripts: { ...scripts, prepare: "node other" } }), list],
    [entry("package.json", { scripts: { ...scripts, "test:added": "new" } }), list],
    [entry("package.json", { scripts, dependencies: { other: "1" } }), list],
    [entry("package.json", { scripts: { ...scripts, "test:unit": null } }), list],
    [entry("package.json", "{"), list],
    [entry("package.json", duplicate), list],
    [command, assets([{ ...asset, unexpected: true }])],
    [command.replace("100644", "120000"), list],
    [command.replace("100644", "100755"), list],
    [command, list, row("PACKAGE.JSON", "duplicate")],
  ];
  for (const name of triggers) {
    const mixed = name[0].toUpperCase() + name.slice(1);
    for (const path of [name, `workspace/${mixed}`, `workspace/${name}/file`]) {
      invalid.push([command, list, row(path, "trigger")]);
    }
  }
  for (const prefix of invalid) {
    const input = [...prefix, ...base.slice(2), notes];
    assert.equal(decide(input, "changed", policy, read).reason, "audit-inputs-changed");
    const projected = projectDependencyInputs(input, policy, read);
    assert.equal(projected.audited, false);
    assert.deepEqual(projected.inputs, input);
  }
  const wrongBlob = (oid) => blobs.get(oid === blob(command) ? blob(base[0]) : oid);
  const missing = () => {
    throw new Error("missing");
  };
  for (const reader of [undefined, wrongBlob, missing]) {
    assert.equal(decide(changed, "no-blob", policy, reader).scope, "full-tree");
  }
  const retained = (records, rules) => {
    const { inputs, presence, hasDist } = projectDependencyInputs(records, rules);
    return { inputs, presence, hasDist };
  };
  assert.equal(decide(base, "old", policy, read, retained).key, expectedKey([base, [false]]));
  assert.equal(decide(changed, "old", policy, read, retained).scope, "full-tree");
  const dist = [...changed, row("dist/a", "built")];
  assert.equal(decide(dist, "dist", policy, read).reason, "tracked-dist");
  const lock = changed.with(2, row("pnpm-lock.yaml", "new"));
  assert.equal(decide(lock, "lock", policy, read).scope, "full-tree");
});
