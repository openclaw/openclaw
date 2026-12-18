import { execFileSync } from "node:child_process";
import * as childProcess from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { main } from "../../scripts/check-database-workers.mts";
import { inventory, loadInventorySources } from "../../scripts/database-worker-inventory.mjs";
import { useAutoCleanupTempDirTracker } from "../helpers/temp-dir.js";
import { fixtureFiles } from "./script-fixture-files.test-support.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);
afterEach(() => vi.restoreAllMocks());
vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  return {
    ...actual,
    spawnSync: vi.fn(actual.spawnSync),
  };
});

it.each([
  ["session-cold-storage-chunks.ts", "readSessionColdChunks", "executeSqliteQuerySync"],
  [
    "session-cold-storage-chunks.ts",
    "iterateSessionColdRecords",
    "executeSqliteQueryTakeFirstSync",
  ],
  [
    "session-cold-storage-prepare.ts",
    "prepareSessionColdArchiveInWorker",
    "withOpenClawAgentDatabaseReadOnly",
  ],
  [
    "session-cold-storage-prepare.ts",
    "prepareSessionColdBatchInWorker",
    "withOpenClawAgentDatabaseReadOnly",
  ],
])(
  "proves the cold-storage kernel %s:%s only through reviewed entries",
  (file, operation, primitive) => {
    const relative = `src/config/sessions/${file}`;
    const worker =
      operation === "readSessionColdChunks"
        ? "session-cold-storage-read.worker.ts"
        : operation === "iterateSessionColdRecords"
          ? "session-transcript-hydration.worker.ts"
          : "session-accessor.sqlite-archive.worker.ts";
    const sources = new Map([
      [relative, `export function ${operation}() { return ${primitive}(query); }`],
      [
        `src/config/sessions/${worker}`,
        `export async function dispatchColdPreparation() {
          const { ${operation} } = await import('./${file.replace(/\.ts$/, ".js")}');
          return scope.run(options, () => ${operation}());
        }`,
      ],
    ]);
    const tiers = () => inventory(process.cwd(), sources).map(({ tier }) => tier);
    expect(tiers()).toEqual(["W"]);
    sources.set(
      "scripts/perf/session-cold-selection.ts",
      `(await import('../../src/config/sessions/${file.replace(/\.ts$/, ".js")}')).${operation}();`,
    );
    expect(tiers()).toEqual(["T3"]);
    sources.delete("scripts/perf/session-cold-selection.ts");
    sources.set(
      "scripts/perf/session-cold-writer.mjs",
      `(await import('../../src/config/sessions/${file.replace(/\.ts$/, ".js")}')).${operation}();`,
    );
    expect(tiers()).toEqual(["T3"]);
    sources.set(
      "src/plugin-sdk/runtime.ts",
      `import { ${operation} } from '../config/sessions/${file.replace(/\.ts$/, ".js")}';
     export function runtime() { return ${operation}(); }`,
    );
    expect(tiers()).toEqual(["T1"]);
  },
);

it("preserves worker ownership through the synchronous agent read scope", () => {
  const sources = new Map([
    [
      "src/state/openclaw-agent-db-readonly.ts",
      "export function withOpenClawAgentDatabaseReadOnly(operation) { return operation(database); }",
    ],
    [
      "src/config/sessions/session-cold-storage-prepare.ts",
      `import { withOpenClawAgentDatabaseReadOnly } from '../../state/openclaw-agent-db-readonly.js';
       export function prepareSessionColdBatchInWorker() {
         return withOpenClawAgentDatabaseReadOnly(() => executeSqliteQuerySync(query), options);
       }`,
    ],
    [
      "src/config/sessions/session-accessor.sqlite-archive.worker.ts",
      `import { prepareSessionColdBatchInWorker } from './session-cold-storage-prepare.js';
       prepareSessionColdBatchInWorker();`,
    ],
  ]);
  const tiers = () => inventory(process.cwd(), sources).map(({ tier }) => tier);
  expect(tiers()).toEqual(["W"]);
  sources.set(
    "src/plugin-sdk/runtime.ts",
    `import { prepareSessionColdBatchInWorker } from '../config/sessions/session-cold-storage-prepare.js';
     export function runtime() { return prepareSessionColdBatchInWorker(); }`,
  );
  expect(tiers()).toEqual(["T1"]);
});

it.each([
  ["session-claim-repair-copy.ts", "copySessionClaimForRepair"],
  ["session-accessor.sqlite-delivery-repair.ts", "copySessionDeliveriesForRepair"],
  ["session-accessor.sqlite-delivery-repair.ts", "readSessionDeliveryRepairInventory"],
])("keeps offline session repair classification operation-scoped: %s %s", (file, operation) => {
  const relative = `src/config/sessions/${file}`;
  const rows = inventory(
    process.cwd(),
    new Map([
      [
        relative,
        `function ${operation}() { executeSqliteQuerySync(query); }
         function unreviewedRuntime() { executeSqliteQuerySync(query); }`,
      ],
    ]),
  );
  expect(rows.map(({ tier, calls }) => [tier, calls.map((call) => call.operation)])).toEqual([
    ["T1", ["unreviewedRuntime"]],
    ["T2", [operation]],
  ]);
});

function sourceFixture(sources: Record<string, string>) {
  const root = tempDirs.make("openclaw-sqlite-workers-");
  const { write } = fixtureFiles(root);
  Object.entries(sources).forEach(([file, source]) => write(file, source));
  vi.spyOn(console, "log").mockImplementation(() => {});
  const errors = vi.spyOn(console, "error").mockImplementation(() => {});
  return { root, write, errors };
}

const expectError = (errors: ReturnType<typeof sourceFixture>["errors"], text: string) =>
  expect(errors).toHaveBeenCalledWith(expect.stringContaining(text));

it("normalizes Windows discovery before SQLite exclusions and source loading", () => {
  const files = [
    "src/runtime.ts",
    "src/test/fixture.ts",
    "src/gateway/server.auth.default-token.suite.ts",
  ];
  const { root } = sourceFixture(Object.fromEntries(files.map((file) => [file, "export {};\n"])));
  vi.mocked(childProcess.spawnSync).mockReturnValue({
    pid: 0,
    output: [],
    status: 0,
    signal: null,
    stderr: "",
    stdout: files.map((file) => path.win32.normalize(file)).join("\0") + "\0",
  });
  const read = fs.readFileSync;
  vi.spyOn(fs, "readFileSync").mockImplementation((file, options) =>
    read(String(file).replaceAll("\\", "/"), options),
  );
  const platform = process.platform;
  Object.defineProperty(process, "platform", { value: "win32" });
  try {
    expect([...loadInventorySources(root)]).toEqual([["src/runtime.ts", "export {};\n"]]);
  } finally {
    Object.defineProperty(process, "platform", { value: platform });
    vi.mocked(childProcess.spawnSync).mockReset();
  }
});

it("excludes the reviewed Vitest suite without exempting arbitrary suite-named runtime files", () => {
  const { root } = sourceFixture({
    "src/gateway/server.auth.default-token.suite.ts":
      'import { test } from "vitest"; test("profiles", () => executeSqliteQuerySync(query));',
    "src/gateway/runtime.suite.ts":
      "export function readRuntime() { return executeSqliteQuerySync(query); }",
  });
  expect(inventory(root).map(({ file, tier }) => ({ file, tier }))).toEqual([
    { file: "src/gateway/runtime.suite.ts", tier: "T1" },
  ]);
});

it("classifies only the synchronous Doctor enrollment branch as one-shot", () => {
  const relative = "src/agents/auth-profiles/authorization-enrollment-runtime.ts";
  const { root } = sourceFixture({
    [relative]: `export function enrollOwnedAuthProfileAuthorization(params) {
      if (params.context.maintenanceScope?.ownsSchemaMaintenance) {
        runOpenClawAgentWriteTransaction(callback);
        return () => runOpenClawAgentWriteTransaction(callback);
      } else {
        runOpenClawAgentWriteTransaction(callback);
      }
    }`,
  });
  const rows = inventory(root);
  expect(rows.map(({ tier, calls }) => [tier, calls.length])).toEqual([
    ["T1", 2],
    ["T3", 1],
  ]);
});

it("limits unadmitted mutation classification to its synchronous guarded branch", () => {
  const relative = "src/config/sessions/session-accessor.sqlite-transcript-state.ts";
  const guarded = `
function advanceTranscriptMutationAtInTransaction(database) {
  if (!findOpenClawAgentDatabaseIdentity(database)) {
    executeSqliteQuerySync(query);
    return;
  }
  const context = executeSqliteQueryTakeFirstSync(query);
}
`;
  const { root, write } = sourceFixture({ [relative]: guarded });
  expect(inventory(root).map(({ tier, calls }) => [tier, calls.length])).toEqual([
    ["T1", 1],
    ["T2", 1],
  ]);
  write(
    relative,
    guarded.replace(
      "    return;\n  }",
      "    callback(() => executeSqliteQuerySync(query));\n  } else { executeSqliteQuerySync(query); }",
    ),
  );
  expect(inventory(root).map(({ tier, calls }) => [tier, calls.length])).toEqual([
    ["T1", 3],
    ["T2", 1],
  ]);
});

it("allows new main-thread calls without a Git base while rejecting malformed sources", () => {
  const { root, write, errors } = sourceFixture({
    "src/runtime.ts": "executeSqliteQuerySync(query);",
  });
  expect(main(root)).toBe(0);
  write("src/runtime.ts", "executeSqliteQuerySync(query); executeSqliteQuerySync(query);");
  expect(main(root)).toBe(0);
  write("src/runtime.ts", "executeSqliteQuerySync(");
  expect(main(root)).toBe(1);
  expectError(errors, "Cannot inventory invalid syntax");
});

it("keeps operation exceptions scoped across line shifts", () => {
  const relative = "src/gateway/worker-environments/placement-turn-claims.ts";
  const source = `
import { executeSqliteQuerySync as query } from "./queries.js";
function createPlacementTurnClaimOps() {
  return {
    releaseTurn() { transaction(() => query(sql)); },
    clearLocalTurnClaimsAfterRestart: () => query(sql),
    claimTurn() { query(sql); },
  };
}
function anotherFactory() {
  return { releaseTurn() { query(sql); } };
}
`;
  const eventRelative = "src/sessions/session-state-events.kernel.ts";
  const eventSource = `
import { executeSqliteQuerySync as query } from "./queries.js";
function recordSessionStateEventsInDatabase() {
  query(sql);
  const registeredWatcherKeys = notify
    ? query(sql).rows.map(() => query(sql))
    : [];
  const otherKeys = query(sql);
}
function anotherRecorder() {
  const registeredWatcherKeys = query(sql);
}
`;
  const { root, write } = sourceFixture({ [relative]: source, [eventRelative]: eventSource });
  const rows = inventory(root);
  expect(rows.map(({ tier, calls }) => [tier, calls.length])).toEqual([
    ["T1", 3],
    ["T1", 1],
    ["W", 1],
    ["W", 4],
  ]);
  write(relative, "\n\n" + source);
  write(eventRelative, "\n\n" + eventSource);
  expect(inventory(root).map(({ tier, calls }) => [tier, calls.length])).toEqual(
    rows.map(({ tier, calls }) => [tier, calls.length]),
  );
});

it("separates deprecated-only calls and rejects bundled callers", () => {
  const { root, write, errors } = sourceFixture({
    "src/runtime.ts": "executeSqliteQuerySync(query);\n",
  });
  const relative = "extensions/matrix/auth-presence.ts";
  const wrappers = `
import * as queries from "../infra/kysely-sync.js";
/** @deprecated Use the worker backend. */
export function hasAnyMatrixAuth(database, query) {
  return queries.executeSqliteQueryTakeFirstSync(database, query);
}
`;
  write(relative, wrappers);
  expect(inventory(root).find((row) => row.file === relative)).toMatchObject({
    tier: "T1-compat",
    calls: [expect.any(Object)],
  });
  expect(main(root)).toBe(0);
  write(
    "src/plugin-sdk/sqlite-runtime.ts",
    'export { hasAnyMatrixAuth as legacyQuery } from "../../extensions/matrix/auth-presence.js";\n',
  );
  write(
    "src/runtime.ts",
    'import { legacyQuery as query } from "./plugin-sdk/sqlite-runtime.js"; query(db, sql);\n',
  );
  expect(main(root)).toBe(1);
  expectError(errors, "src/runtime.ts");
});

it("validates credential writers in current and staged sources without a commit", () => {
  const unreviewed = "export function write() { scope.execute({ type: 'machineState.write' }); }";
  const { root, write, errors } = sourceFixture({ "src/writer.ts": unreviewed });
  execFileSync("git", ["init", "-q"], { cwd: root });
  execFileSync("git", ["add", "."], { cwd: root });
  write("src/writer.ts", "export function read() {} ");
  expect(main(root)).toBe(0);
  expect(main(root, true)).toBe(1);
  const diagnostic = "machineState.write credential writes require the host publication adapter";
  expectError(errors, diagnostic);
  errors.mockClear();
  write("src/writer.ts", unreviewed);
  expect(main(root)).toBe(1);
  expectError(errors, diagnostic);
});
