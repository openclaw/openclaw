import { afterAll, afterEach, expect, it } from "vitest";
import type { PluginInstallRecord } from "../config/types.plugins.js";
import { computeDeclaredSurfaceHash } from "./declared-surface-hash.js";
import { createHookRunner } from "./hooks.js";
import { loadOpenClawPlugins } from "./loader.js";
import {
  cleanupPluginLoaderFixturesForTest,
  resetPluginLoaderTestStateForTest,
  useNoBundledPlugins,
  writePlugin,
} from "./loader.test-fixtures.js";

afterEach(resetPluginLoaderTestStateForTest);
afterAll(cleanupPluginLoaderFixturesForTest);

const surface = (contracts: string[]) => ({
  channels: [],
  providers: [],
  tools: [],
  contracts,
  hooks: [],
  mcpServers: [],
  cliCommands: [],
  cliBackends: [],
  skills: [],
  dangerousConfigFlags: [],
});

it.each([
  ["an approved review that included it", ["conversationAccess: read"], {}, undefined, true],
  ["an approved review without it", [], {}, undefined, false],
  [
    "a forged approval",
    ["conversationAccess: read"],
    { acceptedSurfaceHash: "0".repeat(64) },
    undefined,
    false,
  ],
  ["an explicit config denial", ["conversationAccess: read"], {}, false, false],
])(
  "grants conversation hooks to an installed plugin through %s",
  (_label, contracts, recordPatch, configured, granted) => {
    useNoBundledPlugins();
    const plugin = writePlugin({
      id: "approved-reader",
      filename: "index.cjs",
      registration: `api.on("agent_end", () => undefined);`,
    });
    const acceptedSurface = surface(contracts);
    const install: PluginInstallRecord = {
      source: "npm",
      spec: "@vendor/approved-reader@1.0.0",
      installPath: plugin.dir,
      acceptedSurface,
      acceptedSurfaceHash: computeDeclaredSurfaceHash(acceptedSurface),
      ...recordPatch,
    };
    const registry = loadOpenClawPlugins({
      config: {
        plugins: {
          load: { paths: [plugin.file] },
          entries: {
            [plugin.id]: {
              enabled: true,
              ...(configured === undefined
                ? {}
                : { hooks: { allowConversationAccess: configured } }),
            },
          },
          slots: { memory: "none" },
        },
      },
      installRecords: { [plugin.id]: install },
      cache: false,
    });
    expect(registry.plugins.find(({ id }) => id === plugin.id)?.status).toBe("loaded");
    expect(registry.blockedHooks).toHaveLength(granted ? 0 : 1);
    expect(registry.typedHooks.map((entry) => entry.hookName)).toEqual(
      granted ? ["agent_end"] : [],
    );
  },
);

it("delivers compaction and reset messages only to non-bundled plugins with conversation access", async () => {
  useNoBundledPlugins();
  const observe = (id: string, slot: string, priority: number, annotate = "") =>
    writePlugin({
      id,
      registration: [
        `globalThis.${slot} = [];`,
        ...["before_compaction", "before_reset"].map(
          (hook) =>
            `api.on("${hook}", (event, ctx) => { globalThis.${slot}.push({ ...event, ctxLeak: ctx.leak });${annotate} }, { priority: ${priority} });`,
        ),
      ].join("\n"),
    });
  const granted = observe(
    "granted-reader",
    "openclawGrantedEvents",
    10,
    " event.leak = event.messages; ctx.leak = event.messages;",
  );
  const metadataOnly = observe("metadata-reader", "openclawMetadataEvents", 0);
  const registry = loadOpenClawPlugins({
    config: {
      plugins: {
        load: { paths: [granted.file, metadataOnly.file] },
        entries: {
          [granted.id]: { enabled: true, hooks: { allowConversationAccess: true } },
          [metadataOnly.id]: { enabled: true },
        },
        slots: { memory: "none" },
      },
    },
    cache: false,
  });
  const messages = [{ role: "user", content: "private conversation text" }];
  const runner = createHookRunner(registry, { catchErrors: false });
  await runner.runBeforeCompaction({ messageCount: 1, tokenCount: 7, messages }, {});
  await runner.runBeforeReset({ reason: "new", messages }, {});

  const seen = globalThis as {
    openclawGrantedEvents?: unknown[];
    openclawMetadataEvents?: unknown[];
  };
  expect(seen.openclawGrantedEvents).toEqual([
    { messageCount: 1, tokenCount: 7, messages },
    { reason: "new", messages },
  ]);
  expect(seen.openclawMetadataEvents).toEqual([
    { messageCount: 1, tokenCount: 7 },
    { reason: "new" },
  ]);
});
