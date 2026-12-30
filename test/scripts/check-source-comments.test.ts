import { execFileSync } from "node:child_process";
import { unlinkSync } from "node:fs";
import { afterEach, expect, it } from "vitest";
import { collectNewSourceComments } from "../../scripts/check-source-comments.mts";
import { useAutoCleanupTempDirTracker } from "../helpers/temp-dir.js";
import { createNestedGitEnv } from "../helpers/temp-repo.js";
import { fixtureFiles } from "./script-fixture-files.test-support.js";

const dirs = useAutoCleanupTempDirTracker(afterEach);
const environmentTag = "@vitest-environment";

function fixture(source = "// existing\nexport const value = 1;\n/* old explanation */\n") {
  const root = dirs.make("source-comments-");
  const { write, file } = fixtureFiles(root);
  const git = (...args: string[]) =>
    execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.com", ...args], {
      cwd: root,
      env: createNestedGitEnv(),
      stdio: "ignore",
    });
  git("init");
  write("src/old.ts", source);
  git("add", ".");
  git("commit", "-qm", "base");
  const check = (staged = false) => collectNewSourceComments(root, { base: "HEAD", staged });
  return { write, git, check, file };
}

it("checks the index independently and rejects replacements, duplicates and inline prose", () => {
  const { write, git, check } = fixture();
  write("src/old.ts", "// existing\nexport const value = 2; /* new explanation */\n");
  git("add", ".");
  write("src/old.ts", "// existing\n// existing\nexport const value = 3;\n");
  expect(check(true)).toEqual(["src/old.ts:2"]);
  expect(check()).toEqual(["src/old.ts:2"]);
  write("src/old.ts", "export const value = 2;\n");
  expect(check()).toEqual([]);
  expect(check(true)).toEqual(["src/old.ts:2"]);
});

it("checks changed index blobs omitted by sparse checkout in working-tree mode", () => {
  const { write, git, check } = fixture();
  const file = write(
    "src/old.ts",
    "// existing\n// Added outside the cone.\nexport const x = 2;\n",
  );
  git("add", ".");
  git("update-index", "--skip-worktree", "src/old.ts");
  unlinkSync(file);
  expect(check()).toEqual(["src/old.ts:2"]);
});

it("rejects new unchecked TypeScript suppressions but keeps negative type tests", () => {
  const { write, git, check } = fixture("// @ts-ignore old debt\nrun();\n");
  write(
    "src/old.ts",
    [
      "// @ts-nocheck",
      "// @ts-ignore old debt",
      "run();",
      "// @ts-ignore old debt",
      "run();",
      "// @ts-expect-error invalid API input",
      "run(false);",
      "// @ts-check",
      "export const example = '// @ts-ignore';",
    ].join("\n"),
  );
  git("add", ".");
  expect(check(true)).toEqual(["src/old.ts:1", "src/old.ts:4"]);
});

it("transfers debt only once for an exact unstaged move", () => {
  const source = "// existing\nexport const x = 1;\n";
  const { write, check, file } = fixture(source);
  unlinkSync(file("src/old.ts"));
  write("src/moved.ts", source);
  expect(check()).toEqual([]);
  write("src/second.ts", source);
  expect(check()).toEqual(["src/second.ts:1"]);
});

it("keeps declaration docs on exported type surfaces without exempting implementations", () => {
  const { write, git, check } = fixture();
  write(
    "src/api.ts",
    [
      "/** The permission mode and root a run executes under. */",
      "export type ExecutionGrant = Readonly<{",
      "  /** The mode inherited from the sender. */",
      "  permissionCeiling?: string;",
      "}>;",
      "export interface ModelCompat {",
      "  /** Explicit false disables tool schemas. */",
      "  supportsTools?: boolean;",
      "  // Explain the implementation.",
      "  recordReview(): void;",
      "}",
      "export class CronService {",
      "  /** Records an automation review. */",
      "  async recordReview() {",
      "    /** Local implementation detail. */",
      "    const value = 1; return value;",
      "  }",
      "  /** Private implementation detail. */",
      "  private helper() {}",
      "}",
      "/** Not exported. */",
      "type Internal = {",
      "  /** Local field. */",
      "  value: string;",
      "};",
      "/** Returns the mode of the requesting session. */",
      "export function mode() { return 'read'; }",
      "/** Detached prose. */",
      "/* An intervening comment. */",
      "export interface Other {}",
    ].join("\n"),
  );
  git("add", ".");
  expect(check(true)).toEqual([9, 15, 18, 21, 23, 28, 29].map((line) => `src/api.ts:${line}`));
});

it("keeps public accessors, constructors and signature docs but checks private ones", () => {
  const { write, check } = fixture();
  write(
    "src/public.ts",
    [
      "export class Queue {",
      "  /** Creates an empty queue. */",
      "  constructor() {}",
      "  /** Current queue depth. */",
      "  get depth() { return 0; }",
      "  /** Changes the capacity. */",
      "  set capacity(value: number) {}",
      "  /** Internal queue index. */",
      "  private get index() { return 0; }",
      "}",
      "export interface Factory {",
      "  /** Creates a queue. */",
      "  new (): Queue;",
      "  /** Finds the current queue. */",
      "  (): Queue;",
      "  /** Queue by name. */",
      "  [key: string]: Queue;",
      "}",
      "export class Internal {",
      "  /** Hidden constructor. */",
      "  private constructor() {}",
      "}",
    ].join("\n"),
  );
  expect(check()).toEqual(["src/public.ts:8", "src/public.ts:20"]);
});

it("does not charge unchanged JSDoc when a type stops being exported", () => {
  const type =
    "type UsageCurve = {\n  /** Per day: x as a fraction of the width. */\n  points: number[];\n};\n";
  const { write, git, check } = fixture(`export ${type}`);
  write("src/old.ts", type);
  git("add", ".");
  expect(check(true)).toEqual([]);
  write("src/old.ts", `// Per day: x as a fraction of the width.\nexport ${type}`);
  expect(check()).toEqual(["src/old.ts:1"]);
  write("src/old.ts", type.replace("fraction", "percentage"));
  expect(check()).toEqual(["src/old.ts:2"]);
});

it("matches ordinary occurrences independently of new public summaries", () => {
  const ordinary = "const cap = 10; // Current queue depth.\n";
  const summary = "/** Current queue depth. */\nexport function depth() { return cap; }\n";
  const { write, git, check } = fixture(ordinary);
  write("src/old.ts", ordinary + summary);
  git("add", ".");
  expect(check(true)).toEqual([]);
  write("src/old.ts", summary + ordinary + "// Current queue depth.\n");
  expect(check()).toEqual(["src/old.ts:4"]);
  git("commit", "-qm", "document depth");
  expect(check()).toEqual(["src/old.ts:4"]);
});

it("keeps Vitest module tags on test targets without exempting surrounding prose", () => {
  const { write, git, check } = fixture();
  const tag = "@module-tag";
  write(
    "src/backup.postgres.test.ts",
    [
      `// ${tag} postgres-backup`,
      "/**",
      ` * ${tag} db/backup_2`,
      " * Not part of the tag.",
      " */",
      `// ${tag}`,
      `// ${tag} postgres-backup extra prose`,
      `// ${tag}ged postgres-backup`,
      `// ${tag} bad.tag`,
      `// ${tag} ---`,
      `// ${tag} postgres-backup-`,
    ].join("\n"),
  );
  write("src/backup.ts", `// ${tag} postgres-backup\n`);
  write("test/helper.ts", `// ${tag} postgres-backup\n`);
  git("add", ".");
  expect(check(true)).toEqual([
    ...[4, 6, 7, 8, 9, 10, 11].map((line) => `src/backup.postgres.test.ts:${line}`),
    "src/backup.ts:1",
    "test/helper.ts:1",
  ]);
});

it("only keeps mock isolation reasons attached to an eligible mock factory", () => {
  const { write, git, check } = fixture();
  const reason = "// mock-isolation: use synthetic preferences";
  const call = 'vi.mock("./old.js", () => ({ read: vi.fn() }));';
  const file = "src/preferences.test.ts";
  write(
    file,
    [
      'import { vi as fake } from "vitest";',
      reason,
      call,
      reason,
      "",
      call,
      reason,
      "const other = true;",
      reason,
      'vi.mock("./old.js");',
      reason,
      'vi.mock("./old.js", { spy: true });',
      reason,
      'fake.doMock(import("./old.js"), () => ({}));',
      reason,
      'vi.mock("third-party", () => ({}));',
      reason,
      'vi.mock("./missing.js", () => ({}));',
      reason,
      reason,
      call,
    ].join("\n"),
  );
  git("add", ".");
  expect(check(true)).toEqual([4, 7, 9, 11, 15, 17, 19].map((line) => `${file}:${line}`));
  write(file, `${reason}\n${call}\n`);
  git("add", ".");
  git("commit", "-qm", "isolate preferences");
  write(file, `${reason}\n\n${call}\n`);
  expect(check()).toEqual([`${file}:1`]);
});

it("matches the safety and mock readers without hiding block prose", () => {
  const { write, check } = fixture();
  write(
    "src/prod.ts",
    [
      "//SAFETY:validated input",
      "const a = input as string;",
      "const b = input as string; // SAFETY: validated inline",
      "// SAFETY: Increment the counter.",
      "let count = 0;",
      "// SAFETY: stacked extra line",
      "// SAFETY: actual assertion invariant",
      "const c = input as number;",
      "// SAFETY: not needed for const",
      "const d = [1] as const;",
      "// SAFETY: not needed for unknown",
      "const e = input as unknown;",
      "/* SAFETY: not a line directive",
      " * Extra prose. */",
      "// SAFETY:  ",
      "// oxlint-disable",
      "// oxlint-disable-next-line -- junk without rule",
      "// oxlint-disable-next-line no-console -- explicit rule",
      "// Old steering code removed (#235692): lowered size budget.",
    ].join("\n"),
  );
  write(
    "src/scope.test.ts",
    [
      "// SAFETY: test file is not a governed assertion site",
      "const x = input as string;",
      "// mock-isolation: isolate real state",
      "vi.mock('./old.js', () => ({}));",
      "/* mock-isolation: not a line directive */",
      "//mock-isolation: wrong delimiter",
      "// mock-isolation:  wrong spacing",
      "/* oxlint-disable-next-line no-console",
      " * This is implementation narration. */",
      "/*",
      ` * ${environmentTag} jsdom`,
      " * More implementation narration. */",
    ].join("\n"),
  );
  expect(check()).toEqual([
    ...[4, 6, 9, 11, 13, 14, 15, 16, 17, 19].map((line) => `src/prod.ts:${line}`),
    ...[1, 5, 6, 7, 9, 12].map((line) => `src/scope.test.ts:${line}`),
  ]);
});

it("does not exempt untyped descriptions or let their braces hide further prose", () => {
  const { write, check } = fixture();
  write(
    "src/api.ts",
    [
      "/** @param options Explains the flow.",
      " * @returns Narration with a stray {",
      " * More narration.",
      " * @param {string} value",
      " * @internal",
      " */",
      "export const f = (value: string) => value;",
    ].join("\n"),
  );
  expect(check()).toEqual(["src/api.ts:1", "src/api.ts:2", "src/api.ts:3"]);
});

it("counts only added prose lines in edited blocks, including duplicates beside tags", () => {
  const { write, git, check } = fixture(
    "/**\n * Existing summary.\n * Stale detail.\n */\n/* First line\n   Second line */\nexport const x = 1;\n",
  );
  const edited = [
    "/**",
    " * Existing summary.",
    " * @internal",
    " */",
    "  /* First line",
    "     Second line */",
    "export const x = 1;",
  ];
  write("src/old.ts", edited.join("\r\n"));
  git("add", ".");
  edited.splice(3, 0, " * New detail.", " * Existing summary.");
  write("src/old.ts", edited.join("\r\n"));
  expect(check(true)).toEqual([]);
  expect(check()).toEqual(["src/old.ts:4", "src/old.ts:5"]);
});

it("keeps legal blocks and wrapped annotations without exempting prose around tags", () => {
  const { write, check } = fixture();
  write(
    "src/new.js",
    [
      "/* Copyright 2026 Example",
      "   Permission is hereby granted. */",
      "/**",
      " * Added summary.",
      " * @param {{",
      " *   details: { name: string },",
      " * }} options",
      " * @deprecated Use the replacement",
      " * with the new options instead.",
      " * @internal Shared repository-script contract.",
      " * Added detail.",
      " */",
      "/** @typedef {object} Options",
      " * @property {string} name */",
      "export function f(options) {}",
    ].join("\n"),
  );
  expect(check()).toEqual(["src/new.js:4", "src/new.js:11"]);
});

it("keeps contiguous whole-line license headers but not separate prose", () => {
  const { write, check } = fixture();
  write(
    "src/header.ts",
    [
      "// Copyright 2026 Example",
      "// Licensed under the Apache License, Version 2.0 (the License);",
      "// you may not use this file except in compliance with the License.",
      "//",
      "// You may obtain a copy at https://www.apache.org/licenses/LICENSE-2.0",
      "",
      "// Added narration.",
      "export const value = 1; // Copyright Example",
      "// Not part of the inline notice.",
    ].join("\n"),
  );
  expect(check()).toEqual(["src/header.ts:7", "src/header.ts:9"]);
});

it("recognizes attributed and wrapped legal notices in blocks and standalone line runs", () => {
  const { write, git, check } = fixture();
  write(
    "src/licenses.ts",
    [
      "/*!",
      " * MIT License",
      " *",
      " * Copyright (c) 2026 Example",
      " * Permission is hereby granted, free of charge, to any person obtaining a copy",
      ' * of this software and associated documentation files (the "Software"), to deal',
      " * in the Software without restriction, including without limitation the rights",
      " * to use, copy, modify, merge, publish, distribute, sublicense, and/or sell",
      " * copies of the Software, and to permit persons to whom the Software is",
      " * furnished to do so, subject to the following conditions:",
      " */",
      "// The MIT License (MIT)",
      "// © 2026 Example",
      "// All rights reserved.",
      "",
      "// Adapted from Example Project",
      "//",
      "// Portions Copyright (c) 2026 Example",
      "/* Derived from Another Project",
      " * (c) 2026 Another Author */",
      "// Apache License, Version 2.0",
      '// Licensed under the Apache License, Version 2.0 (the "License");',
      "// you may not use this file except in compliance with the License.",
      "// You may obtain a copy of the License at",
      "//",
      "//     https://www.apache.org/licenses/LICENSE-2.0",
      "/* This Source Code Form is subject to the terms of the Mozilla Public",
      " * License, v. 2.0. If a copy of the MPL was not distributed with this",
      " * file, You can obtain one at https://mozilla.org/MPL/2.0/. */",
      "export const value = 1;",
    ].join("\r\n"),
  );
  git("add", ".");
  expect(check(true)).toEqual([]);
});

it("keeps yearless copyright holders and trailers without admitting narration", () => {
  const { write, check } = fixture();
  write(
    "src/holders.ts",
    [
      "// Copyright (c) Microsoft Corporation. All rights reserved.",
      "// Copyright (c) Meta Platforms, Inc. and affiliates.",
      "// Copyright OpenJS Foundation and other contributors",
      "// Copyright (c) Jane Doe <jane@example.com>",
      "// Copyright (c) the Example authors",
      "// Copyright Example <https://example.com>.",
      "// Copyright Notices are rendered here.",
      "// Copyright is displayed by the renderer.",
      "// Copyright Example and affiliates are shown here.",
    ].join("\n"),
  );
  expect(check()).toEqual(["src/holders.ts:7", "src/holders.ts:8", "src/holders.ts:9"]);
});

it("does not let a legal marker hide unrelated prose or cross comment boundaries", () => {
  const { write, check } = fixture();
  write(
    "src/mixed.ts",
    [
      "// Explain the MIT License here.",
      "// Added before the attribution.",
      "// Adapted from Example",
      "// Copyright 2026 Example",
      "// Added immediately after the notice.",
      "/* Added inside the block.",
      " * SPDX-License-Identifier: MIT",
      " * More unrelated prose. */",
      "/* Adapted from a different project */",
      "/* Copyright (c) 2026 Example */",
      "// Based on another project",
      "",
      "// © 2026 Example",
      "// MIT License handling is different here.",
      "// Copyright is displayed by the renderer.",
      "// This mentions Portions Copyright in passing.",
      "// Adapted from a project",
      "export const value = 1; // Copyright Example",
      "// All rights reserved.",
      "// SPDX-License-Identifier: MIT",
      "// Copy.",
      "// Copyright Notices are rendered here.",
    ].join("\n"),
  );
  expect(check()).toEqual(
    [1, 2, 5, 6, 8, 9, 11, 14, 15, 16, 17, 19, 21, 22].map((line) => `src/mixed.ts:${line}`),
  );
});

it("preserves license notices and JS type aliases without hiding adjacent narration", () => {
  const { write, check } = fixture();
  write(
    "src/handler.js",
    [
      "/*! Copyright 2026 Example */",
      "/*!",
      " * @license MIT",
      " * Permission is hereby granted. */",
      "// Copyright 2026 Example",
      "// Licensed under the Apache License, Version 2.0",
      "/** @callback Handler",
      " * @this {Object}",
      " * @arg {string} id",
      " * @argument {number} n",
      " * @throws {Error} */",
      "/** @enum {number} */",
      "const level = { normal: 1 };",
      "/** @typedef {object} Options",
      " * @prop {Handler} handler */",
      "/** @augments {Base<Options>} */",
      "class HandlerImpl extends Base {}",
      "// SAFETY: the validated result has a numeric level",
      "// Additional narration.",
      "/*! Not a legal notice. */",
      "const example = 1; // pragma: allowlist secret",
      "// pragma: allowlist nextline secret",
      "const another = 2;",
      "// pragma: allowlist secretive prose",
    ].join("\n"),
  );
  expect(check()).toEqual([
    "src/handler.js:18",
    "src/handler.js:19",
    "src/handler.js:20",
    "src/handler.js:24",
  ]);
});

it("allows unchanged renamed debt and machinery, but not new JSX or block narration", () => {
  const { write, git, check } = fixture();
  git("mv", "src/old.ts", "src/renamed.ts");
  write(
    "extensions/demo/view.tsx",
    [
      "// SPDX-License-Identifier: MIT",
      "// @ts-expect-error fixture",
      "const url = 'https://example.com';",
      "const template = `/* literal */`;",
      "const pattern = /[//]/;",
      "/* oxlint-disable-next-line no-console */",
      "console.log(url);",
      "// SAFETY: verified by validator",
      "const id = value as Id;",
      "/** @deprecated Use view instead. */",
      "const v = <div>// text{/* explain */}</div>;",
      "/** ordinary prose */",
      "export const x = 1;",
    ].join("\n"),
  );
  write("test/fixtures/input.ts", "// fixture\n");
  write(
    "src/routes.test.ts",
    `// ${environmentTag} jsdom\n// mock-isolation: avoid real state\nvi.mock('./renamed.js', () => ({}));\n`,
  );
  write("packages/lib/vendor/input.js", "// upstream\n");
  write("src/api.generated.ts", "// generated\n");
  git("add", ".");
  expect(check(true)).toEqual(["extensions/demo/view.tsx:11", "extensions/demo/view.tsx:12"]);
});

it("keeps reasoned database and test directives without allowing lookalikes or prose", () => {
  const { write, git, check } = fixture();
  write(
    "src/store.ts",
    [
      'import { sql } from "kysely";',
      'import type { DatabaseSync } from "node:sqlite";',
      'const ref = /* kysely-allow-raw: closed aliases */ sql.ref("id");',
      "sql.id(name); // kysely-allow-raw -- admitted schema metadata",
      "// sqlite-allow-raw: pin the read snapshot",
      'db.exec("BEGIN");',
      'db.exec("ROLLBACK"); // sqlite-allow-raw -- end the snapshot',
      "const rows = /* pg-sqlite-only: guarded recursive SQLite CTE */ query.limit(-1);",
      "// sqlite-allow-raw:",
      "// kysely-allow-raw --",
      "// kysely-allow-rawish: prose",
      "// Avoid sqlite-allow-raw: prefer the query builder.",
      "// pg-sqlite-only: not a block",
      "/* pg-sqlite-only:   */",
      "/*pg-sqlite-only: missing delimiters */",
      "// openclaw-temp-dir: allow production code",
      "export { rows };",
    ].join("\n"),
  );
  write(
    "test/store.ts",
    [
      "// openclaw-temp-dir: allow verifies raw fs cleanup",
      "const dir = mkdtempSync(prefix);",
      "const other = tmp.dir(); // openclaw-temp-dir: allow verifies tmp API behavior",
      "// openclaw-temp-dir: allow",
      "// openclaw-temp-dir: allowed by the test",
      "// sqlite-allow-raw: outside the source guard",
      "/* pg-sqlite-only: outside production */",
      "export { dir, other };",
    ].join("\n"),
  );
  git("add", ".");
  expect(check(true)).toEqual([
    ...[9, 10, 11, 12, 13, 14, 15, 16].map((line) => `src/store.ts:${line}`),
    ...[4, 5, 6, 7].map((line) => `test/store.ts:${line}`),
  ]);
});
