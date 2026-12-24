import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, assert, describe, expect, it } from "vitest";
import {
  diffRuns,
  formatReport,
  type ReleaseRun,
  type RowObservation,
} from "../../scripts/lib/catalog-compare-released-diff.mts";
import {
  catalogRowCount,
  releasedReaderVerdict,
  releasedSchemaVersions,
} from "../../scripts/lib/catalog-compare-released-gate.mts";
import { useAutoCleanupTempDirTracker } from "../helpers/temp-dir.js";

function kimiRow(highEffort: string): RowObservation {
  const request = (effort: string) => ({
    outcome: "stop",
    calls: [
      {
        method: "POST",
        url: "https://api.moonshot.ai/v1/chat/completions",
        headers: { "content-type": "application/json" },
        body: {
          model: "kimi-k3",
          stream: true,
          reasoning_effort: effort,
          messages: [{ role: "user", content: "hi" }],
        },
      },
    ],
  });
  return {
    model: "moonshot/kimi-k3",
    source: "catalog-row",
    runtimeModel: { id: "kimi-k3", thinkingLevelMap: { low: "low", high: highEffort } },
    profiles: {
      openclaw: { offered: ["low", "high"], default: "low" },
      codex: { offered: ["low", "high"], default: "low" },
    },
    requests: { low: request("low"), high: request(highEffort) },
  };
}

const run = (rows: RowObservation[]): ReleaseRun => ({
  version: "2026.10.8",
  refresh: { status: "updated", generatedAt: 1 },
  rows,
});

describe("catalog compare released diff", () => {
  it("reports nothing for identical observations", () => {
    expect(diffRuns(run([kimiRow("high")]), run([kimiRow("high")]))).toEqual([]);
  });

  it("keeps catalog keys intact in the data and on one line in the text report", () => {
    const key = "tier\nname\u2028plan\u2029id";
    const entry = (level: string) =>
      run([{ model: "a/b", catalogEntry: { [key]: level }, requests: {} }]);
    const changes = diffRuns(entry("low"), entry("high"));
    expect(changes[0]?.field).toBe(`catalog.entry.${key}`);
    const report = formatReport([{ release: "fixture", label: "latest", changes }]);
    expect(report.split("\n")).toHaveLength(2);
    expect(report).toContain("catalog.entry.tier\\u000aname\\u2028plan\\u2029id");
  });

  it("distinguishes literal catalog keys from nested paths", () => {
    const entry = (catalogEntry: unknown) => run([{ model: "a/b", catalogEntry, requests: {} }]);
    const changes = diffRuns(entry({ "tier.name": "low" }), entry({ tier: { name: "low" } }));
    expect(changes).toHaveLength(2);
    expect(changes).toContainEqual(
      expect.objectContaining({ field: "catalog.entry.tier\\.name", before: "low" }),
    );
    expect(changes).toContainEqual(
      expect.objectContaining({ field: "catalog.entry.tier.name", after: "low" }),
    );
  });

  it("shows declared and reader defaults when a whole row is listed or dropped", () => {
    const row = { ...kimiRow("low"), catalogDefault: "low", catalogProfileDefault: "low" };
    assert(row.profiles);
    row.profiles.openclaw.catalogSelection = "low";
    const listed = run([row]);
    for (const [before, after, expected] of [
      [run([]), listed, '(absent) → "low"'],
      [listed, run([]), '"low" → (absent)'],
    ] as const) {
      const changes = diffRuns(before, after);
      const report = formatReport([{ release: after.version, label: "latest", changes }]);
      expect(report).toContain(`catalog.default: ${expected}`);
      expect(report).toContain(`catalog.profileDefault: ${expected}`);
      expect(report).toContain(`openclaw.default: ${expected}`);
      expect(report).toContain(`openclaw.catalogSelection: ${expected}`);
      expect(report).toContain(`codex.default: ${expected}`);
      expect(report).toContain("row:");
      expect(report).not.toContain("request.body");
    }
  });

  it("separates an alias and a newly reported profile preference from unchanged requests", () => {
    const before = kimiRow("high");
    const after = kimiRow("high");
    assert(after.profiles);
    after.profiles.openclaw.labels = { low: "on" };
    after.catalogProfileDefault = "low";
    const changes = diffRuns(run([before]), run([after]));
    expect(changes.map(({ level, field, after: value }) => [level, field, value])).toEqual([
      ["-", "catalog.profileDefault", "low"],
      ["low", "openclaw.label", "on"],
    ]);
  });

  it("names each changed field with its level, and listed or dropped rows", () => {
    const other: RowObservation = { ...kimiRow("high"), model: "moonshot/kimi-k2" };
    const changes = diffRuns(run([kimiRow("high"), other]), run([kimiRow("max")]));

    expect(changes.filter((change) => change.model === "moonshot/kimi-k3")).toEqual([
      {
        release: "2026.10.8",
        model: "moonshot/kimi-k3",
        level: "-",
        field: "model.thinkingLevelMap.high",
        before: "high",
        after: "max",
      },
      {
        release: "2026.10.8",
        model: "moonshot/kimi-k3",
        level: "high",
        field: "request.body.reasoning_effort",
        before: "high",
        after: "max",
      },
    ]);
    expect(
      changes.find((change) => change.model === "moonshot/kimi-k2" && change.field === "row"),
    ).toMatchObject({
      before: "listed",
      after: undefined,
    });
    expect(formatReport([{ release: "2026.10.8", label: "latest", changes }]).split("\n")).toEqual([
      `2026.10.8 (latest): ${changes.length} changed fields`,
      '  moonshot/kimi-k2  -  codex.default: "low" → (absent)',
      '  moonshot/kimi-k2  -  openclaw.default: "low" → (absent)',
      `  moonshot/kimi-k2  -  row: "listed" → (absent) (${changes.length - 2} fields)`,
      '  moonshot/kimi-k3  -  model.thinkingLevelMap.high: "high" → "max"',
      '  moonshot/kimi-k3  high  request.body.reasoning_effort: "high" → "max"',
    ]);
  });
});

describe("catalog compare released report", () => {
  const tempDirs = useAutoCleanupTempDirTracker(afterEach);

  it.each([
    {
      hasSelector: true,
      hasOrigin: true,
      hasNormalizer: true,
      hasProfile: true,
      savedLevel: "persistent",
      thinkingReader: "prepared",
    },
    {
      hasSelector: true,
      hasOrigin: false,
      hasNormalizer: true,
      hasProfile: false,
      savedLevel: "ultra",
      thinkingReader: "both",
    },
    {
      hasSelector: true,
      hasOrigin: true,
      hasNormalizer: false,
      hasProfile: true,
      savedLevel: "high",
      thinkingReader: "legacy",
    },
    {
      hasSelector: false,
      hasOrigin: false,
      hasNormalizer: false,
      hasProfile: false,
      savedLevel: "high",
      thinkingReader: "legacy",
    },
  ])(
    "keeps a removed $savedLevel preference distinct from a request (selector=$hasSelector, origin=$hasOrigin, thinking=$thinkingReader)",
    ({ hasSelector, hasOrigin, hasNormalizer, hasProfile, savedLevel, thinkingReader }) => {
      const hasPreparedThinking = thinkingReader !== "legacy";
      const hasLegacyThinking = thinkingReader !== "prepared";
      const root = fs.realpathSync(tempDirs.make("catalog-report-"));
      fs.writeFileSync(path.join(root, "npm"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
      const version = "2099.1.1";
      const dir = path.join(root, "openclaw-catalog-compare-released", version);
      const release = path.join(dir, "node_modules/openclaw");
      fs.mkdirSync(path.join(release, "dist/plugin-sdk"), { recursive: true });
      fs.writeFileSync(path.join(dir, ".installed"), '{"plugins":[],"omitted":[]}');
      fs.writeFileSync(
        path.join(release, "package.json"),
        JSON.stringify({ version, type: "module" }),
      );
      fs.writeFileSync(path.join(release, "dist/plugin-sdk/llm.js"), "export {}");
      fs.writeFileSync(
        path.join(release, "dist/fixture.mjs"),
        `
      "official-external-provider-catalog.json";
      let levels;
      function captureRuntimeConfigAsyncReader() { return async () => ({}); }
      async function refreshRemoteModelCatalog({ config }) {
        levels = (await (await fetch(config.models.catalogRefresh.url)).json()).levels;
        return { status: "updated", models: 1 };
      }
      function prepareRemoteModelCatalogStartupSnapshot() {}
      function ensurePluginRegistryLoaded() {}
      function loadManifestModelCatalog() {
        return [
          {provider:"fixture",id:"team/model",params:{canonicalModelId:"backing"},compat:{defaultThinkingLevel:levels.length === 1 ? "low" : "high"}},
          {provider:"fixture",id:"decision-only",inference:{chat:false},compat:{defaultThinkingLevel:levels.length === 1 ? "medium" : "low"}},
        ];
      }
      function hasProfileDefaultOrigin(compat) { return compat?.defaultThinkingLevel === "low" && levels.length === 1; }
      function resolveModelThinkingProfile() {}
      function resolveThinkingProfile() { return { levels: levels.map(id => ({ id })) }; }
      function resolveThinkingDefaultForModel() { return "low"; }
      function normalizeThinkLevel(level) {
        return level === "persistent" && ${savedLevel !== "persistent"} ? undefined : level;
      }
      function resolveProviderModelProfilePolicy({ provider }) { return { provider }; }
      function prepareProvisionalModelProfile({ provider, modelId, wireModelId, selectedModel, modelParams, runtime, policy }) {
        if (provider !== policy?.provider || modelId !== "team/model" || wireModelId !== selectedModel?.id ||
            modelParams?.canonicalModelId !== "backing" || runtime !== "openclaw") throw new Error("wrong profile route");
        return { preferred: levels.at(-1) };
      }
      function resolveThinkingSelectionForModel({ level, preparedModelProfile }) {
        if (level === undefined && preparedModelProfile) return { level: preparedModelProfile.preferred, supported: true };
        if (level && !normalizeThinkLevel(level)) throw new Error("unsupported preference probe");
        const supported = levels.includes(level);
        return { level: supported ? level : "low", supported };
      }
      function resolveModelAsync(provider) {
        return { model: { provider, id: "backing", compat: { defaultThinkingLevel: "medium" } } };
      }
      function prepareEmbeddedThinking(level, model) {
        if (model.provider !== "fixture" || model.id !== "backing") throw new Error("wrong thinking model");
        return { providerThinkingLevel: "provider:" + level, agentCoreThinkingLevel: level };
      }
      function mapThinkingLevelForProvider(level) {
        if (${hasPreparedThinking}) throw new Error("legacy provider mapping used");
        return level;
      }
      function mapThinkingLevel(level) {
        if (${hasPreparedThinking}) throw new Error("legacy core mapping used");
        return level;
      }
      function applyExtraParamsToAgent(agent, config, provider, model, unused, level) {
        if (${hasPreparedThinking} && !level.startsWith("provider:")) throw new Error("wrong provider thinking");
      }
      function registerProviderStreamForModel() {
        return (model, context, {reasoning}) => ({
          result: () => Promise.resolve({stopReason: "tested-" + reasoning}),
        });
      }
      export { captureRuntimeConfigAsyncReader, refreshRemoteModelCatalog,
        prepareRemoteModelCatalogStartupSnapshot, ensurePluginRegistryLoaded,
        loadManifestModelCatalog, resolveThinkingProfile, resolveThinkingDefaultForModel,
        ${hasSelector ? "resolveThinkingSelectionForModel as select," : ""}
        ${hasProfile ? "prepareProvisionalModelProfile as prepare, resolveProviderModelProfilePolicy as policy," : ""}
        ${hasNormalizer ? "normalizeThinkLevel as normalize," : ""}
        ${hasOrigin ? "hasProfileDefaultOrigin as origin," : ""}
        resolveModelAsync,
        ${hasPreparedThinking ? "prepareEmbeddedThinking as thinking," : ""}
        ${hasLegacyThinking ? "mapThinkingLevelForProvider, mapThinkingLevel," : ""}
        applyExtraParamsToAgent, registerProviderStreamForModel };
    `,
      );
      const baseline = path.join(root, "before.json");
      const candidate = path.join(root, "after.json");
      fs.writeFileSync(baseline, JSON.stringify({ levels: ["low", savedLevel] }));
      fs.writeFileSync(candidate, '{"levels":["low"]}');
      const result = spawnSync(
        process.execPath,
        [
          "scripts/catalog-compare-released.mts",
          "--baseline",
          baseline,
          "--candidate",
          candidate,
          "--releases",
          version,
          "--filter",
          "fixture",
          "--dump",
          root,
          "--json",
        ],
        {
          encoding: "utf8",
          env: {
            PATH: `${root}${path.delimiter}${process.env.PATH ?? ""}`,
            HOME: root,
            TMPDIR: root,
            TEMP: root,
            TMP: root,
          },
        },
      );
      expect(result.status, result.stderr).toBe(0);
      const dump = JSON.parse(
        fs.readFileSync(path.join(root, `${version}-candidate.json`), "utf8"),
      ) as ReleaseRun;
      const typed = dump.rows.find((row) => row.model === "fixture/decision-only");
      const chat = dump.rows.find((row) => row.model === "fixture/team/model");
      expect(chat?.runtimeModel).toMatchObject({
        id: "backing",
        compat: { defaultThinkingLevel: "medium" },
      });
      expect(chat?.profiles?.openclaw.catalogSelection).toBe(hasProfile ? "low" : undefined);
      expect(typed).toMatchObject({ requests: {}, catalogEntry: { inference: { chat: false } } });
      expect(typed).not.toHaveProperty("runtimeModel");
      expect(typed).not.toHaveProperty("source");
      expect(typed).not.toHaveProperty("profiles");
      const { releases } = JSON.parse(result.stdout) as {
        releases: Parameters<typeof formatReport>[0];
      };
      const [report] = releases;
      assert(report);
      expect(report).toMatchObject({
        rows: 2,
        unavailable: [
          ...(hasSelector ? [] : ["inherited thinking selection"]),
          ...(hasSelector && !hasNormalizer ? ["host-only thinking preferences"] : []),
          ...(hasSelector && hasProfile ? [] : ["prepared catalog selection"]),
          ...(hasOrigin ? [] : ["catalog default origin"]),
        ],
      });
      const model = "fixture/team/model";
      const changed = (field: string) =>
        report.changes.find((change) => change.level === savedLevel && change.field === field);
      expect(changed("request.outcome")).toMatchObject({ model, before: `tested-${savedLevel}` });
      expect(changed("request.outcome")).not.toHaveProperty("after");
      const declared = report.changes.filter((change) => change.model === "fixture/decision-only");
      expect(declared).toContainEqual(
        expect.objectContaining({ field: "catalog.default", before: "low", after: "medium" }),
      );
      expect(declared.every(({ field }) => field.startsWith("catalog."))).toBe(true);
      expect(
        report.changes.find(
          (change) => change.model === model && change.field === "catalog.default",
        ),
      ).toMatchObject({
        model,
        before: "high",
        after: "low",
      });
      const origin = report.changes.find((change) => change.field === "catalog.profileDefault");
      const selected = report.changes.find(
        (change) => change.field === "openclaw.catalogSelection",
      );
      if (hasProfile) {
        expect(selected).toMatchObject({ model, before: savedLevel, after: "low" });
        expect(report.changes.some((change) => change.field === "openclaw.default")).toBe(false);
      } else {
        expect(selected).toBeUndefined();
      }
      if (hasOrigin) {
        expect(origin).toMatchObject({ model, after: "low" });
        expect(origin).not.toHaveProperty("before");
      } else {
        expect(origin).toBeUndefined();
      }
      if (hasSelector) {
        expect(changed("openclaw.inherited.level")).toMatchObject({
          model,
          before: savedLevel,
          after: "low",
        });
        expect(changed("openclaw.inherited.supported")).toMatchObject({
          before: true,
          after: false,
        });
        expect(formatReport(releases)).toContain(
          `${savedLevel}  openclaw.inherited.level: "${savedLevel}" → "low"`,
        );
      } else {
        expect(changed("openclaw.inherited.level")).toBeUndefined();
        expect(formatReport(releases)).toContain(
          "does not expose the inherited thinking selection",
        );
      }
    },
  );
});

const FAKE_NPM = `#!/bin/sh
case "$1" in
  install)
    for spec in "$@"; do
      case "$spec" in openclaw@*)
        mkdir -p node_modules/openclaw/dist
        echo '"official-external-provider-catalog.json" "npmSpec": "@openclaw/foo-provider"' > node_modules/openclaw/dist/listing.mjs
      ;; esac
    done ;;
  view)
    echo "npm error code ETIMEDOUT" >&2
    exit 1 ;;
esac
`;

describe("catalog compare released install cache", () => {
  it.each([
    ["no cached install", false],
    ["a stale marker that misses a listed provider", true],
  ])("fails setup on a non-404 provider lookup with %s", (_name, seedStaleMarker) => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "catalog-compare-test-")));
    try {
      const bin = path.join(root, "bin");
      const tmp = path.join(root, "tmp");
      fs.mkdirSync(bin);
      fs.mkdirSync(tmp);
      fs.writeFileSync(path.join(bin, "npm"), FAKE_NPM, { mode: 0o755 });
      const bundle = path.join(root, "bundle.json");
      fs.writeFileSync(bundle, "{}");
      const release = path.join(tmp, "openclaw-catalog-compare-released/2099.1.1");
      if (seedStaleMarker) {
        fs.mkdirSync(path.join(release, "node_modules/openclaw/dist"), { recursive: true });
        fs.writeFileSync(
          path.join(release, "node_modules/openclaw/dist/listing.mjs"),
          '"official-external-provider-catalog.json" "npmSpec": "@openclaw/foo-provider"',
        );
        fs.writeFileSync(
          path.join(release, ".installed"),
          JSON.stringify({ plugins: [], omitted: [] }),
        );
      }

      const result = spawnSync(
        process.execPath,
        [
          "scripts/catalog-compare-released.mts",
          "--candidate",
          bundle,
          "--baseline",
          bundle,
          "--releases",
          "2099.1.1",
        ],
        {
          encoding: "utf8",
          env: {
            PATH: `${bin}:${process.env.PATH ?? ""}`,
            HOME: root,
            OPENCLAW_HOME: root,
            OPENCLAW_STATE_DIR: path.join(root, "state"),
            TMPDIR: tmp,
          },
        },
      );

      expect(result.status).not.toBe(0);
      expect(result.stderr).toContain("npm view @openclaw/foo-provider@2099.1.1 failed");
      expect(fs.existsSync(path.join(release, ".installed"))).toBe(false);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("catalog compare released publish gate", () => {
  const updated = (models: number) => ({ status: "updated", models });
  const verdict = (candidate: [number, object], baseline?: [number, object], allowRowLoss = 0) =>
    releasedReaderVerdict({
      feed: "v2",
      release: "2026.11.5-beta.1",
      candidate: { emitted: candidate[0], refresh: candidate[1] },
      ...(baseline ? { baseline: { emitted: baseline[0], refresh: baseline[1] } } : {}),
      allowRowLoss,
    }).failure;

  it.each([
    [
      "a dropped published row",
      verdict([1244, updated(1243)], [1244, updated(1244)]),
      "release dropped 1 of 1244 published rows (allowed 0)",
    ],
    [
      "a loss the last published file already had",
      verdict([1262, updated(1261)], [1261, updated(1260)]),
      undefined,
    ],
    ["an allowed new loss", verdict([1262, updated(1260)], [1261, updated(1260)], 1), undefined],
    [
      "a loss next to a rejected baseline",
      verdict([1262, updated(1261)], [1261, { status: "error" }]),
      "release dropped 1 of 1262",
    ],
    ["a rejection", verdict([1244, { status: "error", error: "bad\n  key" }]), "error: bad key"],
  ])("judges %s", (_name, failure, expected) => {
    if (expected === undefined) {
      expect(failure).toBeUndefined();
    } else {
      expect(failure).toContain(expected);
    }
  });

  it("counts rows and finds wire readers by the source names main declares", () => {
    expect(catalogRowCount({ providers: { a: { models: [{}, {}] }, b: { models: [{}] } } })).toBe(
      3,
    );
    expect(catalogRowCount({ schemaVersion: 3, models: [{}, {}] })).toBe(2);
    const source = fs.readFileSync(
      "packages/model-catalog-core/src/remote-catalog-bundle.ts",
      "utf8",
    );
    expect(releasedSchemaVersions([source])).toEqual(new Set([1, 2, 3]));
  });
});

describe("catalog compare released --check", () => {
  function runCheck(schemaVersion: number, args: string[]) {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "catalog-check-test-")));
    const bin = path.join(root, "bin");
    fs.mkdirSync(bin);
    fs.mkdirSync(path.join(root, "tmp"));
    fs.writeFileSync(
      path.join(bin, "npm"),
      `#!/bin/sh
[ "$1" = install ] && mkdir -p node_modules/openclaw/dist && echo '"official-external-provider-catalog.json" function validateAndSanitizeRemoteModelCatalogBundleV2(' > node_modules/openclaw/dist/listing.mjs && echo '{"version":"2099.1.1"}' > node_modules/openclaw/package.json
exit 0
`,
      { mode: 0o755 },
    );
    const bundle = path.join(root, "bundle.json");
    fs.writeFileSync(bundle, JSON.stringify({ schemaVersion, providers: {}, models: [{}] }));
    const result = spawnSync(
      process.execPath,
      ["scripts/catalog-compare-released.mts", "--check", "--candidate", bundle, ...args],
      {
        encoding: "utf8",
        env: {
          PATH: `${bin}:${process.env.PATH ?? ""}`,
          HOME: root,
          OPENCLAW_HOME: root,
          OPENCLAW_STATE_DIR: path.join(root, "state"),
          TMPDIR: path.join(root, "tmp"),
        },
      },
    );
    fs.rmSync(root, { recursive: true, force: true });
    return result;
  }

  const V3_READER = "function validateAndSanitizeRemoteModelCatalogBundleV3(e){return e}";
  const MINIFIED_CHUNK = `const t=1;${V3_READER}async function refreshRemoteModelCatalog(e){return{status:\`updated\`,models:1}}function captureRuntimeConfigAsyncReader(){return async()=>({})}export{refreshRemoteModelCatalog as n,captureRuntimeConfigAsyncReader as r,t};`;
  const CONFIG_ENTRY = "export function captureRuntimeConfigAsyncReader(){return async()=>({})}";
  const BROKER_SOCKET_REFRESH = `import fs from "node:fs"; import net from "node:net";
export async function refreshRemoteModelCatalog() {
  const dir = fs.mkdtempSync("/tmp/oc-br-");
  const endpoint = dir + "/resource.sock";
  const broker = net.createServer((socket) => socket.on("data", (data) => socket.end("echo " + data)));
  await new Promise((resolve) => broker.listen(endpoint, resolve));
  const reply = await new Promise((resolve, reject) => {
    let text = "";
    net.connect(endpoint).on("data", (chunk) => (text += chunk)).on("end", () => resolve(text)).on("error", reject).end("ping");
  });
  broker.close();
  fs.rmSync(dir, { recursive: true });
  if (reply !== "echo ping") throw new Error("broker socket reply: " + reply);
  return { status: "updated", models: 1 };
}`;
  const REGISTRY_ERROR_REFRESH = `export async function refreshRemoteModelCatalog() {
  const plugins = Array.from({ length: 40 }, (_, index) => ({ id: "plugin-" + index, status: "error", error: "AggregateError: Native resource creation cleanup failed" }));
  throw Object.assign(new Error("plugin load failed", { cause: new Error("first real error") }), { registry: { plugins } });
}`;
  it.each([
    ["runs a whitespace-minified release's refresh", { "chunk-a1.mjs": MINIFIED_CHUNK }, undefined],
    [
      "runs the refresh from its stable entry",
      {
        "chunk-a1.mjs": V3_READER,
        "model-catalog/remote-refresh.js":
          "export async function refreshRemoteModelCatalog(){return{status:'updated',models:1}}",
        "config/config.js": CONFIG_ENTRY,
      },
      undefined,
    ],
    [
      "lets the release reach its own native resource broker socket",
      {
        "chunk-a1.mjs": V3_READER,
        "model-catalog/remote-refresh.js": BROKER_SOCKET_REFRESH,
        "config/config.js": CONFIG_ENTRY,
      },
      undefined,
    ],
    [
      "reports a reader failure by its message and causes, not its properties",
      {
        "chunk-a1.mjs": V3_READER,
        "model-catalog/remote-refresh.js": REGISTRY_ERROR_REFRESH,
        "config/config.js": CONFIG_ENTRY,
      },
      /Error: plugin load failed\n[\s\S]*\[cause\] Error: first real error/,
    ],
    [
      "fails a v3 reader whose stable entry lost the refresh",
      { "chunk-a1.mjs": MINIFIED_CHUNK, "model-catalog/remote-refresh.js": "export {}" },
      "remote-refresh.js does not export refreshRemoteModelCatalog",
    ],
    [
      "fails a v3 reader without a runnable refresh",
      { "chunk-a1.mjs": V3_READER },
      "released reader entry point not found",
    ],
  ])("%s", (_name, files: Record<string, string>, expectedError) => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "catalog-reader-test-")));
    try {
      const release = path.join(root, "release");
      for (const [file, source] of Object.entries({
        "package.json": '{"version":"2099.1.1"}',
        "dist/listing.mjs": '"official-external-provider-catalog.json"',
        "dist/plugin-sdk/llm.js": "export function streamSimple(){}",
        ...Object.fromEntries(Object.entries(files).map(([name, text]) => [`dist/${name}`, text])),
      })) {
        fs.mkdirSync(path.dirname(path.join(release, file)), { recursive: true });
        fs.writeFileSync(path.join(release, file), source);
      }
      const bin = path.join(root, "bin");
      fs.mkdirSync(bin);
      fs.mkdirSync(path.join(root, "tmp"));
      fs.writeFileSync(
        path.join(bin, "npm"),
        `#!/bin/sh\n[ "$1" = install ] && mkdir -p node_modules/openclaw && cp -R '${release}/.' node_modules/openclaw/\nexit 0\n`,
        { mode: 0o755 },
      );
      const bundle = path.join(root, "bundle.json");
      fs.writeFileSync(bundle, JSON.stringify({ schemaVersion: 3, models: [{}] }));
      const result = spawnSync(
        process.execPath,
        [
          "scripts/catalog-compare-released.mts",
          "--check",
          "--candidate",
          bundle,
          "--releases",
          "2099.1.1",
        ],
        {
          encoding: "utf8",
          env: {
            PATH: `${bin}:${process.env.PATH ?? ""}`,
            HOME: root,
            OPENCLAW_HOME: root,
            OPENCLAW_STATE_DIR: path.join(root, "state"),
            TMPDIR: path.join(root, "tmp"),
          },
        },
      );
      if (expectedError) {
        expect(result.status).not.toBe(0);
        expect(result.stderr).toMatch(expectedError);
      } else {
        expect(result.status, result.stderr).toBe(0);
        expect(result.stdout.trim()).toBe("v3 on openclaw@2099.1.1: updated, 1/1 rows");
      }
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("skips releases without a reader for the candidate's wire version, by name", () => {
    const result = runCheck(3, ["--releases", "2099.1.1"]);
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout.trim().split("\n")).toEqual([
      "v3 on openclaw@2099.1.1: no v3 reader, skipped",
      "v3: no checked release reads v3 yet",
    ]);
  });

  it.each([
    ["keeps the release when a plugin peer wants a newer openclaw", "", undefined],
    ["fails setup when npm installs another openclaw anyway", "always", "openclaw@2099.2.0"],
  ])("%s", (_name, swap, expectedError) => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "catalog-peer-test-")));
    try {
      const bin = path.join(root, "bin");
      fs.mkdirSync(bin);
      fs.mkdirSync(path.join(root, "tmp"));
      fs.writeFileSync(
        path.join(bin, "npm"),
        `#!/bin/sh
[ "$1" = view ] && { echo 2099.1.1; exit 0; }
manifest() { mkdir -p "node_modules/$1"; echo "{\\"version\\":\\"$2\\"}" > "node_modules/$1/package.json"; }
case "$*" in
*openclaw@2099.1.1*)
  manifest openclaw 2099.1.1
  mkdir -p node_modules/openclaw/dist
  echo '"official-external-provider-catalog.json" "npmSpec": "@openclaw/foo-provider"' > node_modules/openclaw/dist/listing.mjs ;;
*@openclaw/foo-provider@2099.1.1*)
  manifest @openclaw/foo-provider 2099.1.1
  case "$*" in *--legacy-peer-deps*) [ "${swap}" = always ] && manifest openclaw 2099.2.0 ;; *) manifest openclaw 2099.2.0 ;; esac ;;
esac
exit 0
`,
        { mode: 0o755 },
      );
      const bundle = path.join(root, "bundle.json");
      fs.writeFileSync(bundle, JSON.stringify({ schemaVersion: 3, models: [{}] }));
      const result = spawnSync(
        process.execPath,
        [
          "scripts/catalog-compare-released.mts",
          "--check",
          "--candidate",
          bundle,
          "--releases",
          "2099.1.1",
        ],
        {
          encoding: "utf8",
          env: {
            PATH: `${bin}:${process.env.PATH ?? ""}`,
            HOME: root,
            OPENCLAW_HOME: root,
            OPENCLAW_STATE_DIR: path.join(root, "state"),
            TMPDIR: path.join(root, "tmp"),
          },
        },
      );
      const installed = path.join(
        root,
        "tmp/openclaw-catalog-compare-released/2099.1.1/node_modules/openclaw/package.json",
      );
      if (expectedError) {
        expect(result.status).not.toBe(0);
        expect(result.stderr).toContain(`npm installed ${expectedError}`);
      } else {
        expect(result.status, result.stderr).toBe(0);
        expect(JSON.parse(fs.readFileSync(installed, "utf8")).version).toBe("2099.1.1");
      }
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
