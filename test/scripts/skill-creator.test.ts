import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import JSZip from "jszip";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { parseDocument } from "yaml";
import { collectBundledSandboxSkills } from "../../src/skills/loading/bundled-sandbox-runtime.js";
import {
  parseSkillFrontmatter,
  resolveSkillManifestMetadata,
} from "../../src/skills/loading/frontmatter.js";
import { resolveTestNodeExecPath } from "../../src/test-utils/node-process.js";
import { useAutoCleanupTempDirTracker } from "../helpers/temp-dir.js";
import { writeSkillCreatorSourceFixture } from "./skill-creator.test-support.js";
import { createScriptTestHarness } from "./test-helpers.js";

const node = resolveTestNodeExecPath();
const suiteDirs = useAutoCleanupTempDirTracker(afterAll);
let installed: string;
const { createTempDir } = createScriptTestHarness();
beforeAll(() => {
  const source = suiteDirs.make("skill-creator-build-");
  writeSkillCreatorSourceFixture(source);
  execFileSync(node, ["scripts/prepare-skill-creator.mjs"], { cwd: source, timeout: 30_000 });
  installed = path.join(suiteDirs.make("skill-creator-installed-"), "installed skill");
  fs.cpSync(path.join(source, "skills/skill-creator"), installed, { recursive: true });
});

function fixture() {
  const cwd = createTempDir("skill-creator-caller-");
  const source = path.join(cwd, "my-skill");
  fs.mkdirSync(source);
  const manifest = path.join(source, "SKILL.md");
  fs.writeFileSync(manifest, "---\nname: sample\ndescription: Sample skill.\n---\n");
  const run = (action: string, ...args: string[]) =>
    spawnSync(
      node,
      [path.join(installed, "scripts", "skill-creator.mjs"), action, source, ...args],
      {
        cwd,
        env: { ...process.env, PATH: cwd },
        encoding: "utf8",
        timeout: 30_000,
      },
    );
  return { cwd, source, manifest, run };
}

describe("detached skill-creator CLI", () => {
  it("preserves the installed helper when the bundled parser lacks the required method", () => {
    const cwd = createTempDir("skill-creator-publish-");
    writeSkillCreatorSourceFixture(cwd);
    const skill = path.join(cwd, "skills/skill-creator");
    const output = path.join(skill, "scripts/skill-creator.mjs");
    fs.mkdirSync(path.dirname(output), { recursive: true });
    const previous = fs.readFileSync(path.join(installed, "scripts/skill-creator.mjs"));
    fs.writeFileSync(output, previous);
    const source = path.join(cwd, "scripts/skill-creator.mjs");
    fs.writeFileSync(
      source,
      fs.readFileSync(source, "utf8").replace("Parser.parsePyYaml(", "Parser.missingParser("),
    );
    const build = spawnSync(node, ["scripts/prepare-skill-creator.mjs"], { cwd, encoding: "utf8" });
    expect(build.status).toBe(1);
    expect(build.stderr).toContain("missingParser");
    expect(fs.readFileSync(output)).toEqual(previous);
    expect(fs.readdirSync(path.dirname(output))).toEqual(["skill-creator.mjs"]);
    expect(fs.readdirSync(path.join(cwd, ".tmp"))).toEqual([]);
  });

  it("preserves the bundled creator runtime declaration and helper when packaged", async () => {
    const { cwd, source, manifest, run } = fixture();
    fs.cpSync(installed, source, { recursive: true });
    const contents = fs.readFileSync(manifest, "utf8");
    expect(resolveSkillManifestMetadata(parseSkillFrontmatter(contents))?.sandboxRuntime).toBe(
      "node",
    );
    const packageRoot = suiteDirs.make("skill-creator-package-");
    fs.cpSync(installed, path.join(packageRoot, "skills", "skill-creator"), { recursive: true });
    expect((await collectBundledSandboxSkills(packageRoot)).skills).toEqual({
      "skills/skill-creator": {
        name: "skill-creator",
        revision: expect.stringMatching(/^[a-f0-9]{64}$/u),
      },
    });
    expect(run("validate").status).toBe(0);
    const result = run("package");
    expect(result.status, result.stderr).toBe(0);
    const zip = await JSZip.loadAsync(fs.readFileSync(path.join(cwd, "my-skill.skill")), {
      checkCRC32: true,
    });
    expect(await zip.file("my-skill/SKILL.md")!.async("string")).toBe(contents);
    expect(await zip.file("my-skill/scripts/skill-creator.mjs")!.async("nodebuffer")).toEqual(
      fs.readFileSync(path.join(installed, "scripts", "skill-creator.mjs")),
    );
    expect(await zip.file("my-skill/license.txt")!.async("nodebuffer")).toEqual(
      fs.readFileSync(path.join(installed, "license.txt")),
    );
  });

  it("explains the installed helper invocation for invalid arguments", () => {
    const { run } = fixture();
    const result = run("unknown");
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('node "<skill-base>/scripts/skill-creator.mjs" validate');
    expect(result.stderr).toContain('node "<skill-base>/scripts/skill-creator.mjs" package');
    expect(result.stderr).toContain("With Bun, replace node with bun.");
  });

  const cases: [string, boolean, string][] = [
    [
      "name: sample\ndescription: Useful\nmetadata:\n  <<:\n    2026-02-30: note",
      false,
      "Invalid YAML",
    ],
    [
      "name: sample\ndescription: Useful\nmetadata:\n  <<: !unused\n    !!int nope: note",
      false,
      "Invalid YAML",
    ],
    [
      "name: sample\ndescription: Useful\nmetadata:\n  <<: !unused\n    !!str 2026-02-30: note",
      true,
      "valid",
    ],
    [
      "name: sample\ndescription: Useful\nmetadata:\n  nested:\n    pairs: !!pairs [&entry {<<: !!set {1}}]\n  copied: {<<: *entry}",
      true,
      "valid",
    ],
    [
      "name: sample\ndescription: Useful\nmetadata:\n  nested:\n    pairs: !!omap [&entry {<<: !!set {1: nonnull}}]\n  copied: {<<: *entry}",
      true,
      "valid",
    ],
    ["<<: !!set {name: valid, description: useful}", true, "valid"],
    ["name: valid\ndescription: useful\nmetadata: !!set {field: value}", true, "valid"],
    [
      "%TAG !t! tag:example.com,\n--- {<<: !t!section!item {name: valid, description: Useful}}",
      true,
      "valid",
    ],
    [
      "name: valid\nmetadata: [&a {description: yes}, &b {description: Useful}]\n<<: [*a, *b, *a]",
      false,
      "Description must be a string",
    ],
    [
      "name: valid\ndescription: useful\nmetadata: !!pairs [2026-02-30: note]",
      false,
      "Invalid YAML",
    ],
    [
      "name: valid\nmetadata: !!pairs [&entry {<<: {description: Useful}}]\n<<: *entry",
      true,
      "valid",
    ],
    [
      "name: valid\nmetadata: !!pairs [&entry {<<: *entry, description: Useful}]\n<<: *entry",
      false,
      "Invalid YAML",
    ],
    [
      "name: valid\ndescription: !!str {=: Useful, ignored: &m <<}\nmetadata: {*m : {k: v}}",
      true,
      "valid",
    ],
    [
      "name: valid\ndescription: !!str {=: Useful, ignored: &m <<}\nmetadata: {*m : {k: v}, again: *m}",
      false,
      "Merge tag requires a mapping key",
    ],
    [
      "name: valid\ndescription: useful\nmetadata: {<<: {[a]: b, =: c}}",
      false,
      "Unhashable mapping key",
    ],
    ["name: valid\ndescription: useful\nmetadata: !!pairs [{? [a]: b}]", true, "valid"],
    [
      "%TAG !t! tag:example.com,%ZZ\n--- {<<: !t!map {name: sample, description: Useful}}",
      false,
      "Invalid YAML",
    ],
    ["%TAG !t! tag:yaml.org,2002:%73\n--- {name: sample, description: !t!tr yes}", true, "valid"],
    [
      "name: sample\ndescription: !!str {=: Useful, ignored: !!pairs [{k: v, unused: *missing}]}",
      false,
      "Invalid YAML",
    ],
    [
      "name: sample\ndescription: !!str {ignored: !!pairs [{k: v, unused: &h Useful}], =: *h}",
      true,
      "valid",
    ],
    ["name: sample\nmetadata: !!omap [&h {description: Useful}]\n<<: *h", true, "valid"],
    ["name: valid\ndescription: useful\nmetadata: [?-]", true, "valid"],
    ["<<: !<!!> {name: valid, description: useful}", true, "valid"],
    ["name: valid\ndescription: useful\nmetadata: !<!!> {k: v}", false, "Invalid YAML"],
    ["name: valid\ndescription: !<!> yes", false, "Description must be a string"],
    ['name: valid\ndescription: ! "yes"', false, "Description must be a string"],
    ["name: valid\ndescription: !<%21> words", true, "valid"],
    ['name: valid\ndescription: !!str {!<!> "=": text}', true, "valid"],
    ['name: valid\ndescription: !<!> "="', false, "Invalid YAML"],
    ["%CUSTOM payload\t\n--- {name: valid, description: useful}", true, "valid"],
    ["%CUSTOM\tpayload\n--- {name: valid, description: useful}", false, "Invalid YAML"],
    ["%YAML 1.1\t\n--- {name: valid, description: useful}", false, "Invalid YAML"],
    ["<<: !<tag:yaml.org,2002:map%ZZ> {name: valid, description: useful}", false, "Invalid YAML"],
    ["name: valid\ndescription: !<tag:yaml.org,2002:%73tr> yes", true, "valid"],
    ["name: valid\ndescription: useful\nmetadata: [\none\x1btwo\n]", false, "Invalid YAML"],
    ["name: valid\ndescription: !<tag:yaml.org,2002:strX {=: useful}", false, "Invalid YAML"],
    ["name: valid\ndescription: useful\nmetadata: {\n&a\nkey: value}", false, "Invalid YAML"],
    ["name: valid\ndescription: useful\nmetadata: {? &a\n  key: value}", true, "valid"],
    [`name: valid\ndescription: useful\nmetadata:\n  ${"🦊".repeat(1024)}: value`, true, "valid"],
    [
      `name: valid\ndescription: useful\nmetadata:\n  ${"🦊".repeat(1025)}: value`,
      false,
      "Invalid YAML",
    ],
    [`name: valid\ndescription: useful\nmetadata: [${"🦊".repeat(1024)}: value]`, true, "valid"],
    [
      `name: valid\ndescription: useful\nmetadata:\n  &a ${"🦊".repeat(1022)}: value`,
      false,
      "Invalid YAML",
    ],
    [
      `name: valid\ndescription: useful\nmetadata:\n  ? ${"🦊".repeat(1025)}\n  : value`,
      true,
      "valid",
    ],
    [
      `name: valid\ndescription: useful\nmetadata: {&a ${"x".repeat(1022)}: value}`,
      false,
      "Invalid YAML",
    ],
    ["name: valid\ndescription: useful\nmetadata: [\n:value\n]", false, "Invalid YAML"],
    ["name: valid\ndescription: useful\nmetadata: [? :value]", true, "valid"],
    ["name: valid\ndescription: useful\nmetadata: !!binary {=}", true, "valid"],
    ["<<: !!binary {name: valid, description: useful}", true, "valid"],
    ["<<: !!binary [{name: valid}, {description: useful}]", true, "valid"],
    ["<<: !!unknown {name: valid, description: useful}", true, "valid"],
    ["name: valid\ndescription: useful\nmetadata: !!unknown {field: value}", false, "Invalid YAML"],
    ["!!omap [{name: sample}, {description: Useful skill.}]", false, "YAML dictionary"],
    ["name: valid\ndescription: useful\nmetadata: [\nwhat?why\n]", false, "Invalid YAML"],
    ["name: valid\ndescription: useful\nmetadata: [?why, 'what?why']", true, "valid"],
    ["name: valid\ndescription: useful\nmetadata: {&eq =: text, copy: *eq}", true, "valid"],
    ["name: valid\ndescription: useful\nmetadata: {<<: {&eq =: text}, copy: *eq}", true, "valid"],
    ["name: valid\ndescription: useful\nmetadata: [{&eq =: text}, *eq]", false, "Invalid YAML"],
    ["name: valid\nmetadata: &key description\n*key: Useful", true, "valid"],
    ['name: valid\ndescription: useful\nmetadata: [\n"one\ncontinued"]', true, "valid"],
    ["name: valid\ndescription: useful\nmetadata: [\none\n]", true, "valid"],
    ["name: valid\ndescription: useful\nmetadata: [one\n\ttwo\n]", false, "Invalid YAML"],
    ["name: valid\ndescription: useful\nmetadata: !!binary [SGk=]", false, "Invalid YAML"],
    ["name: valid\ndescription: useful\nmetadata: !!binary {a: b}", false, "Invalid YAML"],
    ["name: valid\ndescription: useful\nmetadata: !!binary {=: SGk=}", true, "valid"],
    ["name: valid\ndescription: !!str {=: 001, =: 002}", true, "valid"],
    ["name: valid\nmetadata: &v useful\ndescription: !!str {=: *v}", true, "valid"],
    ["name: valid\ndescription: !!str {ignored: !other x, =: !!int BAD}", true, "valid"],
    ["name: valid\ndescription: !!str {ignored: *missing, =: ok}", false, "Invalid YAML"],
    ["name: valid\ndescription: !!str {=: [a]}", false, "Invalid YAML"],
    ['name: valid\ndescription: !!str {"=": hello}', false, "Invalid YAML"],
    [
      "name: valid\ndescription: useful\nmetadata: !!timestamp {=: 2020-01-01}",
      false,
      "Invalid YAML",
    ],
    ["name: y\ndescription: 1e3\nmetadata: {group: [yes, no]}", true, "valid"],
    ["name: valid\ndescription: !!float 1e3", false, "Description must be a string"],
    [
      'name: valid\ndescription: "a\ncontinued description"\nmetadata: [!!int "1\u0085", \'two\nwords\']',
      true,
      "valid",
    ],
    ['name: valid\ndescription: "first\n...\nsecond"', false, "Invalid YAML"],
    ['name: valid\ndescription: "first\nsecond"\nmetadata: [\n...\n  ]', false, "Invalid YAML"],
    [
      'name: valid\ndescription: "first\nsecond"\nmetadata: [\n  "...",\n  "one\ntwo"\n]',
      true,
      "valid",
    ],
    [
      'name: valid\ndescription: "first\nsecond"\nmetadata: |2-\n    alpha\n  beta\n  gamma\nlicense: MIT',
      true,
      "valid",
    ],
    [
      "name: valid\ndescription: 'first\nsecond'\nmetadata: 'open\nline''\n... # '",
      false,
      "Invalid YAML",
    ],
    ['name: valid\ndescription: "unfinished\nvalue\\"', false, "Invalid YAML"],
    ['name: valid\ndescription: "unfinished\\"', false, "Invalid YAML"],
    ["name: valid\ndescription: 'first\nsecond'\nmetadata: 'unclosed''", false, "Invalid YAML"],
    ['name: valid\ndescription: plain\nmetadata: {"one\ntwo": value}', false, "Invalid YAML"],
    [
      "name: valid\ndescription: useful\nmetadata: [!!float 1e3, !!float 3, !!float 1:20]",
      true,
      "valid",
    ],
    ["name: valid\ndescription: useful\nmetadata: {scale: !!float 1e3oops}", false, "Invalid YAML"],
    ['name: valid\ndescription: useful\nmetadata: !!float "\\x851.5\\x85"', true, "valid"],
    ['name: valid\ndescription: useful\nmetadata: !!float "\\uFEFF1.5"', false, "Invalid YAML"],
    [
      "name: valid\ndescription: useful\nmetadata: [!!null ignored, !!bool yEs, !!bool OfF, !!int 0o12, !!int ' ١٢ ', !!int 1:-2, !!binary SG=k=, !!binary '!!!']",
      true,
      "valid",
    ],
    ...[
      "!!bool y",
      "!!bool ' yes'",
      "!!int 09",
      "!!int 0x_",
      "!!int ' 0x10'",
      "!!binary SGk=aa",
      "!!binary A",
      "!!binary é",
      "<<",
      "!!merge arbitrary",
    ].map((value): [string, boolean, string] => [
      `name: valid\ndescription: useful\nmetadata: [${value}]`,
      false,
      "Invalid YAML",
    ]),
    ["!!merge arbitrary: {name: valid, description: merged}", true, "valid"],
    ["name: sample\n? !!merge [note]\n: {description: Useful}", true, "valid"],
    ["name: sample\n? !!value {=: description}\n: Useful", true, "valid"],
    ["name: sample\ndescription: Useful\nmetadata: !!value {=: hidden}", false, "Invalid YAML"],
    ["<<: {name: old--name, description: merged}\n<<: {name: valid}", true, "valid"],
    ["<<: [{name: valid}, {name: old--name}]\ndescription: merged", true, "valid"],
    ["name: fixed\n<<: {name: invalid--name, description: merged}", true, "valid"],
    ["!!str <<: {name: valid, description: merged}", false, "Unexpected key"],
    ["name: valid\ndescription: useful\nmetadata: {!!str <<: ordinary}", true, "valid"],
    ["name: valid\ndescription: useful\nmetadata: {&k <<: {a: 1}, *k : {b: 2}}", true, "valid"],
    [
      "name: valid\ndescription: useful\nmetadata: {&k <<: {a: 1}, value: *k}",
      false,
      "Invalid YAML",
    ],
    [
      "name: valid\ndescription: useful\nmetadata: {a: &k [1, 2], *k : value}",
      false,
      "Invalid YAML",
    ],
    ["name: yes\ndescription: useful", false, "Name must be a string"],
    ["name: valid\ndescription: 1.3e+2", false, "Description must be a string"],
    ["name: old--name\nname: valid\ndescription: >-\n  a descriptive\n  sentence", true, "valid"],
    ["name: valid\ndescription: !unknown text", false, "Invalid YAML"],
    ["name: valid\ndescription: Use anime style IMPORTANT: Must be kawaii", false, "Invalid YAML"],
    ['name: valid\ndescription: "Use anime style IMPORTANT: Must be kawaii"', true, "valid"],
    ["name: valid\ndescription: []", false, "Description must be a string"],
    ["name: valid\ndescription: " + "🦊".repeat(1024), true, "valid"],
    ["name: valid\ndescription: " + "🦊".repeat(1025), false, "1025 characters"],
    ['name: valid\ndescription: "  ' + "\\uD83E\\uDD8A".repeat(512) + '  "', true, "valid"],
    ['name: valid\ndescription: "' + "\\uD83E\\uDD8A".repeat(513) + '"', false, "1026 characters"],
    [
      'name: valid\nmetadata: &d "' + "\\U0000D83E\\uDD8A".repeat(513) + '"\ndescription: *d',
      false,
      "1026 characters",
    ],
    ['name: valid\ndescription: !!str {=: "' + "\\U0001f98a🦊".repeat(512) + '"}', true, "valid"],
    ['name: valid\ndescription: "' + "\\\\U0001f98a".repeat(103) + '"', false, "1030 characters"],
    ["name: valid\ndescription: '<example>'", false, "angle brackets"],
    ["name: valid\ndescription: words\nunsupported: true", false, "Unexpected key"],
    ["name: valid\ndescription: |\n  ---\n  Still in the scalar.", true, "valid"],
    ['"name": quoted\n\'description\': "Summarize # reports" # <notes>', true, "valid"],
    ['name: sample\ndescription: "Useful"# notes\nmetadata: {field: [a, b]}# more', true, "valid"],
    ["name: sample\ndescription: 'Useful'# notes\nmetadata: []# more", true, "valid"],
    ["name: sample\ndescription: |# notes\n  Useful", false, "Invalid YAML"],
    ["name: valid # note\ndescription: Summarize\n  reports # <notes>", true, "valid"],
    ["name: valid\ndescription: 'User''s # <reports>' # note", false, "angle brackets"],
    ["name: valid\ndescription: >2-\n  Summarize\n  ---\n  # <notes>", false, "angle brackets"],
    ['name: valid\ndescription: |-\n  "Unclosed literal quote', true, "valid"],
    ['name: valid\ndescription: "Unclosed quote', false, "Invalid YAML"],
    ["name: '  '\ndescription: useful", false, "Name must not be empty"],
    ['name: valid\ndescription: "\\x85\\x1f"', false, "Description must not be empty"],
    ['name: "\\x1cvalid\\x85"\ndescription: "\\ufeff"', true, "valid"],
    ['name: "\\ufeffvalid"\ndescription: useful', false, "hyphen-case"],
    [
      "name: &a valid\ndescription: *a\nmetadata: [" + Array(101).fill("*a").join(", ") + "]",
      true,
      "valid",
    ],
    [
      "name: valid\ndescription: useful\nmetadata: [&a [one, two], " +
        "*a, ".repeat(101) +
        "!unknown value]",
      false,
      "Invalid YAML",
    ],
    ["name: valid\ndescription: >-", false, "Description must not be empty"],
    ...[
      "2026-01-05T12:34:56.Z",
      "2026-01-05T12:34:56.",
      "2026-01-05 12:34:56. +02:30",
      "!!timestamp 2026-01-05T12:34:56.Z",
      "2026-01-05T12:34:56.125Z",
      "2024-02-29T00:00:00+02:30",
      "!!timestamp 0001-2-3",
    ].map((timestamp): [string, boolean, string] => [
      `name: valid\ndescription: useful\nmetadata: {created: ${timestamp}}`,
      true,
      "valid",
    ]),
    ...[
      "2026-02-30",
      "0000-01-01",
      "!!timestamp 2026-2-30",
      "2026-01-05T24:00:00Z",
      "2026-01-05T10:00:00+25:00",
    ].map((timestamp): [string, boolean, string] => [
      `name: valid\ndescription: useful\nmetadata: {created: ${timestamp}}`,
      false,
      "Invalid YAML",
    ]),
    [
      "name: valid\ndescription: useful\nmetadata: {created: !!timestamp 2026-01-05T12:34:56.invalidZ}",
      false,
      "Invalid YAML",
    ],
    [
      "name: valid\ndescription: invoke\nversion: 1.0.0\nuser-invocable: true\ndisable-model-invocation: true\ncommand-dispatch: tool\ncommand-tool: example\ncommand-arg-mode: raw",
      true,
      "valid",
    ],
  ];
  it("keeps the regular YAML parser's indentation and anchor rules", () => {
    expect(parseDocument("items: [\none\n]").errors.length).toBeGreaterThan(0);
    expect(parseDocument("value: ! yes", { version: "1.1" }).toJS()).toEqual({ value: "yes" });
    expect(parseDocument("item: &a.b one\ncopy: *a.b").toJS()).toEqual({
      item: "one",
      copy: "one",
    });
  });

  it.each(cases)("validates frontmatter case %#", (fields, valid, message) => {
    const { manifest, run } = fixture();
    fs.writeFileSync(
      manifest,
      "\uFEFF---\r\n" + fields.replaceAll("\n", "\r\n") + "\r\n--- \t\r\n",
    );
    const result = run("validate");
    expect(result.status, result.stderr).toBe(valid ? 0 : 1);
    expect(result.stdout + result.stderr).toContain(message);
  });

  it.each([
    ["08", true],
    ["09", true],
    ["+08", true],
    ["-08", true],
    ["0_8", true],
    ["0", false],
    ["00", false],
    ["07", false],
    ["8", false],
    ["2026-1-5", true],
    ["2026-01-5", true],
    ["2026-1-05", true],
    ["2026-01-05", false],
    ["2026-1-5 1:02:03", false],
    ["2026-1-5 1:2:03", true],
    ["2026-1-5 1:02:3", true],
    ["!!str 08", true],
    ['"2026-01-05"', true],
    ["2026-01-05T12:34:56.Z", false],
    ['"2026-01-05T12:34:56.Z"', true],
    ["!!str 2026-01-05T12:34:56.Z", true],
  ])("preserves the typed scalar boundary for %s", (scalar, valid) => {
    const { manifest, run } = fixture();
    fs.writeFileSync(manifest, `---\nname: sample\ndescription: ${scalar}\n---\n`);
    const result = run("validate");
    expect(result.status, result.stderr).toBe(valid ? 0 : 1);
    expect(result.stdout + result.stderr).toContain(
      valid ? "Skill is valid!" : "Description must be a string",
    );
  });

  it("packages PyYAML string scalars and preserves their aliased manifest bytes", async () => {
    for (const scalar of ["08", "2026-1-5"]) {
      const { cwd, manifest, run } = fixture();
      const content = `---\nname: &text ${scalar}\ndescription: *text\n---\n`;
      fs.writeFileSync(manifest, content);
      expect(run("validate").status).toBe(0);
      const result = run("package");
      expect(result.status, result.stderr).toBe(0);
      const zip = await JSZip.loadAsync(fs.readFileSync(path.join(cwd, "my-skill.skill")));
      expect(await zip.file("my-skill/SKILL.md")!.async("string")).toBe(content);
    }
  });

  it("accepts legacy file, group and record line separators", () => {
    const { manifest, run } = fixture();
    fs.writeFileSync(manifest, "---\x1cname: sample\x1ddescription: Sample skill.\x1e---\n");
    expect(run("validate").status).toBe(0);
  });

  it("rejects invalid file encoding and a missing closing fence", () => {
    const { manifest, run } = fixture();
    fs.writeFileSync(manifest, Buffer.from([0xff]));
    expect(run("validate").status).toBe(1);
    fs.writeFileSync(manifest, "---\nname: partial\ndescription: unfinished\n");
    expect(run("validate").stderr).toContain("Invalid frontmatter format");
  });

  it("excludes an alternate spelling of the output only when it names the same file", async () => {
    const { source, run } = fixture();
    const output = path.join(source, "my-skill.skill");
    fs.writeFileSync(path.join(source, "MY-SKILL.SKILL"), "existing resource");
    const aliasesOutput = fs.existsSync(output);
    const result = run("package", source);
    expect(result.status, result.stderr).toBe(0);
    const zip = await JSZip.loadAsync(fs.readFileSync(output), { checkCRC32: true });
    const alternate = zip.file("my-skill/MY-SKILL.SKILL");
    if (aliasesOutput) {
      expect(alternate).toBeNull();
    } else {
      expect(await alternate?.async("string")).toBe("existing resource");
    }
  });

  it("writes a readable archive in POSIX entry order and excludes the previous output", async () => {
    const { source, run } = fixture();
    fs.mkdirSync(path.join(source, "alpha"));
    fs.mkdirSync(path.join(source, "node_modules"));
    fs.writeFileSync(path.join(source, "node_modules", "unused"), "dependency");
    const script = path.join(source, "alpha", "script");
    fs.writeFileSync(script, Buffer.from([0, 255, 13, 10]), { mode: 0o755 });
    const date = new Date(2024, 2, 18, 11, 22, 35);
    fs.utimesSync(script, date, date);
    for (const file of ["alpha-before", "🦊", "\ue000"]) {
      fs.writeFileSync(path.join(source, file), file);
    }
    if (process.platform !== "win32") {
      fs.writeFileSync(path.join(source, "literal\\slash"), "backslash");
    }
    const artifact = path.join(source, "my-skill.skill");
    fs.writeFileSync(artifact, "previous", { mode: 0o640 });
    if (process.platform !== "win32") {
      fs.chmodSync(artifact, 0o640);
    }
    const result = run("package", source);
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain(fs.realpathSync(artifact));
    const zip = await JSZip.loadAsync(fs.readFileSync(artifact), { checkCRC32: true });
    const names = ["my-skill/SKILL.md", "my-skill/alpha-before", "my-skill/alpha/script"];
    if (process.platform !== "win32") {
      names.push("my-skill/literal\\slash");
    }
    names.push("my-skill/\ue000", "my-skill/🦊");
    expect(Object.keys(zip.files)).toEqual(names);
    const entry = zip.file("my-skill/alpha/script")!;
    expect(await entry.async("nodebuffer")).toEqual(Buffer.from([0, 255, 13, 10]));
    expect(entry.date.toISOString()).toBe("2024-03-18T11:22:34.000Z");
    if (process.platform !== "win32") {
      expect(Number(entry.unixPermissions) & 0o777).toBe(fs.statSync(script).mode & 0o777);
      expect(fs.statSync(artifact).mode & 0o777).toBe(0o640);
    }
    expect(fs.readdirSync(source).filter((name) => name.startsWith(".skill-"))).toEqual([]);
  });

  it.skipIf(process.platform === "win32")(
    "skips linked resources and preserves an archive after validation failure",
    async () => {
      const { cwd, source, manifest, run } = fixture();
      const file = path.join(cwd, "outside.txt");
      fs.writeFileSync(file, "outside");
      fs.symlinkSync(file, path.join(source, "linked.txt"));
      fs.symlinkSync(cwd, path.join(source, "linked-dir"), "dir");
      const artifact = path.join(cwd, "my-skill.skill");
      expect(run("package").status).toBe(0);
      const bytes = fs.readFileSync(artifact);
      expect(Object.keys((await JSZip.loadAsync(bytes)).files)).toEqual(["my-skill/SKILL.md"]);
      fs.renameSync(manifest, path.join(cwd, "manifest"));
      fs.symlinkSync(path.join(cwd, "manifest"), manifest);
      const invalid = run("package");
      expect(invalid.status).toBe(1);
      expect(invalid.stderr).toContain("SKILL.md is a symlink");
      expect(fs.readFileSync(artifact)).toEqual(bytes);
    },
  );

  it("cleans staging after a failed archive publication", () => {
    const { cwd, run } = fixture();
    const target = path.join(cwd, "my-skill.skill");
    fs.mkdirSync(target);
    fs.writeFileSync(path.join(target, "sentinel"), "existing");
    expect(run("package").status).toBe(1);
    expect(fs.readFileSync(path.join(target, "sentinel"), "utf8")).toBe("existing");
    expect(fs.readdirSync(cwd).filter((name) => name.startsWith(".skill-"))).toEqual([]);
  });

  it.skipIf(process.platform === "win32")(
    "creates the missing output directory behind a link and preserves the link on reuse",
    async () => {
      const { cwd, run } = fixture();
      const link = path.join(cwd, "out");
      fs.symlinkSync("releases/current", link, "dir");
      for (const destination of [link, path.join(link, "nested")]) {
        const result = run("package", destination);
        expect(result.status, result.stderr).toBe(0);
        const archive = fs.readFileSync(path.join(destination, "my-skill.skill"));
        expect(
          (await JSZip.loadAsync(archive, { checkCRC32: true })).file("my-skill/SKILL.md"),
        ).not.toBeNull();
        expect(fs.readlinkSync(link)).toBe("releases/current");
      }
    },
  );

  it.skipIf(process.platform === "win32")(
    "publishes through a dangling link with a symlinked parent",
    async () => {
      const { cwd, run } = fixture();
      const actual = path.join(cwd, "actual");
      fs.mkdirSync(path.join(actual, "child"), { recursive: true });
      fs.symlinkSync(path.join(actual, "child"), path.join(cwd, "through"), "dir");
      fs.symlinkSync("through/../result.skill", path.join(cwd, "my-skill.skill"));
      const unrelated = path.join(cwd, "result.skill");
      fs.writeFileSync(unrelated, "keep this file");
      const result = run("package");
      expect(result.status, result.stderr).toBe(0);
      expect(fs.readFileSync(unrelated, "utf8")).toBe("keep this file");
      const archive = fs.readFileSync(path.join(actual, "result.skill"));
      expect(fs.readFileSync(path.join(cwd, "my-skill.skill"))).toEqual(archive);
      expect(Object.keys((await JSZip.loadAsync(archive)).files)).toContain("my-skill/SKILL.md");
    },
  );

  it("cleans staging if a validated input handle cannot be read", () => {
    const { cwd, source, run } = fixture();
    const target = path.join(cwd, "my-skill.skill");
    expect(run("package").status).toBe(0);
    const previous = fs.readFileSync(target);
    fs.writeFileSync(path.join(source, "z-resource"), "resource");
    const preload = path.join(cwd, "write-only-handle.mjs");
    fs.writeFileSync(
      preload,
      [
        'import fs from "node:fs/promises";',
        'import { syncBuiltinESMExports } from "node:module";',
        "const open = fs.open;",
        'fs.open = (file, flags, ...args) => open(file, file.endsWith("z-resource") ? "a" : flags, ...args);',
        "syncBuiltinESMExports();",
      ].join("\n"),
    );
    const result = spawnSync(
      node,
      ["--import", preload, path.join(installed, "scripts/skill-creator.mjs"), "package", source],
      {
        cwd,
        encoding: "utf8",
        timeout: 30_000,
      },
    );
    expect(result.status, result.stderr).toBe(1);
    expect(result.stderr).toContain("EBADF");
    expect(fs.readFileSync(target)).toEqual(previous);
    expect(fs.readdirSync(cwd).filter((name) => name.startsWith(".skill-"))).toEqual([]);
  });

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "preserves an existing archive when a later file cannot be read",
    () => {
      const { cwd, source, run } = fixture();
      const target = path.join(cwd, "my-skill.skill");
      expect(run("package").status).toBe(0);
      const previous = fs.readFileSync(target);
      const unreadable = path.join(source, "z-resource");
      fs.writeFileSync(unreadable, "private", { mode: 0 });
      try {
        const result = run("package");
        expect(result.stdout).toContain("Added: my-skill/SKILL.md");
        expect(result.status).toBe(1);
        expect(fs.readFileSync(target)).toEqual(previous);
        expect(fs.readdirSync(cwd).filter((name) => name.startsWith(".skill-"))).toEqual([]);
      } finally {
        fs.chmodSync(unreadable, 0o600);
      }
    },
  );
});
