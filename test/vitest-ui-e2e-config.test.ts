import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { spawnNodeEvalSync } from "../src/test-utils/node-process.ts";
import type { PreparedNativeControlUiPluginBuild } from "../ui/src/test-helpers/control-ui-e2e-shared-preview.ts";
import { DEFAULT_VITEST_TEST_TIMEOUT_MS } from "./vitest/vitest.timeouts.ts";

const repoRoot = path.resolve(import.meta.dirname, "..");
const tempDirs: string[] = [];

beforeEach(() => {
  vi.resetModules();
  vi.stubEnv("OPENCLAW_CI_TEST_TIMINGS", undefined);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.resetModules();
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { force: true, recursive: true });
  }
});

const standaloneFile = "ui/src/e2e/board-fixture.e2e.test.ts";
const bundledFile = "ui/src/e2e/mount-fallback.e2e.test.ts";
const serialBundledFile = "ui/src/e2e/chat-stream-runtime-budgets.e2e.test.ts";
const workboardFile = "ui/src/pages/workboard/workboard-distribution.e2e.test.ts";
const qaLabFiles = [
  "extensions/qa-lab/src/control-ui-automation-management.real-gateway.e2e.test.ts",
  "extensions/qa-lab/src/control-ui-media-transcript.real-gateway.e2e.test.ts",
  "extensions/qa-lab/src/session-host-command-state.real-gateway.e2e.test.ts",
  "extensions/qa-lab/src/control-ui-openclaw-delegation.real-gateway.e2e.test.ts",
] as const;
const sharedSerialGatewayFiles = new Set([
  "ui/src/e2e/home-readonly.real-gateway.e2e.test.ts",
  "ui/src/e2e/guest-sidebar-pins.real-gateway.e2e.test.ts",
  "ui/src/e2e/guest-typing.real-gateway.e2e.test.ts",
  "ui/src/e2e/chat-widget-runtime-error-wake.real-gateway.e2e.test.ts",
  "ui/src/e2e/slack-inline-identity.e2e.test.ts",
]);
const mcpFile = "ui/src/e2e/mcp-app-conformance.e2e.test.ts";
const serialGatewayFiles = [
  "ui/src/e2e/agent-create-reconnect.real-gateway.e2e.test.ts",
  "ui/src/e2e/automation-notes.real-gateway.e2e.test.ts",
  "ui/src/e2e/automation-session-queue.real-gateway.e2e.test.ts",
  "ui/src/e2e/browser-dictation-recovery.real-gateway.e2e.test.ts",
  "ui/src/e2e/browser-pair-code.real-gateway.e2e.test.ts",
  "ui/src/e2e/browser-talk-end-detach.real-gateway.e2e.test.ts",
  "ui/src/e2e/browser-talk-unspoken.real-gateway.e2e.test.ts",
  "ui/src/e2e/chat-attachment-reconnect.real-gateway.e2e.test.ts",
  "ui/src/e2e/chat-fork-seq.real-gateway.e2e.test.ts",
  "ui/src/e2e/chat-github-tool-surface.real-gateway.e2e.test.ts",
  "ui/src/e2e/chat-provider-failure-cause.real-gateway.e2e.test.ts",
  "ui/src/e2e/chat-queue-control.real-gateway.e2e.test.ts",
  "ui/src/e2e/chat-send-again.real-gateway.e2e.test.ts",
  "ui/src/e2e/chat-send-leaf-ancestor.real-gateway.e2e.test.ts",
  "ui/src/e2e/chat-session-file-names.real-gateway.e2e.test.ts",
  "ui/src/e2e/chat-steer-deferred-custody.real-gateway.e2e.test.ts",
  "ui/src/e2e/chat-steer-send-now.real-gateway.e2e.test.ts",
  "ui/src/e2e/chat-stop-external-run.real-gateway.e2e.test.ts",
  "ui/src/e2e/chat-video-original.real-gateway.e2e.test.ts",
  "ui/src/e2e/chat-widget-runtime-error-wake.real-gateway.e2e.test.ts",
  "ui/src/e2e/chat-yield-pending-reply.real-gateway.e2e.test.ts",
  "ui/src/e2e/config-patch-reconnect.real-gateway.e2e.test.ts",
  "ui/src/e2e/control-ui-plugin-cookie.real-gateway.e2e.test.ts",
  "ui/src/e2e/control-ui-tracing.real-gateway.e2e.test.ts",
  "ui/src/e2e/deepseek-search.real-gateway.e2e.test.ts",
  "ui/src/e2e/desktop-resize.real-gateway.e2e.test.ts",
  "ui/src/e2e/dm-access-reconnect.real-gateway.e2e.test.ts",
  "ui/src/e2e/gateway-fresh-visit.real-gateway.e2e.test.ts",
  "ui/src/e2e/guest-owner-filter.real-gateway.e2e.test.ts",
  "ui/src/e2e/guest-sidebar-pins.real-gateway.e2e.test.ts",
  "ui/src/e2e/guest-typing.real-gateway.e2e.test.ts",
  "ui/src/e2e/hidden-home-landing.real-gateway.e2e.test.ts",
  "ui/src/e2e/home-readonly.real-gateway.e2e.test.ts",
  "ui/src/e2e/labs-graduation.real-gateway.e2e.test.ts",
  "ui/src/e2e/mcp-app-conformance.e2e.test.ts",
  "ui/src/e2e/model-provider-remove-offline.real-gateway.e2e.test.ts",
  "ui/src/e2e/model-setup-agent.real-gateway.e2e.test.ts",
  "ui/src/e2e/new-session-personal-recents.real-gateway.e2e.test.ts",
  "ui/src/e2e/new-session-worker-reconnect.real-gateway.e2e.test.ts",
  "ui/src/e2e/organize-reconnect.real-gateway.e2e.test.ts",
  "ui/src/e2e/plugin-inline-view.real-gateway.e2e.test.ts",
  "ui/src/e2e/provider-browser-login-first-model.real-gateway.e2e.test.ts",
  "ui/src/e2e/provider-browser-login-leave.real-gateway.e2e.test.ts",
  "ui/src/e2e/required-human-action.real-gateway.e2e.test.ts",
  "ui/src/e2e/session-management.new-nested.real-gateway.e2e.test.ts",
  "ui/src/e2e/slack-inline-identity.e2e.test.ts",
  "ui/src/e2e/subagent-recovery.real-gateway.e2e.test.ts",
  "ui/src/e2e/template-upload.real-gateway.e2e.test.ts",
  "ui/src/e2e/theme-startup.real-gateway.e2e.test.ts",
];
const realGatewayFiles = fs
  .globSync("ui/src/**/*.real-gateway.e2e.test.{ts,tsx}", { cwd: repoRoot })
  .map((file) => file.replaceAll("\\", "/"))
  .concat(
    qaLabFiles,
    mcpFile,
    workboardFile,
    "ui/src/e2e/chat-flow.catalog-bootstrap.e2e.test.ts",
    "ui/src/e2e/control-ui-auth-transports.e2e.test.ts",
    "ui/src/e2e/logs-lifecycle.e2e.test.ts",
    "ui/src/e2e/slack-inline-identity.e2e.test.ts",
    "ui/src/e2e/stale-build-recovery.production.e2e.test.ts",
    "ui/src/e2e/usage-sessions-owner-attribution.e2e.test.ts",
  );
const parallelGatewayFiles = realGatewayFiles.filter((file) => !serialGatewayFiles.includes(file));
const builtGatewayFile = "ui/src/e2e/chat-widget-sandbox.real-gateway.e2e.test.ts";
const prebuiltBuildInfo = { buildId: "prepared-ui-build", version: "2026.9.23" };
const lease = (removed: boolean, closed = true) => [
  { outDir: expect.any(String), closed, removed },
];
const resourceSteps = (counts: number[], built = false) =>
  counts.map((previews) => ({ builds: built ? previews : 0, previews, closes: 0 }));

type OwnershipProbe = {
  files: Array<{
    file: string;
    project: string;
    phase: number;
    workers: number;
    fileParallelism: boolean;
  }>;
  contexts: Array<{
    name: string;
    url?: string | null;
    buildInfo?: typeof prebuiltBuildInfo | null;
    nativePluginBuilds?: PreparedNativeControlUiPluginBuild[];
    bridge: boolean;
    productionRoot?: string;
    deploymentRoot?: string;
  }>;
  leases: Array<{ outDir: string; closed: boolean; removed: boolean }>;
  shards: string[][];
  steps: Array<{ builds: number; previews: number; closes: number }>;
  admissions: string[];
  canonicalAssetsIntact: boolean;
  rootWorkers: number;
  passWithNoTests: boolean;
  setupError?: string;
};

function expectInventory(result: OwnershipProbe, inventory: string[]) {
  expect(result.files.map((entry) => entry.file).toSorted()).toEqual(inventory);
  expect(result.shards.flat().toSorted()).toEqual(inventory);
  expect(new Set(result.shards.flat()).size).toBe(inventory.length);
  expect(result.rootWorkers).toBeGreaterThan(0);
  expect(result.rootWorkers).toBeLessThanOrEqual(2);
}

function probeOwnership(
  options: {
    prebuilt?: boolean;
    productionArtifact?: boolean;
    reuseProductionArtifact?: boolean;
    skipProductionArtifact?: boolean;
    filters?: string[];
    cli?: string[];
    project?: string[];
    skipRealGateway?: boolean;
    available?: boolean;
    initialize?: string[][];
    failure?: "build" | "preview" | "provide" | "admission" | "preflight";
  } = {},
): OwnershipProbe {
  const directory = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "oc-ui-ownership-")));
  tempDirs.push(directory);
  const eventsFile = path.join(directory, "leases.jsonl");
  const admissionsFile = path.join(directory, "admissions.jsonl");
  const canonicalRoot = path.join(directory, "canonical-ui");
  fs.mkdirSync(canonicalRoot);
  fs.writeFileSync(path.join(canonicalRoot, "bundle.html"), "canonical fixture");
  fs.writeFileSync(path.join(directory, "build-info.json"), JSON.stringify(prebuiltBuildInfo));
  const resourceFile = path.join(directory, "resources.mjs");
  fs.writeFileSync(
    resourceFile,
    `
    import { EventEmitter } from "node:events";
    import fs from "node:fs";
    export const resolvePlaywrightChromiumExecutablePath = () => "/fixture/chromium";
    export const canRunPlaywrightChromium = () => ${options.available !== false};
    export const chromium = {
      // Discovery initializes the observer but does not execute renderer scenarios.
      connect: async () => ({
        newBrowserCDPSession: async () => Object.assign(new EventEmitter(), { send: async () => {} }),
        close: async () => {},
      }),
      executablePath: () => "/fixture/chromium",
      launchServer: async () => {
        if (!canRunPlaywrightChromium()) throw new Error("fixture Chromium is unavailable");
        const browserProcess = Object.assign(new EventEmitter(), { stderr: null });
        return {
          process: () => browserProcess,
          wsEndpoint: () => "ws://fixture/chromium",
          close: async () => { browserProcess.emit("exit", 0, null); },
        };
      },
    };
    export const assertUiE2ePreflight = async () => {
      if (${JSON.stringify(options.failure)} === "preflight") throw new Error("fixture preflight failed");
    };
    export async function prepareNativeControlUiPluginFixtures(fixtures) {
      return {
        catalog: { revision: "fixture", plugins: [], diagnostics: [] }, assets: new Map(),
        preparedBuilds: fixtures.map(({ rootDir, source }) => ({
          rootDir, source, declaration: { entry: "dist/control-ui/fixture/index.js" },
        })),
      };
    }
    export default function admission(project) {
      fs.appendFileSync(${JSON.stringify(admissionsFile)}, JSON.stringify(project.name) + "\\n");
      if (${JSON.stringify(options.failure)} === "admission") throw new Error("fixture admission failed");
      project.vitest.getRootProject().provide("controlUiE2ePrebuiltAssets", {
        root: ${JSON.stringify(canonicalRoot)}, buildInfo: ${JSON.stringify(prebuiltBuildInfo)},
      });
    }
    function lease(outDir, built) {
      const record = (closed) => fs.appendFileSync(${JSON.stringify(eventsFile)}, JSON.stringify({ outDir, closed, built }) + "\\n");
      record(false);
      const failure = built ? "build" : "preview";
      if (${JSON.stringify(options.failure)} === failure) throw new Error("fixture " + failure + " failed");
      return { baseUrl: "http://127.0.0.1:12345/", close: async () => record(true) };
    }
    export async function startBundledControlUiE2eServer(outDir) {
      fs.writeFileSync(outDir + "/bundle.html", "fixture");
      return lease(outDir, true);
    }
    export async function startBuiltControlUiE2eServer(outDir, _bootstrap, _port, assetEncoding) {
      if (assetEncoding !== "identity") throw new Error("expected uncompressed browser fixture assets");
      if (!fs.existsSync(${JSON.stringify(admissionsFile)})) throw new Error("preview preceded admission");
      if (outDir !== ${JSON.stringify(canonicalRoot)} || fs.readFileSync(outDir + "/bundle.html", "utf8") !== "canonical fixture") {
        throw new Error("preview did not borrow admitted artifacts");
      }
      return lease(outDir, false);
    }
  `,
  );
  const configFile = path.join(directory, "config.mjs");
  fs.writeFileSync(
    configFile,
    `
    import config from ${JSON.stringify(path.join(repoRoot, `test/vitest/vitest.ui-e2e${options.prebuilt ? "-prebuilt" : ""}.config.ts`))};
    function instrument(config) {
      return { ...config, resolve: { ...config.resolve, alias: [
        { find: /^playwright$/, replacement: ${JSON.stringify(resourceFile)} },
        { find: /^.*\\/playwright-chromium[.]ts$/, replacement: ${JSON.stringify(resourceFile)} },
        { find: /^.*\\/control-ui-plugin-fixture[.]ts$/, replacement: ${JSON.stringify(resourceFile)} },
        { find: /^.*\\/control-ui-e2e\\.ts$/, replacement: ${JSON.stringify(resourceFile)} },
        { find: /^.*\\/vitest\\.ui-e2e-prebuilt\\.global-setup\\.ts$/, replacement: ${JSON.stringify(resourceFile)} },
        { find: /^.*vitest[.]ui-e2e-preflight[.]ts$/, replacement: ${JSON.stringify(resourceFile)} },
        ...(config.resolve?.alias ?? []),
      ] }, test: { ...config.test,
        ...(config.test?.projects ? { projects: config.test.projects.map(instrument) } : {}),
      } };
    }
    export default instrument(config);
  `,
  );
  const result = spawnNodeEvalSync(
    `
    import fs from "node:fs";
    import path from "node:path";
    import { createVitest, parseCLI } from "vitest/node";
    const args = ["run", ...${JSON.stringify(options.filters ?? [])}, ...${JSON.stringify(options.cli ?? [])}];
    process.argv = [process.execPath, "vitest", ...args];
    const { options: cliOptions } = parseCLI(["vitest", ...args]);
    // Vitest's CLI makes --exclude additive before calling createVitest.
    const { exclude: cliExclude, ...parsedOptions } = cliOptions;
    const ctx = await createVitest("test", {
      ...parsedOptions, cliExclude,
      root: ${JSON.stringify(repoRoot)}, config: ${JSON.stringify(configFile)},
      configLoader: "runner", watch: false, project: ${JSON.stringify(options.project ?? [])},
    });
    const readEvents = () => fs.existsSync(${JSON.stringify(eventsFile)})      ? fs.readFileSync(${JSON.stringify(eventsFile)}, "utf8").trim().split("\\n").map(JSON.parse) : [];
    if (${JSON.stringify(options.failure)} === "provide") {
      const root = ctx.getRootProject();
      const provide = root.provide;
      root.provide = (key, value) => {
        if (key === "controlUiE2eServerBaseUrl") throw new Error("fixture provide failed");
        return provide(key, value);
      };
    }
    let report;
    try {
      const specs = [];
      const steps = [];
      let setupError;
      for (const selection of ${JSON.stringify(options.initialize ?? [options.filters ?? []])}) {
        const selected = await ctx.globTestSpecifications(selection);
        specs.push(...selected.filter(spec => !specs.some(previous =>
          previous.moduleId === spec.moduleId && previous.project === spec.project)));
        try {
          await ctx.initializeGlobalSetup(selected);
          await ctx.initializeGlobalSetup(selected);
        } catch (error) { setupError = error.message; }
        const events = readEvents();
        steps.push({ builds: events.filter(event => !event.closed && event.built).length,
          previews: events.filter(event => !event.closed).length,
          closes: events.filter(event => event.closed).length });
      }
      const relative = file => path.relative(${JSON.stringify(repoRoot)}, file).replaceAll("\\\\", "/");
      const sequencer = new ctx.config.sequence.sequencer(ctx);
      const shards = [];
      for (let index = 1; index <= 11; index++) {
        ctx.config.shard = { index, count: 11 };
        shards.push((await sequencer.shard(specs)).map(spec => relative(spec.moduleId)));
      }
      report = {
        // Filesystem discovery order is not a contract; retain every file/project pair.
        files: specs.map(spec => ({ file: relative(spec.moduleId), project: spec.project.name,
          phase: spec.project.config.sequence.groupOrder,
          workers: spec.project.config.maxWorkers ?? ctx.config.maxWorkers,
          fileParallelism: spec.project.config.fileParallelism,
        }))
          .toSorted((a, b) => a.file.localeCompare(b.file)),
        contexts: [...new Set(specs.map(spec => spec.project))].map(project => ({ name: project.name,
          url: project.getProvidedContext().controlUiE2eServerBaseUrl,
          buildInfo: project.getProvidedContext().controlUiE2eServerBuildInfo,
          nativePluginBuilds: project.getProvidedContext().controlUiE2eNativePluginBuilds,
          productionRoot: project.getProvidedContext().controlUiE2ePrebuiltAssets?.root,
          deploymentRoot: project.getProvidedContext().controlUiE2eDeploymentAssets?.root,
          bridge: project.config.setupFiles.some(file => file.endsWith("/vitest.ui-e2e.setup.ts")),
        })), shards, steps, setupError, rootWorkers: ctx.config.maxWorkers,
        passWithNoTests: ctx.config.passWithNoTests,
        admissions: fs.existsSync(${JSON.stringify(admissionsFile)})
          ? fs.readFileSync(${JSON.stringify(admissionsFile)}, "utf8").trim().split("\\n").map(JSON.parse) : [],
      };
    } finally { await ctx.close(); }
    const events = readEvents();
    report.leases = events.filter(event => !event.closed).map(event => ({
      outDir: event.outDir, closed: events.filter(other => other.outDir === event.outDir && other.closed).length === 1,
      removed: !fs.existsSync(event.outDir),
    }));
    report.canonicalAssetsIntact = fs.existsSync(${JSON.stringify(canonicalRoot)}) &&
      fs.readFileSync(${JSON.stringify(path.join(canonicalRoot, "bundle.html"))}, "utf8") === "canonical fixture";
    console.log("OWNERSHIP " + JSON.stringify(report));
  `,
    {
      cwd: repoRoot,
      timeout: DEFAULT_VITEST_TEST_TIMEOUT_MS,
      env: {
        ...process.env,
        CI: "1",
        OPENCLAW_VITEST_INCLUDE_FILE: "",
        OPENCLAW_UI_E2E_SKIP_REAL_GATEWAY: options.skipRealGateway ? "1" : "",
        OPENCLAW_UI_E2E_SKIP_PRODUCTION_ARTIFACT: options.skipProductionArtifact ? "1" : "",
        OPENCLAW_UI_E2E_PRODUCTION_ARTIFACT_ROOT: options.productionArtifact ? canonicalRoot : "",
        OPENCLAW_UI_E2E_DEPLOYMENT_ARTIFACT_ROOT: options.reuseProductionArtifact
          ? canonicalRoot
          : "",
      },
    },
  );
  expect(result.error, result.stderr).toBeUndefined();
  expect(result.status, result.stderr || result.stdout).toBe(0);
  const report = result.stdout.split("\n").find((line) => line.startsWith("OWNERSHIP "));
  expect(report, result.stdout).toBeDefined();
  return JSON.parse(report!.slice("OWNERSHIP ".length)) as OwnershipProbe;
}

describe("Control UI E2E resource ownership", () => {
  it("refuses a selected project before acquiring fixtures when environment preflight fails", () => {
    const result = probeOwnership({ filters: [bundledFile], failure: "preflight" });
    expect(result.setupError).toBe("fixture preflight failed");
    expect(result.leases).toEqual([]);
    expect(result.steps).toEqual(resourceSteps([0]));
  });

  it.each([
    { first: bundledFile, second: serialBundledFile, available: true },
    { first: serialBundledFile, second: bundledFile, available: true },
    { first: bundledFile, second: serialBundledFile, available: false },
  ])(
    "shares the bundle fact after standalone selection, $first then $second (Chromium: $available)",
    ({ first, second, available }) => {
      const result = probeOwnership({
        initialize: [[standaloneFile], [first], [second]],
        available,
      });
      expect(result.setupError).toBeUndefined();
      expect(result.steps).toEqual(resourceSteps([0, Number(available), Number(available)], true));
      expect(result.leases).toEqual(available ? lease(true) : []);
      for (const context of result.contexts.filter((entry) => entry.bridge)) {
        expect(context.nativePluginBuilds?.map((build) => build.source) ?? []).toEqual(
          available ? ["browser/index.ts"] : [],
        );
      }
      expect(
        result.contexts.filter((context) => context.bridge).map((context) => context.url),
      ).toEqual([
        available ? "http://127.0.0.1:12345/" : null,
        available ? "http://127.0.0.1:12345/" : null,
      ]);
    },
  );

  it.each([
    { failure: "build", prebuilt: false },
    { failure: "provide", prebuilt: false },
    { failure: "preview", prebuilt: true },
    { failure: "provide", prebuilt: true },
  ] as const)(
    "cleans owned resources after native $failure failure (prebuilt: $prebuilt)",
    ({ failure, prebuilt }) => {
      const result = probeOwnership({
        filters: [prebuilt ? qaLabFiles[0] : bundledFile],
        failure,
        prebuilt,
      });
      expect(result.setupError).toBe(`fixture ${failure} failed`);
      expect(result.leases).toEqual(lease(!prebuilt, failure === "provide"));
      expect(result.canonicalAssetsIntact).toBe(true);
    },
  );

  it("owns the complete inventory once and shards the project union without losing QA Lab or real-Gateway siblings", async () => {
    const { createUiE2eVitestConfig, uiE2ePrivateServerTestFiles, uiE2eSerialTestFiles } =
      await import("./vitest/vitest.ui-e2e.config.ts");
    const config = createUiE2eVitestConfig();
    const projects = config.test?.projects as
      | Array<{ extends?: boolean; test?: { clearMocks?: boolean } }>
      | undefined;
    expect(config.test?.clearMocks).toBe(false);
    expect(projects?.map((project) => [project.extends, project.test?.clearMocks])).toEqual(
      Array.from({ length: 4 }, () => [false, false]),
    );
    const result = probeOwnership();
    const inventory = fs
      .globSync(
        [
          "ui/src/**/*.e2e.test.{ts,tsx}",
          "extensions/*/browser/**/*.e2e.test.{ts,tsx}",
          ...qaLabFiles,
        ],
        { cwd: repoRoot },
      )
      .toSorted();
    expectInventory(result, inventory);
    expect(result.files).toContainEqual(
      expect.objectContaining({ file: "ui/src/e2e/chat-scroll-tool-rows.e2e.test.ts", phase: 1 }),
    );
    const workerBorrowers = new Set([
      "extensions/team-reports/browser/avatar.e2e.test.ts",
      "extensions/team-reports/browser/navigation.e2e.test.ts",
      "ui/src/e2e/chat-cli-history-redaction.e2e.test.ts",
      "ui/src/e2e/post-deploy-session-entry.e2e.test.ts",
      "ui/src/e2e/plugin-panel-icons.e2e.test.ts",
      "ui/src/e2e/route-asset-requests.e2e.test.ts",
      "ui/src/e2e/sidebar-publication-tasks.e2e.test.ts",
      "ui/src/e2e/team-scale-cold-load.e2e.test.ts",
    ]);
    expect(
      result.shards.filter((shard) => shard.some((file) => workerBorrowers.has(file))),
    ).toHaveLength(1);
    const reused = probeOwnership({ reuseProductionArtifact: true });
    expect(reused.files).toEqual(result.files);
    expect(reused.shards).toEqual(result.shards);
    expect(reused.contexts.every((context) => context.productionRoot === undefined)).toBe(true);
    expect(
      reused.contexts.every((context) => context.deploymentRoot?.endsWith("/canonical-ui")),
    ).toBe(true);
    expect(reused.leases).toEqual(lease(true));
    expect(reused.canonicalAssetsIntact).toBe(true);
    expect(reused.contexts.map((context) => context.nativePluginBuilds)).toEqual(
      result.contexts.map((context) => context.nativePluginBuilds),
    );
    expect(result.setupError).toBeUndefined();
    for (const entry of result.files) {
      const serial = uiE2eSerialTestFiles.includes(entry.file);
      expect(entry.project.startsWith("ui-e2e-serial")).toBe(serial);
      expect(entry.phase).toBe(serial ? 1 : 0);
      expect(entry.workers).toBe(serial ? 1 : result.rootWorkers);
      if (uiE2ePrivateServerTestFiles.includes(entry.file)) {
        expect(entry.project).toBe(serial ? "ui-e2e-serial-standalone" : "ui-e2e-standalone");
      }
      if (realGatewayFiles.includes(entry.file)) {
        expect(entry.project).toBe(
          uiE2ePrivateServerTestFiles.includes(entry.file)
            ? "ui-e2e-serial-standalone"
            : "ui-e2e-serial",
        );
      }
    }
    expect(result.leases).toEqual(lease(true));
    expect(
      result.files.filter(({ file }) => realGatewayFiles.includes(file)).map(({ file }) => file),
    ).toEqual(realGatewayFiles.toSorted());
    for (const name of new Set(result.files.map((entry) => entry.project))) {
      const selected = probeOwnership({ project: [name] });
      expect(selected.files).toEqual(result.files.filter((entry) => entry.project === name));
      expect(selected.leases).toHaveLength(name.endsWith("standalone") ? 0 : 1);
    }
    const skipped = probeOwnership({ skipRealGateway: true });
    expect(skipped.files).toEqual(
      result.files.filter((entry) => !realGatewayFiles.includes(entry.file)),
    );
    expect(skipped.shards.flat().toSorted()).toEqual(
      inventory.filter((file) => !realGatewayFiles.includes(file)),
    );
    expect(result.admissions).toEqual([]);
    expect(skipped.admissions).toEqual([]);
  });

  it("isolates native paste from parallel browser clipboard writers", () => {
    const file = "ui/src/e2e/chat-pasted-text-show-in-text-field.e2e.test.ts";
    const result = probeOwnership({ filters: [file] });
    expectInventory(result, [file]);
    expect(result.files).toEqual([
      expect.objectContaining({ file, project: "ui-e2e-serial", phase: 1, workers: 1 }),
    ]);
  });

  it("routes production deployment fixtures exactly once with or without artifact reuse", async () => {
    const { uiE2eProductionArtifactTestFiles } = await import("./vitest/vitest.ui-e2e.config.ts");
    const files = uiE2eProductionArtifactTestFiles.toSorted();
    const local = probeOwnership({ filters: files });
    expectInventory(local, files);
    expect(local.files.every((entry) => entry.project === "ui-e2e-standalone")).toBe(true);
    expect(local.leases).toEqual([]);
    expect(local.passWithNoTests).toBe(false);
    expect(local.contexts.every((entry) => entry.productionRoot === undefined)).toBe(true);

    const skipped = probeOwnership({ filters: files, skipProductionArtifact: true });
    const artifact = probeOwnership({ productionArtifact: true });
    expect(skipped.files).toEqual([]);
    expect(skipped.shards.flat()).toEqual([]);
    expect(skipped.passWithNoTests).toBe(true);
    expectInventory(artifact, files);
    expect(artifact.setupError).toBeUndefined();
    expect(
      artifact.contexts.every((entry) => entry.productionRoot?.endsWith("/canonical-ui")),
    ).toBe(true);
    expect(artifact.leases).toEqual([]);
    expect(artifact.canonicalAssetsIntact).toBe(true);

    const partial = probeOwnership({ productionArtifact: true, filters: [files[0]!] });
    expectInventory(partial, [files[0]!]);
  });

  it.each([undefined, 1])(
    "admits every prebuilt real-Gateway file once with the native worker cap %s",
    async (workers) => {
      const { uiE2ePrivateServerTestFiles } = await import("./vitest/vitest.ui-e2e.config.ts");
      const result = probeOwnership({
        prebuilt: true,
        cli: workers === undefined ? [] : ["--maxWorkers", String(workers)],
      });
      expect(result.setupError).toBeUndefined();
      expectInventory(result, realGatewayFiles.toSorted());
      if (workers !== undefined) {
        expect(result.rootWorkers).toBe(workers);
      }
      expect(result.files.filter((entry) => entry.phase === 1)).toEqual(
        serialGatewayFiles
          .map((file) => ({
            file,
            project: sharedSerialGatewayFiles.has(file)
              ? "ui-e2e-serial"
              : "ui-e2e-serial-standalone",
            phase: 1,
            workers: 1,
            fileParallelism: false,
          }))
          .toSorted((left, right) => left.file.localeCompare(right.file)),
      );
      const parallel = result.files.filter((entry) => entry.phase === 2);
      expect(parallel.map((entry) => entry.file).toSorted()).toEqual(
        parallelGatewayFiles.toSorted(),
      );
      expect(parallel.every((entry) => entry.fileParallelism)).toBe(true);
      expect(parallel.every((entry) => entry.workers === result.rootWorkers)).toBe(true);
      for (const entry of parallel) {
        expect(entry.project).toBe(
          uiE2ePrivateServerTestFiles.includes(entry.file)
            ? "ui-e2e-real-gateway-standalone"
            : "ui-e2e-real-gateway",
        );
      }
      expect(result.admissions.toSorted()).toEqual(
        result.contexts.map((entry) => entry.name).toSorted(),
      );
      expect(result.leases).toEqual(lease(false));
      expect(result.steps).toEqual(resourceSteps([1]));
      expect(result.canonicalAssetsIntact).toBe(true);
      expect(
        result.contexts.every(
          (context) => context.buildInfo?.buildId === prebuiltBuildInfo.buildId,
        ),
      ).toBe(true);
    },
  );

  it("keeps prebuilt preview acquisition lazy across native project initialization", () => {
    const result = probeOwnership({
      prebuilt: true,
      initialize: [[builtGatewayFile], [mcpFile], [qaLabFiles[0]], [qaLabFiles[1]]],
    });
    expect(result.setupError).toBeUndefined();
    expect(result.steps).toEqual(resourceSteps([0, 0, 1, 1]));
    expect(result.admissions).toHaveLength(3);
    expect(new Set(result.admissions).size).toBe(3);
    expect(result.leases).toEqual(lease(false));
    for (const context of result.contexts.filter((entry) => entry.bridge)) {
      expect(context.nativePluginBuilds).toEqual([]);
    }
    expect(result.canonicalAssetsIntact).toBe(true);
  });

  it("propagates prebuilt admission failure before acquiring the preview", () => {
    const result = probeOwnership({
      prebuilt: true,
      filters: [qaLabFiles[0]],
      failure: "admission",
    });
    expect(result.setupError).toBe("fixture admission failed");
    expect(result.admissions).toEqual(["ui-e2e-real-gateway"]);
    expect(result.steps).toEqual(resourceSteps([0]));
    expect(result.leases).toEqual([]);
    expect(result.canonicalAssetsIntact).toBe(true);
    expect(result.contexts.every((context) => context.url === undefined)).toBe(true);
  });
});
