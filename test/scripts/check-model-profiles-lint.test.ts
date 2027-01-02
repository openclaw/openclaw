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
  const output = check(1);
  for (const [rule, fix] of [
    ["no-self-blob-url", "git log"],
    ["no-empty-profile-spec", "Bind models directly"],
    ["no-scalar-leaf-wrapper", "resolved runtime modelProfile"],
    ["no-sources-in-generated-runtime", "scripts/generate-model-profile-base.mjs"],
    ["profile-leaf-count-ratchet", "family -> gen/route"],
  ]) {
    expect(output).toContain(`[${rule}]`);
    expect(output).toContain(fix);
  }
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

it("distinguishes serialized citations from prompt text", () => {
  const { write, check } = repo();
  const file = "src/agents/model-profiles/prompt.generated.ts";
  write(
    file,
    `export const resource = JSON.parse('{"metadata":{"name":"demo"},"spec":{"instructions":"List sources:"}}');`,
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

it("admits a matching Astra private layer through its compiled-only public route", () => {
  const { write, check, commit, git } = repo();
  const openaiDir = "extensions/openai/model-profiles";
  const generated = "src/agents/model-profiles/plugin-bindings.generated.ts";
  const authored = "extensions/openai/model-route-contract.ts";
  const layerPath = openaiDir + "/astra-lint-layer.yml";
  const layer = {
    metadata: { namespace: "openclaw", name: "astra-lint-layer" },
    extends: "openclaw/openai",
    spec: { common: { behavior: { chat: { defaults: { generation: { verbosity: "medium" } } } } } },
  };
  const astra = {
    metadata: { namespace: "openclaw", name: "openai-gpt-6-astra" },
    extends: "openclaw/astra-lint-layer",
    appliesTo: { providers: ["openai"], classes: ["openclaw:openai-gpt-6-astra"], tasks: ["chat"] },
    spec: {},
  };
  const astraClass = "openclaw:openai-gpt-6-astra";
  const wireModelIds = ["gpt-6-astra", "gpt-6.2-astra", "gpt-6.3-astra"];
  function declareAstra(parentProfileId = astra.extends, wireSource?: string) {
    const fields = [
      "profileName: " + JSON.stringify(astra.metadata.name),
      "parentProfileId: " + JSON.stringify(parentProfileId),
      "classId: " + JSON.stringify(astraClass),
    ];
    if (wireSource) {
      fields.push("wireModelIds: " + wireSource);
    }
    write(
      authored,
      "export const OPENAI_GPT_6_ASTRA_MODEL_IDS = " +
        JSON.stringify(wireModelIds) +
        " as const;\n" +
        "export const OPENAI_GPT_6_ASTRA_PROFILE_ROUTE = { " +
        fields.join(", ") +
        " } as const;",
    );
  }
  function emit(classId: string, appliesTo: Record<string, unknown> = astra.appliesTo) {
    write(
      generated,
      `const ASTRA_LAYER_MODEL_PROFILE = JSON.parse('${JSON.stringify(layer)}') as AgentProfileV2Resource;
      const OPENAI_GPT6_ASTRA_MODEL_PROFILE = JSON.parse('${JSON.stringify({ ...astra, appliesTo })}') as AgentProfileV2Resource;
      export const PLUGIN_MODEL_PROFILE_ANCESTORS: readonly AgentProfileV2Resource[] = [ASTRA_LAYER_MODEL_PROFILE];
      export const PLUGIN_MODEL_PROFILE_BINDINGS = [[OPENAI_GPT6_ASTRA_MODEL_PROFILE, { classId: '${classId}' }]] as const;`,
    );
  }
  write(
    openaiDir + "/openai.yml",
    "metadata: { namespace: openclaw, name: openai }\n" + chat + behavior,
  );
  write(baseline, "profile-leaf-count-ratchet " + openaiDir + "\t1\n");
  commit();
  write(layerPath, JSON.stringify(layer));
  declareAstra();
  emit("openclaw:wrong-class");
  const rejected = check(1);
  expect(rejected).toContain("[profile-leaf-count-ratchet]");
  expect(rejected).toContain("[no-scalar-leaf-wrapper]");
  for (const invalid of [
    { ...astra.appliesTo, providers: ["clawrouter"] },
    { ...astra.appliesTo, classes: ["openclaw:openai"] },
    { ...astra.appliesTo, tasks: ["speech-synthesis"] },
    { providers: ["openai"], tasks: ["chat"] },
    { ...astra.appliesTo, runtimes: ["embedded"] },
    { ...astra.appliesTo, modelIds: [{ prefix: "gpt-6" }] },
  ]) {
    emit(astraClass, invalid);
    expect(check(1)).toContain("[profile-leaf-count-ratchet]");
  }
  emit(astraClass);
  check(0);
  emit(astraClass, {
    ...astra.appliesTo,
    modelIds: wireModelIds.map((exact) => ({ exact })),
  });
  declareAstra(astra.extends, JSON.stringify(wireModelIds));
  check(0);
  declareAstra(astra.extends, "OPENAI_GPT_6_ASTRA_MODEL_IDS");
  check(0);
  commit();
  declareAstra("openclaw/openai", "OPENAI_GPT_6_ASTRA_MODEL_IDS");
  expect(check(1)).toContain("[no-scalar-leaf-wrapper]");
  check(0, "--staged");
  git("add", authored);
  expect(check(1, "--staged")).toContain("[profile-leaf-count-ratchet]");
  git("checkout", "HEAD", "--", authored);
  write(layerPath, JSON.stringify(layer).replace('"medium"', '"high"'));
  expect(check(1)).toContain("[no-scalar-leaf-wrapper]");
  check(0, "--staged");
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
  const astraRouteOnly = detectChangedLanes(["extensions/openai/model-route-contract.ts"]);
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
  expect(lint(createChangedCheckPlan(astraRouteOnly, { staged: true }))).toEqual([
    [...guard, "--staged"],
  ]);
  expect(lint(createChangedCheckPlan(astraRouteOnly, hosted))).toEqual([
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
