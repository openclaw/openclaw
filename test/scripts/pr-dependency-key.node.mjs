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

function decide(input = rows, tree = "first-tree", policy = audit) {
  const context = {
    createHash,
    projectDependencyInputs,
    process: { ...runtime, versions: { modules: runtime.modules } },
    console: { error: assert.fail, log: assert.fail },
  };
  const result = runInNewContext(`${source}\ndependencyKey`, context)(input, tree, policy);
  return JSON.parse(JSON.stringify(result));
}

test("dependency key reasons preserve audited reuse and conservative key bytes", () => {
  const shared = decide();
  assert.deepEqual(shared, {
    key: expectedKey([rows.slice(0, -1), [true]]),
    scope: "audited-inputs",
    reason: null,
  });
  assert.deepEqual(
    decide([...rows.slice(0, -1), row("src/page.ts", "changed")], "next-tree"),
    shared,
  );
  assert.notEqual(decide(rows.slice(0, -1)).key, shared.key);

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

test("the existing install diagnostic identifies key scope and reason", () => {
  const messages = wrapper.match(
    /^\s*console\.error\(`Installing frozen scripts\/pr dependencies[^\n]+$/gm,
  );
  assert.equal(messages?.length, 1);
  const statement = messages[0].trim();
  for (const identity of [
    decide(),
    decide(rows, "first-tree", null),
    decide([...rows, row("dist/index.js", "built")]),
  ]) {
    const stderr = [];
    const context = {
      identity,
      revision: "a".repeat(40),
      console: { error: (value) => stderr.push(value) },
    };
    runInNewContext(statement, context);
    assert.equal(stderr.length, 1);
    assert.match(stderr[0], new RegExp(`key scope: ${identity.scope}`));
    if (identity.reason) {
      assert.ok(stderr[0].includes(`, ${identity.reason}`));
    }
    assert.doesNotMatch(stderr[0], /re-audit/);
  }
});
