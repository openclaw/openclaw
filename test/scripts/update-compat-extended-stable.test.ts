import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { expect, it } from "vitest";
import {
  recordUpdateCompatibilityRelease,
  writeUpdateCompatibilityChunks,
} from "../../scripts/lib/update-compat-chunks.mts";
import { fixtureFiles } from "./script-fixture-files.test-support.js";
import { createScriptTestHarness } from "./test-helpers.js";
import {
  previousReleaseInventory,
  writeUpdateCompatibilityBuildFixture,
} from "./update-compat-chunks.test-support.js";

const { createTempDir } = createScriptTestHarness();
const deferredOwner = "src/infra/deferred-plugin-migrations.ts";

it("resolves the published lease dispatch through its extracted operation owner", async () => {
  const release = previousReleaseInventory.releases.find(({ version }) => version === "2026.9.36")!;
  const chunk = release.chunks.find(({ exports }) =>
    exports.some(({ origin }) => origin.symbol === "runWithOpenClawStateLeaseWorker"),
  )!;
  const root = createTempDir("update-compat-lease-operation-");
  fs.writeFileSync(path.join(root, "package.json"), '{"type":"module"}');
  const owner = "src/state/openclaw-state-lease-worker-operation.ts";
  const previous = "src/state/openclaw-state-lease-worker-storage.ts";
  for (const file of [owner, previous]) {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.copyFileSync(new URL("../../" + file, import.meta.url), path.join(root, file));
  }
  fs.mkdirSync(path.join(root, "dist"));
  fs.writeFileSync(
    path.join(root, "dist/current-lease.mjs"),
    `//#region ${owner}
export function runWithOpenClawStateLeaseWorker() { return "current lease owner"; }
`,
  );
  writeUpdateCompatibilityChunks({
    distDir: path.join(root, "dist"),
    sourceDir: root,
    inventory: { schemaVersion: 1, releases: [{ ...release, chunks: [chunk] }] },
  });
  const legacy = await import(pathToFileURL(path.join(root, "dist", chunk.path)).href);
  expect(legacy.runWithOpenClawStateLeaseWorker()).toBe("current lease owner");
});

it("bridges the published 2026.9.36 deferred-migration import after package replacement", async () => {
  const release = previousReleaseInventory.releases.find(({ version }) => version === "2026.9.36");
  const chunk = release?.chunks.find(
    ({ path: file }) => file === "openclaw-state-worker-store-BZtiP8dt.mjs",
  );
  expect(
    chunk,
    "the shipped updater imports this old hash after activating its target",
  ).toBeDefined();
  if (!chunk) {
    throw new Error("Missing published 2026.9.36 state-worker compatibility chunk");
  }
  expect(chunk.imports).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ owner: "src/infra/deferred-plugin-migrations.ts" }),
    ]),
  );
  const root = createTempDir("update-compat-extended-stable-");
  fs.writeFileSync(path.join(root, "package.json"), '{"type":"module"}');
  writeUpdateCompatibilityBuildFixture(root);
  writeUpdateCompatibilityChunks({
    distDir: path.join(root, "dist"),
    sourceDir: root,
    inventory: previousReleaseInventory,
  });
  const legacy = await import(pathToFileURL(path.join(root, "dist", chunk.path)).href);
  for (const { exported, origin } of chunk.exports) {
    expect(legacy[exported]()).toBe(origin.symbol);
  }
});

it.each([
  "discarded",
  "also consumed",
  "assigned",
  "destructured",
  "returned",
  "optional",
  "other function",
  "other owner",
  "other importer",
  "other worker",
  "other origin",
  "other integrity",
  "other build",
])("bounds the historical worker preload correction: %s", (variant) => {
  const release = previousReleaseInventory.releases.find(({ version }) => version === "2026.10.5")!;
  const f = fixtureFiles(createTempDir("update-compat-preload-"));
  f.json("package.json", { name: "openclaw", version: release.version });
  f.json("dist/build-info.json", {
    version: release.version,
    buildId: variant === "other build" ? "fixture" : release.buildId,
    commit: release.commit,
  });
  const worker =
    variant === "other worker"
      ? "openclaw-state-worker-store-abcdefgh.mjs"
      : "openclaw-state-worker-store-DyxE_4hz.mjs";
  const importer =
    variant === "other importer"
      ? "deferred-plugin-migrations-abcdefgh.mjs"
      : "deferred-plugin-migrations-oPAOg6Gs.mjs";
  const owner = variant === "other owner" ? "src/daemon/other.ts" : deferredOwner;
  const origin =
    variant === "other origin" ? "src/state/other.ts" : "src/state/openclaw-state-worker-store.ts";
  const fn = variant === "other function" ? "other" : "prepareDeferredPluginMigrationRuntime";
  const prefix: Record<string, string> = {
    assigned: "const result = ",
    destructured: "const [{ prepareOpenClawStateWorkerRuntime }] = ",
    returned: "return ",
  };
  f.write(
    `dist/${importer}`,
    [
      `//#region ${owner}`,
      `async function ${fn}() {`,
      `\t${prefix[variant] ?? ""}await Promise.all${variant === "optional" ? "?." : ""}([`,
      `\t\timport("./${worker}"),`,
      '\t\timport("./plugin-lifecycle-lease-C4cgpNrr.mjs"),',
      "\t\tprepareOpenClawStateLeaseWorkerRuntime()",
      "\t]);",
      variant === "also consumed"
        ? `const { prepareOpenClawStateWorkerRuntime } = await import("./${worker}");`
        : "",
      "}",
    ].join("\n"),
  );
  f.write(
    "dist/plugin-lifecycle-lease-C4cgpNrr.mjs",
    "//#region src/plugins/lease.ts\nexport function lease() {}\n",
  );
  const retained = ["runOpenClawStateWorkerOperation", "unrelated"];
  const retired = [
    "inspectOpenClawStateDatabase",
    "inspectOpenClawStateDatabaseGeneration",
    "prepareOpenClawStateWorkerRuntime",
  ];
  const all = [...retained, ...retired].toSorted();
  f.write(
    `dist/${worker}`,
    [`//#region ${origin}`, ...all.map((name) => `export function ${name}() {}`)].join("\n"),
  );
  const recorded = recordUpdateCompatibilityRelease({
    packageDir: f.root,
    integrity: variant === "other integrity" ? "sha512-fixture" : release.integrity,
  });
  const chunk = recorded.chunks.find((entry) => entry.path === worker);
  const warmup = variant === "discarded" || variant === "also consumed" ? retained : all;
  const requests =
    variant === "also consumed" ? [warmup, ["prepareOpenClawStateWorkerRuntime"]] : [warmup];
  expect(chunk?.imports.map((entry) => entry.exports)).toEqual(requests);
  expect(chunk?.exports).toEqual(
    requests
      .flat()
      .toSorted()
      .map((exported) => ({ exported, origin: { module: origin, symbol: exported } })),
  );
});
