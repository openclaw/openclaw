import fs from "node:fs";
import { expect, it } from "vitest";
import {
  listUpdateCompatibilityChunkPaths,
  recordUpdateCompatibilityRelease,
  writeUpdateCompatibilityChunks,
} from "../../scripts/lib/update-compat-chunks.mts";
import { UPDATE_COMPATIBILITY_CHUNK_HEADER } from "../../scripts/lib/update-compat-contract.mjs";
import { fixtureFiles } from "./script-fixture-files.test-support.js";
import { createScriptTestHarness } from "./test-helpers.js";

const { createTempDir } = createScriptTestHarness();

it("omits status-only facades while preserving shared update exports and native files", async () => {
  const root = createTempDir("update-compat-status-");
  const files = fixtureFiles(root);
  const { write, load, file } = fixtureFiles(files.file("dist"));
  files.json("package.json", { name: "openclaw", version: "2026.12.13", type: "module" });
  files.json("dist/build-info.json", {
    version: "2026.12.13",
    buildId: "fixture",
    commit: "0".repeat(40),
  });
  const statusPath = "status-only-AAAAAAAA.mjs";
  const sharedPath = "shared-BBBBBBBB.mjs";
  const nativePath = "native-CCCCCCCC.mjs";
  const statusSource = "src/infra/status-only.ts";
  const sharedSource = "src/infra/shared-update.ts";
  const statusCode = [
    "//#region " + statusSource,
    'export function readStatus() { return "status"; }',
  ].join("\n");
  const sharedCode = [
    "//#region " + sharedSource,
    'export function apply() { return "updated"; }',
    'export function inspect() { return "inspection"; }',
  ].join("\n");
  const nativeCode = "export const native = true;";
  write(statusPath, statusCode);
  write(sharedPath, sharedCode);
  write(nativePath, nativeCode);
  write(
    "entry.mjs",
    [
      "//#region src/cli/update-cli/status.ts",
      'export async function status() { return (await import("./' +
        statusPath +
        '")).readStatus(); }',
      "//#region src/cli/update-cli/status-recovery.ts",
      'export async function recoveryStatus() { return (await import("./' +
        sharedPath +
        '")).inspect(); }',
      "//#region src/cli/update-cli/update-command.ts",
      'export async function update() { return (await import("./' + sharedPath + '")).apply(); }',
    ].join("\n"),
  );
  const recorded = recordUpdateCompatibilityRelease({
    packageDir: root,
    integrity: "sha512-" + Buffer.alloc(64).toString("base64"),
  });
  expect(recorded.chunks.map((chunk) => chunk.path)).toEqual([sharedPath]);
  expect(recorded.chunks[0]?.exports.map((entry) => entry.exported)).toEqual(["apply"]);
  const [shared] = recorded.chunks;
  if (!shared) {
    throw new Error("Missing mutating import");
  }
  shared.imports.push({
    importer: "entry.mjs",
    owner: "src/cli/update-cli/status-recovery.ts",
    exports: ["inspect"],
  });
  shared.exports.push({
    exported: "inspect",
    origin: { module: sharedSource, symbol: "inspect" },
  });
  for (const entry of [
    { path: statusPath, exported: "readStatus", module: statusSource },
    { path: nativePath, exported: "native", module: "src/infra/native.ts" },
  ]) {
    recorded.chunks.push({
      path: entry.path,
      imports: [
        { importer: "entry.mjs", owner: "src/cli/update-cli/status.ts", exports: [entry.exported] },
      ],
      exports: [
        { exported: entry.exported, origin: { module: entry.module, symbol: entry.exported } },
      ],
    });
  }
  const inventory = {
    schemaVersion: 1 as const,
    releases: [
      {
        ...recorded,
        version: "2026.12.12",
        chunks: [
          {
            ...shared,
            imports: [
              {
                importer: "entry.mjs",
                owner: "src/cli/update-cli/status.ts",
                exports: ["apply", "inspect"],
              },
            ],
          },
        ],
      },
      recorded,
    ],
  };
  const { update } = await load("entry.mjs");
  fs.unlinkSync(file(sharedPath));
  write(statusPath, UPDATE_COMPATIBILITY_CHUNK_HEADER + "\n" + "export {};" + "\n");
  write("current.mjs", statusCode + "\n" + sharedCode + "\n");
  expect(listUpdateCompatibilityChunkPaths(inventory)).toEqual([sharedPath]);
  writeUpdateCompatibilityChunks({ distDir: files.file("dist"), sourceDir: root, inventory });
  expect(fs.existsSync(file(statusPath))).toBe(false);
  expect(fs.readFileSync(file(nativePath), "utf8")).toBe(nativeCode);
  expect(await update()).toBe("updated");
  expect(Object.keys(await load(sharedPath))).toEqual(["apply"]);
});

it("keeps the 10.1 updater's pending cleanup ahead of shared-state shutdown after replacement", async () => {
  const root = createTempDir("update-compat-cleanup-");
  const files = fixtureFiles(root);
  const { write, load, file } = fixtureFiles(files.file("dist"));
  files.json("package.json", { name: "openclaw", version: "2026.10.1", type: "module" });
  files.json("dist/build-info.json", {
    version: "2026.10.1",
    buildId: "fixture",
    commit: "0".repeat(40),
  });
  write("observe.mjs", "export const entered = Promise.withResolvers();");
  write(
    "runtime-cleanup-Dowg583v.mjs",
    `
    import { entered } from "./observe.mjs";
//#region src/cli/runtime-cleanup.ts
    const pending = new Set();
    export function retain(operation) { pending.add(operation); }
    async function runCliDisposerAfterPending(name, dispose) {
      entered.resolve();
      await Promise.all(pending);
      await dispose();
    }
    export { runCliDisposerAfterPending as i };
  `,
  );
  write(
    "runtime-cleanup-DlrF_x2c.mjs",
    'export { i as runCliDisposerAfterPending } from "./runtime-cleanup-Dowg583v.mjs";',
  );
  write(
    "scope.mjs",
    `
//#region src/cli/runtime-cleanup-scope.ts
    export async function command(run, close) {
      try { return await run(); }
      finally {
        const { runCliDisposerAfterPending } = await import("./runtime-cleanup-DlrF_x2c.mjs");
        await runCliDisposerAfterPending("shared-state", close);
      }
    }
  `,
  );
  const inventory = {
    schemaVersion: 1 as const,
    releases: [
      recordUpdateCompatibilityRelease({
        packageDir: root,
        integrity: `sha512-${Buffer.alloc(64).toString("base64")}`,
      }),
    ],
  };
  const { retain } = await load("runtime-cleanup-Dowg583v.mjs");
  const { command } = await load("scope.mjs");
  const { entered } = await load("observe.mjs");
  const pending = Promise.withResolvers<void>();
  const events: string[] = [];
  retain(
    pending.promise.then(() => {
      events.push("disposed");
    }),
  );
  const updating = command(
    async () => {
      for (const name of ["runtime-cleanup-Dowg583v.mjs", "runtime-cleanup-DlrF_x2c.mjs"]) {
        fs.unlinkSync(file(name));
      }
      write(
        "current.mjs",
        `
      import { entered } from "./observe.mjs";
//#region src/cli/runtime-cleanup.ts
      async function runCliDisposerAfterPending(name, dispose) {
        entered.resolve();
        await dispose();
      }
      export { runCliDisposerAfterPending as cleanup };
    `,
      );
      writeUpdateCompatibilityChunks({ distDir: files.file("dist"), sourceDir: root, inventory });
      return "updated";
    },
    async () => {
      events.push("closed");
    },
  );
  try {
    await Promise.race([entered.promise, updating]);
    expect(events).toEqual([]);
    pending.resolve();
    expect(await updating).toBe("updated");
    expect(events).toEqual(["disposed", "closed"]);
    expect(listUpdateCompatibilityChunkPaths(inventory)).toContain("runtime-cleanup-Dowg583v.mjs");
  } finally {
    pending.resolve();
    await updating;
  }
});
