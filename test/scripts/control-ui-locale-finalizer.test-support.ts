import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { expect } from "vitest";
import { packControlUiLocaleArtifact } from "../../scripts/control-ui-locale-artifacts.ts";
import { CONTROL_UI_LOCALE_ENTRIES } from "../../scripts/lib/control-ui-i18n-config.ts";
import { collectRuntimeImportClosure } from "../../scripts/lib/runtime-import-closure.mts";
import { createTempDirTracker } from "../helpers/temp-dir.js";
import {
  evaluateWorkflowExpression,
  readWorkflow,
  readWorkflowOutputs,
  runGit,
  runWorkflowShellScript,
  testNodeExecPath,
  writeExecutable,
  type WorkflowStep,
} from "./ci-workflow.test-support.js";
import { prepareGeneratedPublisherFixture } from "./generated-publisher.test-support.js";

const workflow = readWorkflow(".github/workflows/control-ui-locale-refresh.yml");
const sourceFile = "ui/src/i18n/locales/en.ts";
const assets = "ui/src/i18n/.i18n";
const before =
  '\nObject.assign(en, { localeWorkflowProof: { keep: "Keep locale proof", edit: "Old locale proof {count}", remove: "Remove locale proof" } });\n';
const after =
  '\nObject.assign(en, { localeWorkflowProof: { keep: "Keep locale proof", edit: "New locale proof {name}", add: "Added locale proof" } });\n';
const provider = path.resolve("test/scripts/control-ui-locale-provider.fixture.mjs");
type Context = Parameters<typeof evaluateWorkflowExpression>[1];
type JobResult = { result: "success" | "failure" | "skipped"; outputs: Record<string, string> };
export type ProviderRequest = { ids: string[]; proof: Record<string, string> };
export type FinalizerScenario = {
  repository?: string;
  ref?: string;
  fullRefresh?: boolean;
  preflightAllowed?: boolean;
  change?: "metadata" | "canonical";
  artifactFault?: "foreign-run" | "path" | "fallback";
  publish?: boolean;
  advanceDuringCheckout?: boolean;
  advanceAfterCatchup?: boolean;
  advanceEveryPublish?: boolean;
  advanceExtension?: boolean;
  advancePolicy?: boolean;
  advanceDependency?: boolean;
  unsetRunnerTemp?: boolean;
};

function put(root: string, file: string, text: string) {
  fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
  fs.writeFileSync(path.join(root, file), text);
}
const read = (file: string) => fs.readFileSync(file, "utf8");
function walkGeneratedCatchup(root: string): string[] {
  const directory = path.join(root, "locale-catchup");
  if (!fs.existsSync(directory)) {
    return [];
  }
  const found: string[] = [];
  const visit = (current: string) => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) {
        visit(full);
      } else if (entry.isFile()) {
        found.push(path.relative(directory, full).replaceAll("\\", "/"));
      }
    }
  };
  visit(directory);
  return found;
}
const lines = (text: string) => text.trim().split("\n");
const memoryPath = (locale: string) => path.join(assets, locale + ".tm.jsonl");
type Memory = { segment_id: string; translated: string; text: string };
const parseMemory = (text: string): Memory[] => lines(text).map((line) => JSON.parse(line));
function mapValues<T, V>(values: Record<string, T>, map: (value: T) => V) {
  return Object.fromEntries(Object.entries(values).map(([key, value]) => [key, map(value)]));
}
const tokenStep = (outputs: Record<string, string>) => ({ tokens: { outputs } });
const jobResult = (ok: boolean, outputs: Record<string, string> = {}): JobResult => ({
  result: ok ? "success" : "failure",
  outputs,
});
function providerEnv(root: string, log: string, phase: string): NodeJS.ProcessEnv {
  return {
    ...process.env,
    NODE_OPTIONS: "--import=" + pathToFileURL(provider).href,
    TSX_DISABLE_CACHE: "1",
    OPENCLAW_STATE_DIR: path.join(root, ".isolated-state"),
    OPENAI_API_KEY: "fixture-key",
    ANTHROPIC_API_KEY: "",
    OPENCLAW_CONTROL_UI_I18N_PROVIDER: "openai",
    OPENCLAW_CONTROL_UI_I18N_MODEL: "fixture-primary",
    OPENCLAW_I18N_FALLBACK_MODEL: "fixture-fallback",
    LOCALE_PROOF_REQUESTS: log,
    LOCALE_PROOF_PHASE: phase,
  };
}
function requests(file: string): ProviderRequest[] {
  return fs.existsSync(file)
    ? lines(read(file))
        .filter(Boolean)
        .map((line) => JSON.parse(line))
    : [];
}
function commit(root: string, message: string) {
  runGit(root, ["add", "."]);
  runGit(root, ["-c", "commit.gpgsign=false", "commit", "--quiet", "-m", message]);
  return runGit(root, ["rev-parse", "HEAD"]);
}

/** Real workflow scripts with bounded catalog data and synthetic external services. */
export function createLocaleFinalizerHarness() {
  const temporary = createTempDirTracker();
  let template: string;
  return {
    cleanup: temporary.cleanup,
    async prepare() {
      template = temporary.make("locale-finalizer-source-");
      const target = (file: string) => path.join(template, file);
      const repo = process.cwd();
      const sources = new Set([
        ...collectRuntimeImportClosure(
          repo,
          [
            "scripts/control-ui-i18n.ts",
            "scripts/control-ui-locale-artifacts.ts",
            "scripts/tsx.mjs",
            "ui/src/i18n/lib/registry.ts",
          ],
          { includeDynamicImports: true },
        ),
        "package.json",
        "pnpm-workspace.yaml",
        "tsconfig.json",
        "extensions/active-memory/control-ui.presentation.json",
        "extensions/memory-wiki/control-ui.presentation.json",
        ".github/workflows/control-ui-locale-refresh.yml",
        ".github/actions/publish-generated-pr/action.yml",
        ".github/actions/publish-generated-pr/policy.py",
        ".github/actions/git-owner/owner.py",
      ]);
      for (const file of sources) {
        if (file.startsWith("../") || path.isAbsolute(file)) {
          throw new Error("Source capsule escaped repository");
        }
        fs.mkdirSync(path.dirname(target(file)), { recursive: true });
        fs.copyFileSync(path.join(repo, file), target(file));
      }
      for (const directory of [
        assets,
        "ui/src/app",
        "ui/src/components",
        "ui/src/lib",
        "ui/src/pages",
      ]) {
        fs.mkdirSync(target(directory), { recursive: true });
      }
      // Workflow compatibility needs complete fixture data, not the production catalog.
      // Catalog composition has separate coverage; source hashing stays real here.
      const languages = {
        en: "English",
        ...Object.fromEntries(
          CONTROL_UI_LOCALE_ENTRIES.map(({ languageKey, locale }) => [languageKey, locale]),
        ),
      };
      put(template, sourceFile, `export const en = ${JSON.stringify({ languages })};\n${before}`);
      put(
        template,
        "scripts/lib/control-ui-i18n-catalog.ts",
        `import { readFile } from "node:fs/promises";
import { en } from "../../ui/src/i18n/locales/en.ts";
export const loadControlUiStartupCatalog = () => en;
export const loadControlUiSourceCatalog = () => en;
export const readControlUiSourceCatalog = () =>
  readFile(new URL("../../ui/src/i18n/locales/en.ts", import.meta.url), "utf8");
`,
      );
      fs.symlinkSync(path.join(repo, "node_modules"), target("node_modules"), "junction");
      // Keep each publisher pathspec populated in this sparse checkout. This
      // non-UI plugin is not a generation input; plugin generation has its own proof.
      put(template, "extensions/fixture/openclaw.plugin.json", '{"id":"fixture"}\n');
      put(template, "extensions/fixture/i18n/.i18n/fixture.json", "{}\n");
      put(template, "extensions/fixture/i18n/locales/translated.json", "{}\n");
      put(template, ".gitignore", "node_modules/\n.artifacts/\n.isolated-state/\n");
      execFileSync(
        testNodeExecPath,
        ["--import", "./scripts/tsx.mjs", "scripts/control-ui-i18n.ts", "sync", "--write"],
        {
          cwd: template,
          encoding: "utf8",
          maxBuffer: 8 * 1024 * 1024,
          env: providerEnv(
            template,
            path.join(temporary.make("locale-seed-io-"), "requests"),
            "canonical",
          ),
        },
      );
    },
    async run(scenario: FinalizerScenario = {}) {
      const directory = temporary.make("locale-finalizer-flow-");
      const publisherStep: WorkflowStep | undefined = (
        workflow.jobs.finalize.steps as WorkflowStep[]
      ).find(
        (step) =>
          step.uses === "./.github/actions/publish-generated-pr" &&
          (step.with?.mode === "publish" || step.with?.mode === undefined),
      );
      const headBranch = publisherStep?.with?.["head-branch"];
      if (typeof headBranch !== "string") {
        throw new Error("missing control ui locale publisher");
      }
      const fixture = prepareGeneratedPublisherFixture(directory, null, {
        noGeneratedChange: true,
        autoMerge: false,
        headBranch,
      });
      const root = fixture.worktree;
      const at = (...parts: string[]) => path.join(root, ...parts);
      const bin = (name: string) => path.join(fixture.fakeBin, name);
      const shell = (script: string, env: NodeJS.ProcessEnv) =>
        runWorkflowShellScript(script, { cwd: root, env, linuxWorkflow: true });
      // actions/checkout disables GC; detached maintenance would race the Git owner's lock scan.
      runGit(root, ["config", "gc.auto", "0"]);
      runGit(root, ["config", "maintenance.auto", "false"]);
      const providerLog = path.join(directory, "finalizer-provider-requests");
      const workerLog = path.join(directory, "worker-provider-requests");
      const states: Record<string, JobResult> = {};
      const trace: Array<{ step: string; status: number | "skipped" }> = [];
      let failure = "";
      let fresh = "";
      let later = "";
      let sourceAtSetup = "";
      let checkouts = 0;
      let updater: string | undefined;
      let replacedCandidate = "";
      let advancedAfterCatchup = false;
      let advancedExtension = false;
      let advancedPolicy = false;
      let advancedDependency = false;
      let englishMarker = "Latest locale proof";
      let publishAdvances = 0;
      const laterMarkers = [
        "Later locale proof",
        "Second locale proof",
        "Third locale proof",
        "Fourth locale proof",
      ];
      const ensureUpdater = () => {
        if (updater) {
          return updater;
        }
        updater = path.join(directory, "main-updater");
        runGit(directory, ["clone", "--quiet", fixture.env.FAKE_ORIGIN, updater]);
        runGit(updater, ["config", "user.name", "Canonical Main Fixture"]);
        runGit(updater, ["config", "user.email", "main@example.invalid"]);
        return updater;
      };
      const advanceMain = (previous: string, next: string) => {
        const checkout = ensureUpdater();
        const file = path.join(checkout, sourceFile);
        const source = read(file);
        expect(source).toContain(previous);
        fs.writeFileSync(file, source.replace(previous, next));
        const revision = commit(checkout, "canonical source advances");
        runGit(checkout, ["push", "--quiet", "origin", "main"]);
        return revision;
      };
      const advanceExtension = () => {
        const checkout = ensureUpdater();
        const relative = "extensions/fixture/src/panel.ts";
        const file = path.join(checkout, relative);
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, 'export const panel = "moved";\n');
        const revision = commit(checkout, "extension source advances");
        runGit(checkout, ["push", "--quiet", "origin", "main"]);
        return revision;
      };
      const advanceTrackedFile = (
        relative: string,
        next: (text: string) => string,
        message: string,
      ) => {
        const checkout = ensureUpdater();
        const file = path.join(checkout, relative);
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, next(fs.existsSync(file) ? read(file) : ""));
        const revision = commit(checkout, message);
        runGit(checkout, ["push", "--quiet", "origin", "main"]);
        return revision;
      };
      const context: Context = {
        eventName: "workflow_dispatch",
        repository: scenario.repository ?? "openclaw/openclaw",
        ref: scenario.ref ?? "refs/heads/main",
        runAttempt: 1,
        runId: 123,
        runnerTemp: fixture.env.RUNNER_TEMP,
        workflowToken: "fixture-runtime-token",
        githubEvent: { repository: { default_branch: "main", name: "openclaw" } },
        inputs: { full_refresh: scenario.fullRefresh ?? false, token_preflight_only: false },
        additionalNeeds: states,
        steps: {},
        secrets: {
          OPENCLAW_DOCS_I18N_OPENAI_API_KEY: "fixture-key",
          OPENCLAW_I18N_MODEL: "fixture-primary",
          OPENCLAW_I18N_FALLBACK_MODEL: "fixture-fallback",
        },
      };
      const expression = (source: string) =>
        evaluateWorkflowExpression("${{ " + source + " }}", context);
      const interpolate = (value: unknown) =>
        String(value).replace(/\$\{\{([\s\S]*?)\}\}/gu, (_match, source: string) =>
          String(expression(source)),
        );
      const baseEnv: NodeJS.ProcessEnv = {
        ...providerEnv(root, providerLog, "finalizer"),
        ...fixture.env,
      };
      // Credentials are projected only by the workflow step that declares them.
      delete baseEnv.OPENAI_API_KEY;
      delete baseEnv.ANTHROPIC_API_KEY;
      delete baseEnv.OPENCLAW_CONTROL_UI_I18N_MODEL;
      delete baseEnv.OPENCLAW_I18N_FALLBACK_MODEL;
      Object.assign(baseEnv, {
        GITHUB_RUN_ID: "123",
        GITHUB_RUN_ATTEMPT: "1",
        PROOF_AUTOMERGE_ALLOWED: String(scenario.preflightAllowed ?? true),
      });
      fs.symlinkSync(testNodeExecPath, bin("node"));
      fs.renameSync(bin("gh"), bin("publisher-gh"));
      baseEnv.PROOF_PUBLISHER_GH = bin("publisher-gh");
      writeExecutable(bin("gh"), [
        "#!/bin/bash",
        "set -euo pipefail",
        'if [[ "$1:$2" == "api:graphql" ]]; then',
        '  if [[ "$*" == *autoMergeAllowed* ]]; then printf "%s\\n" "$PROOF_AUTOMERGE_ALLOWED"; exit 0; fi',
        '  sha="$(git rev-parse HEAD)"',
        '  config="$(git show HEAD:scripts/lib/control-ui-i18n-config.json)"',
        '  jq -n --arg sha "$sha" --arg config "$config" \'{data:{repository:{revision:{oid:$sha},config:{text:$config}}}}\'',
        "  exit 0",
        "fi",
        'exec "$PROOF_PUBLISHER_GH" "$@"',
      ]);
      writeExecutable(bin("timeout"), [
        "#!/bin/bash",
        'while [[ "$#" -gt 0 ]]; do case "$1" in --signal=*|--kill-after=*) shift ;; [0-9]*s) shift; break ;; *) break ;; esac; done',
        'exec "$@"',
      ]);
      const gate = (job: string) => {
        context.failed = false;
        const allowed = Boolean(expression(workflow.jobs[job].if));
        if (!allowed) {
          states[job] = { result: "skipped", outputs: {} };
        }
        return allowed;
      };
      const skipStep = (step: WorkflowStep) => {
        trace.push({ step: step.name ?? "unnamed", status: "skipped" });
        if (step.id) {
          context.steps![step.id] = { outputs: {}, outcome: "skipped" };
        }
      };
      const execute = (step: WorkflowStep, extra: NodeJS.ProcessEnv = {}) => {
        if (!expression(step.if ?? "success()")) {
          skipStep(step);
          return false;
        }
        if (!step.run) {
          throw new Error("Expected executable workflow step: " + step.name);
        }
        const output = path.join(directory, "output-" + trace.length);
        const envFile = path.join(directory, "env-" + trace.length);
        const env = {
          ...baseEnv,
          ...extra,
          ...mapValues(step.env ?? {}, interpolate),
          GITHUB_ENV: envFile,
          GITHUB_OUTPUT: output,
        };
        const result = shell(step.run, env);
        trace.push({ step: step.name ?? "unnamed", status: result.status ?? 1 });
        if (result.status !== 0) {
          context.failed = true;
          failure = result.stdout + result.stderr;
          return false;
        }
        if (fs.existsSync(envFile)) {
          for (const line of read(envFile).split("\n")) {
            const eq = line.indexOf("=");
            if (eq > 0) {
              baseEnv[line.slice(0, eq)] = line.slice(eq + 1);
            }
          }
        }
        if (step.id) {
          context.steps![step.id] = { outputs: readWorkflowOutputs(output), outcome: "success" };
        }
        return true;
      };
      const runPublisher = (step: WorkflowStep) => {
        const inputs = mapValues(step.with ?? {}, interpolate);
        const action = readWorkflow(".github/actions/publish-generated-pr/action.yml");
        const publication: WorkflowStep = action.runs.steps.find(
          (candidate: WorkflowStep) => candidate.name === "Publish generated pull request",
        );
        const publicationContext: Context = {
          ...context,
          inputs: {
            ...mapValues<{ default?: unknown }, unknown>(action.inputs, (input) => input.default),
            ...inputs,
          },
          steps: tokenStep({
            "contents-token": "contents-token",
            "pull-request-token": "test-token",
          }),
        };
        const publicationEnv = Object.fromEntries(
          Object.entries(publication.env ?? {}).filter(([key]) => key !== "PUBLISH_ACTION_PATH"),
        );
        const run = shell(publication.run!, {
          ...baseEnv,
          ...mapValues(publicationEnv, (value) =>
            String(evaluateWorkflowExpression(value, publicationContext)),
          ),
          CI_GIT_OWNER: at(".github/actions/git-owner/owner.py"),
          PUBLISH_ACTION_PATH: at(".github/actions/publish-generated-pr"),
        });
        trace.push({ step: step.name!, status: run.status ?? 1 });
        const outputs = readWorkflowOutputs(baseEnv.GITHUB_OUTPUT ?? "");
        if (step.id) {
          context.steps![step.id] = {
            outputs: { ...outputs },
            outcome: run.status === 0 ? "success" : "failure",
          };
        }
        return { ...run, outputs };
      };
      const result = () => ({
        fresh,
        later,
        sourceAtSetup,
        admittedSource: context.steps?.locale_memory?.outputs.sha,
        states,
        trace,
        failure,
        providerRequests: requests(providerLog),
        workerRequests: requests(workerLog),
        publicationCalls: fs.existsSync(fixture.env.FAKE_GH_CALLS)
          ? lines(read(fixture.env.FAKE_GH_CALLS))
          : [],
        publication: fixture.inspect(""),
        steps: context.steps ?? {},
        previousCandidate: replacedCandidate,
        tipParents: fixture.inspect("").branchExists
          ? runGit(root, [
              "rev-list",
              "--parents",
              "-n",
              "1",
              fixture.inspect("").branchHead,
            ]).split(/\s+/u)
          : [],
        previousCandidateIsAncestor:
          replacedCandidate.length > 0 &&
          fixture.inspect("").branchExists &&
          spawnSync(
            "git",
            [
              "-C",
              root,
              "merge-base",
              "--is-ancestor",
              replacedCandidate,
              fixture.inspect("").branchHead,
            ],
            { encoding: "utf8" },
          ).status === 0,
        catchupFiles: walkGeneratedCatchup(fixture.env.RUNNER_TEMP),
        publishedMemory(locale: string) {
          const ref = `refs/heads/${fixture.env.HEAD_BRANCH}:${memoryPath(locale)}`;
          return parseMemory(
            execFileSync("git", ["--git-dir", fixture.env.FAKE_ORIGIN, "show", ref], {
              cwd: root,
              encoding: "utf8",
              maxBuffer: 16 * 1024 * 1024,
            }),
          );
        },
        memory(locale: string) {
          return parseMemory(read(at(memoryPath(locale))));
        },
      });
      if (!gate("resolve-base")) {
        return result();
      }
      fs.cpSync(template, root, {
        recursive: true,
        mode: fs.constants.COPYFILE_FICLONE,
        verbatimSymlinks: true,
      });
      const svFile = at(memoryPath("sv"));
      const canonicalSv = lines(read(svFile)).filter(
        (line) =>
          scenario.fullRefresh || !JSON.parse(line).segment_id.startsWith("localeWorkflowProof."),
      );
      fs.writeFileSync(svFile, canonicalSv.join("\n") + "\n");
      commit(root, "canonical source before workers");
      runGit(root, ["push", "--quiet", "origin", "main"]);
      const resolved = execute(workflow.jobs["resolve-base"].steps[0]);
      states["resolve-base"] = jobResult(resolved, context.steps!.base?.outputs);
      if (!resolved || !gate("publisher-preflight")) {
        return result();
      }
      const preflight: WorkflowStep = workflow.jobs["publisher-preflight"].steps.find(
        (step: WorkflowStep) => step.uses === "./.github/actions/publish-generated-pr",
      );
      const admission = runPublisher(preflight);
      const ready = admission.status === 0;
      if (!ready) {
        failure = admission.stdout + admission.stderr;
      }
      states["publisher-preflight"] = jobResult(ready);
      if (!gate("refresh")) {
        gate("finalize");
        return result();
      }
      const sourceCommit = states["resolve-base"].outputs.sha!;
      const locales: string[] = JSON.parse(states["resolve-base"].outputs.locales!);
      context.matrix = { locale: "sv" };
      const worker: WorkflowStep = workflow.jobs.refresh.steps.find(
        (step: WorkflowStep) => step.name === "Refresh locale translations",
      );
      expect(
        execute(worker, { LOCALE_PROOF_REQUESTS: workerLog, LOCALE_PROOF_PHASE: "worker" }),
        failure,
      ).toBe(true);
      const artifacts = path.join(directory, "worker-artifacts");
      // Warm siblings were generated by the real aggregate CLI in prepare().
      // Pack every locale through the maintained producer, not fabricated JSON.
      for (const locale of locales) {
        await packControlUiLocaleArtifact({
          root,
          directory: artifacts,
          locale,
          identity: { sourceCommit, runId: "123", runAttempt: "1" },
        });
      }
      states.refresh = jobResult(true);
      runGit(root, ["restore", "--worktree", "--", assets]);
      const english = read(at(sourceFile));
      expect(english).toContain(before);
      fs.writeFileSync(at(sourceFile), english.replace(before, after));
      if (scenario.change === "metadata") {
        const file = at(assets, "sv.meta.json");
        const metadata = JSON.parse(read(file));
        metadata.fallbackKeys.push("localeWorkflowProof.keep");
        metadata.translatedKeys -= 1;
        fs.writeFileSync(file, JSON.stringify(metadata) + "\n");
      }
      if (scenario.change === "canonical") {
        const packed = JSON.parse(read(path.join(artifacts, "sv.json")));
        const kept = parseMemory(packed.memories[0].content).find(
          (entry) => entry.segment_id === "localeWorkflowProof.keep",
        );
        fs.appendFileSync(
          svFile,
          JSON.stringify({ ...kept, translated: "Canonical correction" }) + "\n",
        );
      }
      fresh = commit(root, "main advances while workers finish");
      runGit(root, ["push", "--quiet", "origin", "main"]);
      runGit(root, ["checkout", "--quiet", "--detach", sourceCommit]);
      if (scenario.artifactFault) {
        const file = path.join(artifacts, "sv.json");
        const artifact = JSON.parse(read(file));
        if (scenario.artifactFault === "foreign-run") {
          artifact.runId = "999";
        }
        if (scenario.artifactFault === "path") {
          artifact.memories[0].path = "../../outside.ts";
        }
        if (scenario.artifactFault === "fallback") {
          artifact.memories[0].metadata.fallbackKeys = ["missing"];
        }
        fs.writeFileSync(file, JSON.stringify(artifact));
      }
      if (!gate("finalize")) {
        return result();
      }
      context.steps = {};
      for (const step of workflow.jobs.finalize.steps as WorkflowStep[]) {
        if (context.failed) {
          skipStep(step);
          continue;
        }
        if (step.run) {
          if (scenario.unsetRunnerTemp && step.id === "attempt_2") {
            delete baseEnv.RUNNER_TEMP;
          }
          execute(step);
        } else if (step.uses?.startsWith("actions/checkout@")) {
          const ref = interpolate(step.with?.ref);
          const depth = Number(step.with?.["fetch-depth"] ?? 1);
          const depthArgs =
            depth > 0
              ? ["--depth", String(depth)]
              : fs.existsSync(at(".git", "shallow"))
                ? ["--unshallow"]
                : [];
          runGit(root, ["fetch", "--quiet", ...depthArgs, "origin", ref]);
          if (checkouts++ === 0 && scenario.advanceDuringCheckout) {
            // Git advertises the ref before transferring its pack. Advancing the
            // remote after fetch, before checkout, models that stale-ref window
            // deterministically without delaying the service fixture.
            fresh = advanceMain("Added locale proof", "Latest locale proof");
          }
          runGit(root, ["checkout", "--quiet", "--detach", "FETCH_HEAD"]);
        } else if (step.uses?.startsWith("actions/download-artifact@")) {
          fs.cpSync(artifacts, interpolate(step.with?.path), { recursive: true });
        } else if (step.uses === "./.github/actions/setup-node-env") {
          sourceAtSetup = runGit(root, ["rev-parse", "HEAD"]);
        } else if (step.uses === "./.github/actions/publish-generated-pr") {
          if (!expression(step.if ?? "success()")) {
            skipStep(step);
            continue;
          }
          if (!scenario.publish) {
            break;
          }
          if (scenario.advanceEveryPublish) {
            const next = laterMarkers[publishAdvances] ?? `Later locale proof ${publishAdvances}`;
            later = advanceMain(englishMarker, next);
            englishMarker = next;
            publishAdvances += 1;
          } else if (scenario.advanceAfterCatchup && !advancedAfterCatchup) {
            later = advanceMain("Latest locale proof", "Later locale proof");
            advancedAfterCatchup = true;
          }
          if (scenario.advanceExtension && !advancedExtension) {
            later = advanceExtension();
            advancedExtension = true;
          }
          if (scenario.advancePolicy && !advancedPolicy) {
            later = advanceTrackedFile(
              "scripts/control-ui-i18n.ts",
              (text) => text + "\n// generator policy moved\n",
              "generator policy advances",
            );
            advancedPolicy = true;
          }
          if (scenario.advanceDependency && !advancedDependency) {
            later = advanceTrackedFile(
              "pnpm-lock.yaml",
              (text) => text + "\n# dependency moved\n",
              "dependency inputs advance",
            );
            advancedDependency = true;
          }
          const run = runPublisher(step);
          expect(run.status, run.stdout + run.stderr).toBe(0);
          if (run.outputs.result === "deferred" && replacedCandidate.length === 0) {
            replacedCandidate = runGit(root, ["rev-parse", "HEAD"]);
          }
        } else {
          throw new Error("Unhandled finalizer step: " + step.name);
        }
      }
      return result();
    },
  };
}
