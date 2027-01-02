import { execFileSync } from "node:child_process";
import fs from "node:fs";
import { afterEach, expect, it, vi } from "vitest";
import { detectChangedLanes } from "../../scripts/changed-lanes.mts";
import { createChangedCheckPlan } from "../../scripts/check-changed.mts";
import { main } from "../../scripts/check-model-profiles-lint.mts";
import { useAutoCleanupTempDirTracker } from "../helpers/temp-dir.js";
import { createNestedGitEnv } from "../helpers/temp-repo.js";
import { fixtureFiles } from "./script-fixture-files.test-support.js";

const dirs = useAutoCleanupTempDirTracker(afterEach);
const baseline = "config/model-profiles-lint-baseline.txt";
const family = "extensions/demo/model-profiles/family.yml";
const chat = "extends: openclaw/base\nappliesTo: { tasks: [chat] }\n";
const behavior =
  "spec: { common: { behavior: { chat: { defaults: { limit: 1024, cache: short } } } } }";
const url = "https://github.com/openclaw/openclaw/blob/main/defaults.ts";
afterEach(() => vi.restoreAllMocks());

function repo() {
  const root = dirs.make("openclaw-profile-lint-");
  const files = fixtureFiles(root);
  const git = (...args: string[]) =>
    execFileSync(
      "git",
      [
        "-c",
        "user.name=Test",
        "-c",
        "user.email=test@example.com",
        "-c",
        "commit.gpgsign=false",
        ...args,
      ],
      { cwd: root, env: createNestedGitEnv(), stdio: "ignore" },
    );
  const commit = () => {
    git("add", ".");
    git("commit", "-m", "profile fixture");
  };
  git("init");
  files.write(baseline, "");
  commit();
  const errors = vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "log").mockImplementation(() => {});
  function check(status: number, ...args: string[]) {
    errors.mockClear();
    const result = main(root, ["--base", "HEAD", ...args]);
    const output = errors.mock.calls.flat().join("\n");
    expect(result, output).toBe(status);
    return output;
  }
  return { ...files, check, git, commit };
}

it("reports actionable corrections for each new profile violation, including untracked files", () => {
  const { write, check } = repo();
  write(family, `${chat}metadata: { sources: [{uri: '${url}'}] }\nspec: {}`);
  write(
    "extensions/demo/model-profiles/leaf.yml",
    `${chat}spec: { common: { behavior: { chat: { defaults: { cache: { retention: short } } } } } }`,
  );
  write(
    "src/agents/model-profiles/base.generated.ts",
    `export const data = JSON.parse('{"metadata":{"sources":[]}}');`,
  );
  write(
    "test/scripts/demo-profile.test.ts",
    `const classes = ['openclaw:demo'];
    it('checks YAML', () => expect(parseYaml(input).spec).toEqual({}));
    it('checks class', () => expect(classes).toEqual(['openclaw:demo']));
    it('selects a route', () => expect(resolveModelProfileClasses(input)).toEqual(['caller', 'openclaw:demo']));
    it('selects into a local variable', () => { const classes = resolveModelProfileClasses(input); expect(classes).toEqual(['caller', 'openclaw:demo']); });
    it('checks actual request', () => { const p = parseYaml(input); expect(buildRequest(p).body).toEqual({}); });`,
  );
  const output = check(1);
  for (const [rule, fix] of [
    ["no-self-blob-url", "git log"],
    ["no-empty-profile-spec", "Bind models directly"],
    ["no-scalar-leaf-wrapper", "resolved runtime modelProfile"],
    ["no-sources-in-generated-runtime", "scripts/generate-model-profile-base.mjs"],
    ["no-tautological-profile-mirror-test", "observable runtime/wire behavior"],
    ["profile-leaf-count-ratchet", "family -> gen/route"],
  ]) {
    expect(output).toContain(`[${rule}]`);
    expect(output).toContain(fix);
  }
  expect(output).toContain("demo-profile.test.ts: 2 > 0");
  expect(output).toContain("extensions/demo/model-profiles: 2 > 0");
});

it("rejects commit revisions, inheritance-only specs, plugin constants and both generated source formats independently", () => {
  const { write, check } = repo();
  write(
    family,
    `metadata: {sources: [{revision: '${"a".repeat(40)}'}]}\nspec: { extends: openclaw/base }`,
  );
  write(
    "extensions/demo/model-profiles/plugin.yml",
    "pluginOnly: true\nspec: { defaultMaxOutputTokens: 2048 }",
  );
  write(
    "src/agents/model-profiles/base.generated.ts",
    `export const yaml = "metadata:\\n  name: base\\n  sources: []";`,
  );
  write("src/agents/model-profiles/other.generated.ts", `export const uri = "${url}";`);
  const output = check(1, "--prune");
  expect(output).toContain("[no-self-blob-url]");
  expect(output).toContain("[no-empty-profile-spec]");
  expect(output).toContain("plugin.yml: 1 > 0");
  expect(output).toContain("base.generated.ts: 1 > 0");
  expect(output).toContain("other.generated.ts: 1 > 0");
});

it("rejects structured self-commit citations without a revision, not external commits", () => {
  const { write, check } = repo();
  const cite = (uri: string) =>
    write(family, `metadata: { sources: [{ uri: '${uri}' }] }\n${behavior}`);
  const sha = "a".repeat(40);
  cite(`https://github.com/other/openclaw/commit/${sha}`);
  check(0);
  cite(`https://github.com/openclaw/openclaw/commit/${sha}#diff-file`);
  expect(check(1)).toContain("[no-self-blob-url]");
  cite("https://GitHub.com/OpenClaw/OpenClaw/commit/abcdef0?diff=split");
  expect(check(1)).toContain("[no-self-blob-url]");
});

it("ignores citation-shaped transcription prompt literals in generated defaults", () => {
  const { write, check } = repo();
  write(
    "extensions/demo/model-profiles/transcription.generated.ts",
    `export const DEFAULTS = { prompt: { text: "metadata:\\n  sources: [speaker]" }, example: '{"metadata":{"sources":["speaker"]}}' } as const;`,
  );
  check(0);
});

it("credits local selector results alongside parsed YAML", () => {
  const { write, check } = repo();
  const file = "test/scripts/selector-model-profile.test.ts";
  write(
    file,
    `import { prepareCandidateModelProfile } from './model-profile-selection.js';
    function select() {
      return resolveThinkingSelectionForModel({ preparedModelProfile: prepareCandidateModelProfile(route) });
    }
    it('selects the default', () => {
      const profile = parseYaml(input);
      expect(select().level).toBe(profile.spec.level);
    });`,
  );
  check(0);
});

it("checks both comparison operands across assertion imports without excusing literal mirrors", () => {
  const { write, check } = repo();
  const file = "test/scripts/comparison-model-profile.test.ts";
  const imports = `import assert from 'node:assert/strict';
    import { deepStrictEqual as compare } from 'node:assert';
    import { expect as verify } from 'vitest';
    import { select } from './model-profile-selection.js';`;
  write(
    file,
    `${imports}
    it('observes the selector', () => assert.equal(select().level, parseYaml(input).spec.level));
    it('reverses operands', () => compare(parseYaml(input).spec, select()));
    it('uses a matcher', () => verify(parseYaml(input).spec.level).toBe(select().level));
    it('checks a predicate', () => assert(select().level === parseYaml(input).spec.level));`,
  );
  check(0);
  write(
    file,
    `${imports}
    it('copies YAML', () => assert.equal(parseYaml(input).spec.level, 'high'));
    it('copies classes', () => compare(['openclaw:demo'], ['openclaw:demo']));
    it('copies literals', () => verify(['openclaw:demo']).toEqual(['openclaw:demo']));`,
  );
  expect(check(1)).toContain("comparison-model-profile.test.ts: 3 > 0");
});

it("traces both operands through chained matchers without losing static mirrors", () => {
  const { write, check } = repo();
  const file = "test/scripts/chained-model-profile.test.ts";
  write(
    file,
    `import { select } from './model-profile-selection.js';
    it('checks precedence', () => {
      const authored = parseYaml(input).spec.level;
      expect(authored).not.toBe(select({ override: 'low' }).level);
    });
    it('checks resolved output', async () => {
      const authored = parseYaml(input).spec.level;
      await expect(Promise.resolve(authored)).resolves.not.toEqual(select().level);
    });`,
  );
  check(0);
  write(
    file,
    `it('asserts a literal', () => expect(parseYaml(input).spec.level).not.toBe('low'));`,
  );
  expect(check(1)).toContain("chained-model-profile.test.ts: 1 > 0");
});

it("traces matcher inputs independently of how the assertion factory was reached", () => {
  const { write, check } = repo();
  const file = "test/scripts/factory-model-profile.test.ts";
  const imports = `import * as tests from 'vitest';
    import { expect as verify } from 'vitest';
    import { select } from './model-profile-selection.js';
    const configured = verify.configure({soft: true});`;
  const factories = [
    "expect.soft",
    "verify.soft",
    "tests.expect.soft",
    "configured",
    "expect['soft']",
  ];
  for (const factory of factories) {
    write(
      file,
      `${imports}
      it('observes an override', () => {
        const authored = parseYaml(input).spec.level;
        ${factory}(select({override:'low'}).level).not.toBe(authored);
      });`,
    );
    check(0);
    write(
      file,
      `${imports}
      it('repeats YAML', () => ${factory}(parseYaml(input).spec.level).toBe('high'));
      it('repeats classes', () => ${factory}(['openclaw:demo']).toEqual(['openclaw:demo']));`,
    );
    expect(check(1)).toContain("factory-model-profile.test.ts: 2 > 0");
  }
});

it("checks asserted production results irrespective of module names, not unused formatting", () => {
  const { write, check } = repo();
  const file = "test/scripts/observable-model-profile.test.ts";
  write(
    file,
    `import { resolveThinkingSelectionForModel } from './thinking.js';
    it('observes the override', () => {
      const authored = parseYaml(input).spec.level;
      expect(resolveThinkingSelectionForModel({...params, level:'low'}).level).not.toBe(authored);
    });`,
  );
  check(0);
  write(
    file,
    `import { select } from './model-profile.js';
    it('formats but never asserts the selector', () => {
      const authored = parseYaml(input).spec.level;
      String(select().level).trim();
      expect(authored).toBe('high');
    });`,
  );
  expect(check(1)).toContain("observable-model-profile.test.ts: 1 > 0");
});

it("distinguishes a YAML-fed selector with independent inputs from a fixture-only copy", () => {
  const { write, check } = repo();
  write("test/scripts/copy.ts", "export const copy = value => ({...value});");
  const file = "test/scripts/fallback-model-profile.test.ts";
  write(
    file,
    `import { resolveThinkingSelectionForModel } from './thinking.js';
    it('uses the supported fallback', () => {
      const authored = parseYaml(input).spec.level;
      const options = { ...params, level: authored };
      expect(resolveThinkingSelectionForModel(options).level).toBe('off');
    });`,
  );
  check(0);
  write(
    file,
    `import { copy } from './copy.js';
    it('wraps a literal', () => {
      const authored = parseYaml(input).spec.level;
      expect(copy({ level: authored }).level).toBe('high');
    });`,
  );
  expect(check(1)).toContain("fallback-model-profile.test.ts: 1 > 0");
});

it("distinguishes clamping from copying even when the only input is authored", async () => {
  const { resolveThinkingSelectionForModel } = await import("../../src/auto-reply/thinking.js");
  const { parse } = await import("yaml");
  const profile = "extensions/qwen/model-profiles/qwen-3-8-flash.yml";
  const yaml = fs.readFileSync(profile, "utf8");
  const level = parse(yaml).spec.common.behavior.chat.defaults.reasoning.level;
  expect(level).toBe("xhigh");
  expect(resolveThinkingSelectionForModel({ level })).toMatchObject({
    level: "high",
    supported: false,
  });
  const { write, check, git } = repo();
  const modulePath = "src/auto-reply/thinking.ts";
  write(modulePath, fs.readFileSync(modulePath, "utf8"));
  const file = "test/scripts/clamp-model-profile.test.ts";
  const fixture = `import { resolveThinkingSelectionForModel as apply } from '../../src/auto-reply/thinking.js';
    it('observes the policy', () => {
      const level = parseYaml(readFileSync('${profile}')).spec.common.behavior.chat.defaults.reasoning.level;
      const result = apply({level});`;
  write(file, `${fixture} expect(result).toMatchObject({level:'high', supported:false}); });`);
  check(0);
  write(file, `${fixture} expect(result.level).toBe('high'); });`);
  check(0);
  git("add", ".");
  write(modulePath, "export const resolveThinkingSelectionForModel = options => ({ ...options });");
  check(0, "--staged");
  expect(check(1)).toContain("clamp-model-profile.test.ts: 1 > 0");
});

it("rejects destructured copies even through aliases and nested bindings", () => {
  const { write, check } = repo();
  const file = "test/scripts/destructured-copy-model-profile.test.ts";
  write(
    file,
    `import { copy } from './helpers.js';
    it('repeats the requested value', () => {
      const level = parseYaml(input).spec.level;
      expect(copy({level}).level).toBe('xhigh');
    });`,
  );
  for (const fn of [
    "({level}) => ({level})",
    "({level: value}) => ({level:value})",
    "({...values}) => values",
  ]) {
    write("test/scripts/helpers.ts", `export const copy = ${fn};`);
    expect(check(1)).toContain("destructured-copy-model-profile.test.ts: 1 > 0");
  }
});

it.each([
  ["({level = 'high'}) => ({level})", 0],
  ["({level: selected = 'high'}) => ({level: selected})", 0],
  ["(options = {level: 'high'}) => options", 0],
  ["({level, unrelated = 'low'}) => ({level})", 1],
  ["options => Object.assign({}, options)", 1],
  ["options => { const selected = Object.assign({}, options); return selected; }", 1],
  ["options => Object.assign({}, options, {level: 'high'})", 0],
  ["options => Object.freeze({...options})", 1],
  ["options => { const Object = policy; return Object.assign({}, options); }", 0],
] as const)("tracks only unchanged helper results: %s", (fn, expected) => {
  const { write, check } = repo();
  write("test/scripts/helpers.ts", `export const apply = ${fn};`);
  write(
    "test/scripts/default-model-profile.test.ts",
    `import { apply } from './helpers.js';
    it('checks the selected level', () => {
      const level = parseYaml(input).spec.level;
      expect(apply({level}).level).toBe('high');
    });`,
  );
  check(expected);
});

it("distinguishes assertions about object state and parser rejection from value mirrors", () => {
  const { write, check } = repo();
  const file = "test/scripts/results-model-profile.test.ts";
  write(
    "test/scripts/helpers.ts",
    `export const protect = options => Object.freeze({...options});
    export const seal = options => Object.seal({...options});`,
  );
  const imports = `import { protect, seal } from './helpers.js'; import assert from 'node:assert/strict';`;
  write(
    file,
    `${imports}
    it('rejects invalid input', () => expect(() => parseAgentProfileV2Yaml(invalidYaml)).toThrow());
    it('rejects invalid input with assert', () => assert.throws(() => parseYaml(invalidYaml)));
    it('protects values', () => expect(Object.isFrozen(protect(parseYaml(input).spec))).toBe(true));
    it('seals values', () => { const value = seal(parseYaml(input).spec); assert(Object.isSealed(value)); });`,
  );
  check(0);
  write(
    file,
    `${imports}
    it('copies values', () => expect(protect(parseYaml(input).spec).level).toBe('high'));
    it('still copies values', () => expect(seal(parseYaml(input).spec).level).toBe('high'));`,
  );
  expect(check(1)).toContain("results-model-profile.test.ts: 2 > 0");
});

it("distinguishes reference identity and keyed selection from static copies", () => {
  const { write, check } = repo();
  const file = "test/scripts/keyed-model-profile.test.ts";
  write(
    "test/scripts/helpers.ts",
    `export const copy = spec => ({...spec});
    export const pick = (spec,key) => spec[key];
    export const fixed = (spec,unused) => spec['level'];`,
  );
  const imports = `import {copy,pick,fixed} from './helpers.js'; import assert from 'node:assert/strict';`;
  write(
    file,
    `${imports}
    it('isolates references', () => {const spec=parseYaml(input).spec; expect(copy(spec)).not.toBe(spec);});
    it('isolates node references', () => {const spec=parseYaml(input).spec; assert.notStrictEqual(copy(spec),spec);});
    it('selects by route', () => expect(pick(parseYaml(input).spec,route)).toBe('high'));`,
  );
  check(0);
  write(
    file,
    `${imports}
    it('repeats the copied field', () => expect(copy(parseYaml(input).spec).level).toBe('high'));
    it('compares values', () => {const spec=parseYaml(input).spec; expect(copy(spec)).toStrictEqual(spec);});
    it('ignores the route', () => expect(fixed(parseYaml(input).spec,route)).toBe('high'));`,
  );
  expect(check(1)).toContain("keyed-model-profile.test.ts: 3 > 0");
});

it("requires evidence of copying and credits runtime assertions alongside static classes", () => {
  const { write, check } = repo();
  write(
    "test/scripts/normalization-model-profile.test.ts",
    `import {normalizeLowercaseStringOrEmpty as normalize} from '@openclaw/normalization-core/string-coerce';
    it('normalizes the authored level', () => expect(normalize(parseYaml(input).spec.level)).toBe('high'));
    it('observes behavior alongside classes', () => {
      expect(['openclaw:demo']).toEqual(['openclaw:demo']);
      expect(normalize(userInput)).toBe('high');
    });`,
  );
  check(0);
});

it("tracks the argument that reaches the returned copy even with unused parameters", () => {
  const { write, check } = repo();
  const file = "test/scripts/arguments-model-profile.test.ts";
  write(
    "test/scripts/helpers.ts",
    `export const first = (value, ignored) => ({ ...value });
    export const last = (ignored, {level}) => { const selected = level; return {level:selected}; };`,
  );
  const imports = `import { first, last } from './helpers.js';`;
  write(
    file,
    `${imports}
    it('copies first', () => expect(first({level:parseYaml(input).spec.level}, 'qwen').level).toBe('xhigh'));
    it('copies last', () => expect(last('qwen', {level:parseYaml(input).spec.level}).level).toBe('xhigh'));`,
  );
  expect(check(1)).toContain("arguments-model-profile.test.ts: 2 > 0");
});

it("distinguishes composed selector inputs from copies of authored fields", () => {
  const { write, check } = repo();
  const file = "test/scripts/composed-model-profile.test.ts";
  function fixture(options: string) {
    write(
      file,
      `import { resolveThinkingSelectionForModel } from './thinking.js';
      it('checks the fallback', () => {
        const authored = parseYaml(input).spec.level;
        const options = ${options};
        expect(resolveThinkingSelectionForModel(options).level).toBe('off');
      });`,
    );
  }
  fixture("Object.assign({}, params, { level: authored })");
  check(0);
  fixture("Object.assign({}, { level: authored })");
  expect(check(1)).toContain("composed-model-profile.test.ts: 1 > 0");
});

it("allows selector choices unless every reachable input is a proven profile copy", () => {
  const { write, check } = repo();
  const file = "test/scripts/choice-model-profile.test.ts";
  for (const options of [
    "condition ? { ...params, level: authored } : { ...otherParams, level: authored }",
    "condition ? { level: authored } : params",
    "params ?? { level: authored }",
    "buildOptions(authored)",
    "Object.assign({ level: authored }, { level: 'low' })",
    "{ ...{ level: authored }, level: 'low' }",
  ]) {
    write(
      file,
      `import { select } from './thinking.js';
      it('checks a fallback', () => {
        const authored = parseYaml(input).spec.level;
        const options = ${options};
        expect(select(options).level).toBe('off');
      });`,
    );
    check(0);
  }
});

it("counts only the final field values when deciding whether options repeat YAML", () => {
  const { write, check } = repo();
  write("test/scripts/copy.ts", "export const copy = value => ({...value});");
  const file = "test/scripts/final-model-profile.test.ts";
  for (const options of [
    "Object.assign({ level: 'low' }, { level: authored })",
    "{ ...{ level: 'low' }, level: authored }",
    "{ level: 'low', ...{ level: authored } }",
    "condition ? { level: authored } : { level: authored }",
    "Object.assign({}, {level: 'low'}, { ['level']: authored })",
  ]) {
    write(
      file,
      `import { copy } from './copy.js';
      it('copies the level', () => {
        const authored = parseYaml(input).spec.level;
        const options = ${options};
        expect(copy(options).level).toBe('high');
      });`,
    );
    expect(check(1)).toContain("final-model-profile.test.ts: 1 > 0");
  }
});

it("follows namespace imports through a local profile selector", () => {
  const { write, check } = repo();
  write(
    "test/scripts/namespace-model-profile.test.ts",
    `import * as profileSelection from './model-profile-selection.js';
    const select = () => resolveThinkingSelectionForModel({
      preparedModelProfile: profileSelection.prepareCandidateModelProfile(route),
    });
    it('selects the default', () => {
      const profile = parseYaml(input);
      expect(select().level).toBe(profile.spec.level);
    });`,
  );
  check(0);
});

it("follows selector assignments in setup, but not siblings or teardown", () => {
  const { write, check } = repo();
  const file = "test/scripts/setup-model-profile.test.ts";
  const fixture = `import { select } from './model-profile-selection.js';
    let selection;
    it('checks the resolved default', () => {
      const profile = parseYaml(input);
      expect(selection.level).toBe(profile.spec.level);
    });`;
  write(file, `${fixture}\nbeforeEach(() => { selection = select(); });`);
  check(0);
  write(
    file,
    `${fixture}\nafterEach(() => { selection = select(); });
    it('selects separately', () => { selection = select(); });`,
  );
  expect(check(1)).toContain("setup-model-profile.test.ts: 1 > 0");
});

it("tracks the asserted fixture property rather than unrelated setup writes", () => {
  const { write, check } = repo();
  const file = "test/scripts/fixture-model-profile.test.ts";
  const fixture = `import { select } from './model-profile-selection.js';
    const fixture = { inner: {} };
    it('checks the assigned result', () => {
      const profile = parseYaml(input);
      expect(fixture.inner.selection.level).toBe(profile.spec.level);
    });`;
  write(file, `${fixture}\nbeforeEach(() => { fixture.inner['selection'] = select(); });`);
  check(0);
  write(file, `${fixture}\nbeforeEach(() => { fixture.other = select(); });`);
  expect(check(1)).toContain("fixture-model-profile.test.ts: 1 > 0");
});

it("follows nested destructuring and aliases to the exact assigned field", () => {
  const { write, check } = repo();
  const file = "test/scripts/destructured-model-profile.test.ts";
  const fixture = `import { select } from './model-profile-selection.js';
    const fixture = { inner: {} };
    beforeEach(() => { fixture.inner.selection = select(); });`;
  write(
    file,
    `${fixture}
    it('compares a destructured result', () => {
      const profile = parseYaml(input);
      const { selection } = fixture.inner;
      expect(selection.level).toBe(profile.spec.level);
    });
    it('compares an aliased result', () => {
      const profile = parseYaml(input);
      const { inner: { selection: picked } } = fixture;
      expect(picked.level).toBe(profile.spec.level);
    });`,
  );
  check(0);
  write(
    file,
    `${fixture}
    it('copies an unmodified field', () => {
      const profile = parseYaml(input);
      const { other: selected } = fixture.inner;
      expect(selected.level).toBe(profile.spec.level);
    });`,
  );
  expect(check(1)).toContain("destructured-model-profile.test.ts: 1 > 0");
});

it("does not credit a fixture passed through an imported copy helper", () => {
  const { write, check } = repo();
  write("test/scripts/copy.ts", "export const copy = value => ({...value});");
  write(
    "test/scripts/copied-model-profile.test.ts",
    `import { copy } from './copy.js';
    it('copies the authored default', () => {
      const profile = parseYaml(input);
      expect(copy(profile.spec)).toEqual({level:'high'});
    });`,
  );
  expect(check(1)).toContain("copied-model-profile.test.ts: 1 > 0");
});

it("rejects a cloned YAML spec as a behavioral observation", () => {
  const { write, check } = repo();
  const file = "test/scripts/copied-model-profile.test.ts";
  write(
    file,
    `it('only copies a spec', () => {
      const profile = parseYaml(input);
      expect(structuredClone(profile.spec)).toEqual({level:'high'});
    });`,
  );
  expect(check(1)).toContain("copied-model-profile.test.ts: 1 > 0");
});

it("rejects introspection that only repeats YAML keys", () => {
  const { write, check } = repo();
  const file = "test/scripts/selector-model-profile.test.ts";
  write(
    file,
    `it('copies spec keys', () => {
      const profile = parseYaml(input);
      expect(Object.keys(profile.spec)).toEqual(['level']);
    });`,
  );
  expect(check(1)).toContain("selector-model-profile.test.ts: 1 > 0");
});

it("distinguishes serialized citations from prompt text and catalog behavior from mirrors", () => {
  const { write, check } = repo();
  const file = "src/agents/model-profiles/prompt.generated.ts";
  write(
    file,
    `export const resource = JSON.parse('{"metadata":{"name":"demo"},"spec":{"instructions":"List sources:"}}');`,
  );
  write(
    "test/scripts/catalog-profile.test.ts",
    `it('publishes defaults', async () => {
    const yaml = parseYaml(input);
    expect(yaml.spec.level).toBe('high');
    const published = await assembleModelCatalogBundle(yaml);
    expect(published.rows).toEqual([{level:'high'}]);
  });`,
  );
  check(0);
  write(file, `export const profile = { metadata: { sources: [] } };`);
  expect(check(1)).toContain("prompt.generated.ts: 1 > 0");
  write(file, `export const profile = { metadata: { name: 'demo' } };`);
  write(
    family,
    `metadata: {sources: [{uri: 'https://example.org/model-card', revision: '${"1a".repeat(20)}'}]}\n${behavior}`,
  );
  expect(check(1)).toContain("40-hex revision");
  write(family, `# ${url}\n${behavior}`);
  expect(check(1)).toContain("including comments");
});

it("isolates staged sources and requires pruning without allowing a provider transfer or baseline expansion", () => {
  const { write, read, check, commit, git, file } = repo();
  const allowance = "profile-leaf-count-ratchet extensions/demo/model-profiles\t1\n";
  write(baseline, allowance);
  write(
    family,
    `${chat}metadata: {sources: [{uri: 'https://example.org/model-card'}]}\n${behavior}`,
  );
  expect(check(1)).toContain("Baseline may only shrink");
  commit();
  check(0);
  write(family, `${chat}spec: {}`);
  git("add", family);
  fs.rmSync(file(family));
  expect(check(1, "--staged")).toContain("[no-empty-profile-spec]");
  write("extensions/other/model-profiles/new.yml", chat + behavior);
  expect(check(1, "--prune")).toContain("extensions/other/model-profiles: 1 > 0");
  expect(read(baseline)).toBe(allowance);
  fs.rmSync(file("extensions/other/model-profiles/new.yml"));
  expect(check(1)).toContain("--prune");
  check(0, "--prune");
  check(0);
  write(family, chat + behavior);
  expect(check(1)).toContain("[profile-leaf-count-ratchet]");
});

it("transfers one exact local move before staging but never a copy or edited file", () => {
  const { write, read, check, commit, git, file } = repo();
  const after = "extensions/demo/model-profiles/renamed.yml";
  const text = "spec: {}\n";
  write(family, text);
  write(baseline, `no-empty-profile-spec ${family}\t1\n`);
  commit();
  write(after, text);
  expect(check(1, "--prune")).toContain(`${after}: 1 > 0`);
  fs.rmSync(file(family));
  write(after, text + "\n");
  expect(check(1, "--prune")).toContain(`${after}: 1 > 0`);
  write(after, text);
  check(0, "--prune");
  expect(read(baseline)).toContain(`${after}\t1`);
  check(0);
  git("add", ".");
  check(0, "--staged");
  commit();
  const final = "extensions/demo/model-profiles/final.yml";
  fs.renameSync(file(after), file(final));
  check(0, "--base", "HEAD~1", "--prune");
  expect(read(baseline)).toContain(`${final}\t1`);
  check(0, "--base", "HEAD~1");
});

it("excludes only matching compiler-private layers from chat budgets in the selected snapshot", () => {
  const { write, check, commit, git } = repo();
  const file = "extensions/demo/model-profiles/layer.yml";
  const generated = "src/agents/model-profiles/plugin-bindings.generated.ts";
  const layer = {
    metadata: { namespace: "demo", name: "layer" },
    extends: "demo/family",
    spec: { common: { behavior: { chat: { defaults: { generation: { verbosity: "medium" } } } } } },
  };
  const child = "extensions/demo/model-profiles/child.yml";
  const descendant = {
    metadata: { namespace: "demo", name: "child" },
    extends: "demo/layer",
    appliesTo: { tasks: ["chat"] },
    spec: { limit: 100, cache: "short" },
  };
  const direct = { ...descendant, extends: "demo/family" };
  write(child, JSON.stringify(direct));
  write(family, `metadata: {namespace: demo, name: family}\n${chat}${behavior}`);
  write(baseline, "profile-leaf-count-ratchet extensions/demo/model-profiles\t2\n");
  commit();
  write(file, JSON.stringify(layer));
  const output = check(1);
  expect(output).toContain("[profile-leaf-count-ratchet]");
  expect(output).toContain("[no-scalar-leaf-wrapper]");
  write(
    generated,
    `const LAYER_MODEL_PROFILE = JSON.parse('${JSON.stringify(layer)}') as AgentProfileV2Resource;
    const CHILD_MODEL_PROFILE = JSON.parse('${JSON.stringify(descendant)}') as AgentProfileV2Resource;
    export const PLUGIN_MODEL_PROFILE_ANCESTORS: readonly AgentProfileV2Resource[] = [LAYER_MODEL_PROFILE];
    export const PLUGIN_MODEL_PROFILE_BINDINGS = [[CHILD_MODEL_PROFILE, {classId: 'demo:child'}]] as const;`,
  );
  expect(check(1)).toContain("[no-scalar-leaf-wrapper]");
  write(child, JSON.stringify(descendant));
  check(0);
  git("add", ".");
  write(generated, "export const PLUGIN_MODEL_PROFILE_ANCESTORS = [];");
  expect(check(1)).toContain("[no-scalar-leaf-wrapper]");
  check(0, "--staged");
  git("checkout", "--", generated);
  write(child, JSON.stringify(direct));
  expect(check(1)).toContain("[profile-leaf-count-ratchet]");
  check(0, "--staged");
  git("checkout", "--", child);
  write(file, JSON.stringify({ ...layer, spec: { other: true } }));
  expect(check(1)).toContain("[no-scalar-leaf-wrapper]");
});

it("preserves sparse debt on prune but counts real working-tree deletions", () => {
  const { write, read, check, git, commit, file } = repo();
  const allowance = "profile-leaf-count-ratchet extensions/demo/model-profiles\t1\n";
  write(family, chat + behavior);
  write(baseline, allowance);
  commit();
  git("sparse-checkout", "set", "--cone", "config");
  expect(fs.existsSync(file(family))).toBe(false);
  check(0);
  check(0, "--prune");
  expect(read(baseline)).toContain(allowance);
  git("sparse-checkout", "disable");
  fs.rmSync(file(family));
  expect(check(1)).toContain("--prune");
  check(0, "--prune");
  expect(read(baseline)).not.toContain(allowance);
});

it("persists a moved sparse allowance but does not materialize an unchanged baseline", () => {
  const { write, read, check, git, commit, file } = repo();
  const after = "extensions/demo/model-profiles/renamed.yml";
  write(family, "spec: {}\n");
  write(baseline, `no-empty-profile-spec ${family}\t1\n`);
  commit();
  git("sparse-checkout", "set", "--cone", "extensions");
  check(0, "--prune");
  expect(fs.existsSync(file(baseline))).toBe(false);
  fs.renameSync(file(family), file(after));
  check(0, "--prune");
  expect(read(baseline)).toContain(`${after}\t1`);
  check(0);
});

it("reads a sparse baseline from the index but rejects a real baseline deletion", () => {
  const { write, check, git, commit, file } = repo();
  write(family, chat + behavior);
  write(baseline, "profile-leaf-count-ratchet extensions/demo/model-profiles\t1\n");
  commit();
  git("sparse-checkout", "set", "--cone", "extensions");
  expect(fs.existsSync(file(baseline))).toBe(false);
  check(0);
  check(0, "--staged");
  check(0, "--prune");
  expect(fs.existsSync(file(baseline))).toBe(false);
  write(family, chat + "spec: {}");
  expect(check(1)).toContain("[no-empty-profile-spec]");
  git("sparse-checkout", "disable");
  fs.rmSync(file(baseline));
  expect(check(1)).toContain(baseline);
});

it("counts inherited chat scope across the staged chain and respects narrower tasks", () => {
  const { write, git, check, commit } = repo();
  const dir = "extensions/demo/model-profiles";
  write(
    family,
    `metadata: { namespace: openclaw, name: demo }\nappliesTo: { tasks: [chat, realtime] }\n${behavior}`,
  );
  write(
    `${dir}/route.yml`,
    `metadata: { namespace: openclaw, name: route }\nextends: openclaw/demo\n${behavior}`,
  );
  write(baseline, `profile-leaf-count-ratchet ${dir}\t2\n`);
  commit();
  const child = `${dir}/child.yml`;
  const inherited = "extends: openclaw/route\nspec: { defaultMaxOutputTokens: 1024 }";
  write(child, inherited);
  git("add", child);
  write(child, `${inherited}\nappliesTo: { tasks: [realtime] }`);
  check(0);
  const output = check(1, "--staged");
  expect(output).toContain(`[profile-leaf-count-ratchet]`);
  expect(output).toContain(`${dir}: 3 > 2`);
  expect(output).toContain(`[no-scalar-leaf-wrapper]`);
  expect(output).toContain(`${child}: 1 > 0`);
});

it("counts a chat leaf only when every restricted ancestor admits chat", () => {
  const { write, check } = repo();
  const dir = "extensions/demo/model-profiles";
  const parent = `metadata: { namespace: openclaw, name: demo }\n${behavior}`;
  const child = `${dir}/child.yml`;
  write(family, parent);
  write(child, "extends: openclaw/demo\nspec: { defaultMaxOutputTokens: 1024 }");
  check(0);
  write(family, `${parent}\nappliesTo: { tasks: [realtime] }`);
  write(
    child,
    "extends: openclaw/demo\nappliesTo: { tasks: [chat] }\nspec: { defaultMaxOutputTokens: 1024 }",
  );
  check(0);
  write(family, `${parent}\nappliesTo: { tasks: [realtime, chat] }`);
  const output = check(1);
  expect(output).toContain(`${dir}: 2 > 0`);
  expect(output).toContain(`${child}: 1 > 0`);
});

it("accepts assertions that production code preserves its inputs", () => {
  const { write, check } = repo();
  write(
    "test/scripts/preservation-profile.test.ts",
    `it('preserves the caller list', () => {
      const classes = ['openclaw:gpt-5-prompt'];
      resolveModelProfileClasses('gpt-5.8-preview', classes);
      expect(classes).toEqual(['openclaw:gpt-5-prompt']);
    });`,
  );
  check(0);
});

it("requires a static origin and separates assertion bookkeeping from input preservation", () => {
  const { write, check } = repo();
  const file = "test/scripts/origin-profile.test.ts";
  write(
    file,
    `let classes = ['openclaw:demo'];
    beforeEach(() => { classes = resolveModelProfileClasses(input); });
    it('checks the hook result', () => expect(classes).toEqual(['openclaw:demo']));
    it('checks a caller value', () => expect(importedClasses).toEqual(['openclaw:demo']));`,
  );
  check(0);
  write(
    file,
    `const classes = ['openclaw:demo'];
    it('counts assertions', () => {
      expect.assertions(1);
      expect(classes).toEqual(['openclaw:demo']);
    });
    it('makes an unrelated call', () => {
      const list = ['openclaw:demo'];
      setupEnvironment();
      expect(list).toEqual(['openclaw:demo']);
    });
    it('reads a real profile', () => {
      expect.hasAssertions();
      const profile = parseAgentProfileV2Yaml(readFileSync('model-profiles/demo.yml', 'utf8'));
      expect(profile.metadata.name).toBe('demo');
    });`,
  );
  expect(check(1)).toContain("origin-profile.test.ts: 3 > 0");
});

it("distinguishes writes into a constant binding from logging and unrelated assertions", () => {
  const { write, check } = repo();
  const file = "test/scripts/writes-profile.test.ts";
  write(
    file,
    `it('appends classes', () => {
    const classes: string[] = [];
    classes.push(...(resolveModelProfileClasses(input) ?? []));
    expect(classes).toContain('openclaw:demo');
  });
  it('writes through an alias', () => {
    const classes: string[] = [];
    const alias = classes;
    alias[0] = resolveModelProfileClasses(input)[0];
    expect(classes).toEqual(['openclaw:demo']);
  });`,
  );
  check(0);
  write(
    file,
    `const classes = ['openclaw:demo'];
    it('logs a literal', () => {
      console.log(classes);
      expect(classes).toEqual(['openclaw:demo']);
    });
    it('adds unrelated assertions', () => {
      expect(true).toBe(true);
      expect(classes).toEqual(['openclaw:demo']);
    });`,
  );
  expect(check(1)).toContain("writes-profile.test.ts: 2 > 0");
});

it("tracks hook mutations across scopes without exempting unrelated reads", () => {
  const { write, check } = repo();
  const file = "test/scripts/setup-profile.test.ts";
  write(
    file,
    `const classes: string[] = [];
    beforeEach(() => classes.push(...(resolveModelProfileClasses(input) ?? [])));
    it('uses a setup result', () => expect(classes).toContain('openclaw:demo'));
    it('shadows the setup binding', () => {
      const classes = ['openclaw:demo'];
      classes.slice();
      expect(classes).toEqual(['openclaw:demo']);
    });
    it('has an unrelated computation', () => {
      const classes = ['openclaw:demo'];
      expect(String(1)).toBe('1');
      expect(classes).toEqual(['openclaw:demo']);
    });`,
  );
  expect(check(1)).toContain("setup-profile.test.ts: 2 > 0");
  write(
    file,
    `const classes = ['openclaw:demo'];
    beforeEach(() => { classes[0] = resolveModelProfileClasses(input)[0]; });
    it('checks the updated class', () => expect(classes[0]).toBe('openclaw:demo'));`,
  );
  check(0);
});

it("only credits data reaching the assertion before teardown", () => {
  const { write, check } = repo();
  const file = "test/scripts/lifecycle-model-profile.test.ts";
  write(
    file,
    `const classes = ["openclaw:demo"];
    afterEach(() => { classes.length = 0; });
    it("checks a constant", () => expect(classes).toEqual(["openclaw:demo"]));
    it("writes too late", () => {
      expect(classes).toEqual(["openclaw:demo"]);
      classes.push(...resolveModelProfileClasses(input));
    });
    it("checks an unrelated result", () => {
      expect(parseYaml(input).spec).toEqual({});
      expect(String(1)).toBe("1");
    });`,
  );
  expect(check(1)).toContain("lifecycle-model-profile.test.ts: 3 > 0");
  write(
    file,
    `import { publish } from "./model-catalog.js";
    it("asserts independently loaded catalog defaults", () => {
      expect(parseYaml(input).spec).toEqual({});
      const catalog = publish();
      for (const row of catalog.rows) {
        expect(row.defaults).toEqual({});
      }
    });`,
  );
  check(0);
});

it("distinguishes frozen class literals from resolver members and aliases", () => {
  const { write, check } = repo();
  const file = "test/scripts/selection-profile.test.ts";
  write(
    file,
    `it('uses a selected class', () => {
    const classes = resolveModelProfileClasses(input);
    const selected = classes?.[0];
    expect(classes?.[0]).toBe('openclaw:demo');
    expect(selected).toBe('openclaw:demo');
  });`,
  );
  check(0);
  write(
    file,
    `it('mirrors a frozen literal', () => {
    const classes = Object.freeze(['openclaw:demo']);
    expect(classes?.[0]).toBe('openclaw:demo');
  });`,
  );
  expect(check(1)).toContain("selection-profile.test.ts: 1 > 0");
});

it("checks the contents of containers rather than assuming they are static", () => {
  const { write, check } = repo();
  const file = "test/scripts/copied-profile.test.ts";
  write(
    file,
    `it('copies selected classes', () => {
      const classes = [...(resolveModelProfileClasses('gpt-5.8-preview', ['caller-class']) ?? [])];
      expect(classes).toContain('openclaw:gpt-5-prompt');
    });
    it('projects a runtime result', () => {
      const selected = resolveModelProfileClasses(input);
      expect({ nested: [selected?.[0]] }).toEqual({ nested: ['openclaw:demo'] });
    });
    it('freezes a runtime result', () => {
      expect(Object.freeze([resolveModelProfileClasses(input)])).toEqual([['openclaw:demo']]);
    });`,
  );
  check(0);
  write(
    file,
    `it('mirrors nested literals', () => {
      expect({ nested: ['openclaw:demo'] }).toEqual({ nested: ['openclaw:demo'] });
    });`,
  );
  expect(check(1)).toContain("copied-profile.test.ts: 1 > 0");
});

it("moves existing mirror debt only with a verified rename in the same directory", () => {
  const { write, check, read, commit, git } = repo();
  const before = "test/scripts/old-profile.test.ts";
  const after = "test/scripts/new-profile.test.ts";
  const mirror = `it('checks class', () => { const classes = ['openclaw:demo']; expect(classes).toEqual(['openclaw:demo']); });`;
  write(before, mirror);
  write(baseline, `no-tautological-profile-mirror-test ${before}\t1\n`);
  commit();
  git("mv", before, after);
  write(after, mirror + "\n");
  expect(check(1, "--prune")).toContain(`${after}: 1 > 0`);
  write(after, mirror);
  check(0, "--prune");
  expect(read(baseline)).toContain(`${after}\t1`);
  git("add", baseline);
  check(0, "--staged");
  write(after, mirror + mirror);
  expect(check(1)).toContain(`${after}: 2 > 1`);
});

it("checks staged edits to modules used by profile tests", () => {
  for (const modulePath of ["src/auto-reply/thinking.ts", "extensions/demo/helpers.mjs"]) {
    const plan = createChangedCheckPlan(detectChangedLanes([modulePath]), {
      staged: true,
      env: {},
    });
    expect(
      plan.commands
        .filter(({ args }) => args.includes("scripts/check-model-profiles-lint.mts"))
        .map(({ args }) => args),
    ).toEqual([["exec", "node", "scripts/check-model-profiles-lint.mts", "--staged"]]);
  }
});

it("prefers an explicit profile comparison base over a different CI checkout base", () => {
  const plan = createChangedCheckPlan(detectChangedLanes([family]), {
    base: "requested",
    env: { CHECKOUT_BASE_SHA: "other" },
  });
  expect(
    plan.commands.find(({ args }) => args.includes("scripts/check-model-profiles-lint.mts"))?.args,
  ).toEqual(["exec", "node", "scripts/check-model-profiles-lint.mts", "--base", "requested"]);
});

it("preserves merge-base ancestry even when an explicit ref matches the checkout ref", () => {
  const base = "origin/main";
  const plan = createChangedCheckPlan(detectChangedLanes([family]), {
    base,
    env: { CHECKOUT_BASE_SHA: base },
  });
  expect(plan.commands.find(({ name }) => name === "model profile lint")?.args).toEqual([
    "exec",
    "node",
    "scripts/check-model-profiles-lint.mts",
    "--base",
    base,
  ]);
});

it("runs the profile guard once in changed, hosted central and full lint plans", () => {
  const changed = detectChangedLanes([family]);
  const scopeOnly = detectChangedLanes(["scripts/lib/model-profile-scope.mjs"]);
  const full = detectChangedLanes([family, "package.json"]);
  const hosted = {
    lintOnly: true,
    env: { CHECKOUT_BASE_SHA: "prepared" },
    lintSelection: {
      central: true,
      files: [],
      coreStripes: [],
      extensionStripes: [],
      groups: [],
      fullGroups: [],
    },
  };
  const guard = ["exec", "node", "scripts/check-model-profiles-lint.mts"];
  const lint = (plan: ReturnType<typeof createChangedCheckPlan>) =>
    plan.commands
      .filter(
        ({ args }) => args.includes("scripts/check-model-profiles-lint.mts") || args[0] === "lint",
      )
      .map(({ args }) => args);
  expect(lint(createChangedCheckPlan(changed, { staged: true }))).toEqual([[...guard, "--staged"]]);
  expect(lint(createChangedCheckPlan(changed, hosted))).toEqual([
    [...guard, "--base", "prepared", "--no-merge-base"],
  ]);
  expect(lint(createChangedCheckPlan(scopeOnly, { staged: true }))).toEqual([
    [...guard, "--staged"],
  ]);
  expect(lint(createChangedCheckPlan(scopeOnly, hosted))).toEqual([
    [...guard, "--base", "prepared", "--no-merge-base"],
  ]);
  expect(lint(createChangedCheckPlan(full, hosted))).toEqual([
    [...guard, "--base", "prepared", "--no-merge-base"],
  ]);
  const delegated = {
    ...hosted,
    env: { ...hosted.env, GITHUB_ACTIONS: "true", PROFILE_RATCHET_JOB: "true" },
  };
  for (const lanes of [changed, scopeOnly, full]) {
    expect(lint(createChangedCheckPlan(lanes, delegated))).toEqual([]);
  }
  expect(lint(createChangedCheckPlan(changed, { ...delegated, staged: true }))).toEqual([
    [...guard, "--staged"],
  ]);
  expect(lint(createChangedCheckPlan(changed, { ...delegated, base: "prepared" }))).toEqual([
    [...guard, "--base", "prepared"],
  ]);
  expect(lint(createChangedCheckPlan(full, { env: {} }))).toEqual([["lint"]]);
});
