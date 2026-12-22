import * as childProcess from "node:child_process";
import { once } from "node:events";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it, vi } from "vitest";
import { runWithSpawnBroker } from "../../process/spawn-broker/context.js";
import { createSpawnBrokerHost } from "../../process/spawn-broker/host.js";
import { ensureSqliteLibrarySelected } from "../bun-sqlite-library.js";
import { readChildRuntimeViability } from "../child-runtime-viability.js";
import { runVectorKnnInSubprocess } from "./sqlite-vector-subprocess.js";
import { matchesVectorRow } from "./vector-contract.js";

const fixtureChildPath = fileURLToPath(
  new URL(
    "../../../extensions/memory-core/src/memory/fixtures/manager-search-knn-child.fixture.mjs",
    import.meta.url,
  ),
);

vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  return { ...actual, spawn: vi.fn(actual.spawn) };
});

it.skipIf(process.platform === "win32")(
  "classifies a replaced runtime that cannot be executed before vector worker startup",
  async () => {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-vector-runtime-"));
    const executable = process.execPath;
    try {
      process.execPath = path.join(directory, "node");
      await fs.writeFile(process.execPath, "#!/bin/sh\nexit 0\n", { mode: 0o600 });
      const run = () =>
        runVectorKnnInSubprocess({
          databasePath: "fixture:runtime-permission",
          request: {
            query: { sql: "", parameters: [] },
            scopeCount: { sql: "", parameters: [] },
            vectorTable: "vectors",
            limit: 1,
            candidateParameter: 0,
            rowShape: {},
          },
          isRow: (_row): _row is never => false,
        });
      await expect(run()).rejects.toMatchObject({
        code: "NODE_RUNTIME_UNAVAILABLE",
        message: expect.stringContaining("Restart the Gateway."),
      });
      expect(readChildRuntimeViability().available).toBe(false);
      const launches = vi.mocked(childProcess.spawn).mock.calls.length;
      await expect(run()).rejects.toMatchObject({ code: "NODE_RUNTIME_UNAVAILABLE" });
      expect(vi.mocked(childProcess.spawn)).toHaveBeenCalledTimes(launches);
    } finally {
      process.execPath = executable;
      await fs.rm(directory, { recursive: true, force: true });
    }
  },
);
vi.mock("../bun-sqlite-library.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../bun-sqlite-library.js")>();
  return { ...actual, ensureSqliteLibrarySelected: vi.fn(actual.ensureSqliteLibrarySelected) };
});

it("forwards a discovered SQLite library through stdin without inheriting its environment", async () => {
  const sqliteLibraryPath = "/synthetic/sqlite/libsqlite3.dylib";
  vi.stubEnv("OPENCLAW_SQLITE_LIBRARY", sqliteLibraryPath);
  vi.mocked(ensureSqliteLibrarySelected).mockReturnValueOnce({
    source: "discovered",
    path: sqliteLibraryPath,
    version: "3.53.4",
    extensionLoadingSupported: true,
  });
  const { spawn } =
    await vi.importActual<typeof import("node:child_process")>("node:child_process");
  const child = spawn(process.execPath, [fixtureChildPath], { stdio: ["pipe", "pipe", "pipe"] });
  const write = vi.spyOn(child.stdin, "write");
  vi.mocked(childProcess.spawn).mockReturnValueOnce(child);
  try {
    await runVectorKnnInSubprocess({
      databasePath: "fixture:ok",
      request: {
        query: { sql: "", parameters: [] },
        scopeCount: { sql: "", parameters: [] },
        vectorTable: "vectors",
        limit: 1,
        candidateParameter: 0,
        rowShape: {},
      },
      isRow: (_row): _row is never => false,
    });
    expect(JSON.parse(String(write.mock.calls[0]![0]))).toHaveProperty(
      "sqliteLibraryPath",
      sqliteLibraryPath,
    );
    expect(vi.mocked(childProcess.spawn).mock.calls[0]![2]?.env).not.toHaveProperty(
      "OPENCLAW_SQLITE_LIBRARY",
    );
  } finally {
    const closed = once(child, "close");
    child.kill("SIGKILL");
    await closed;
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  }
});

it("lets its host exit after a search when the runtime counts pipe references", async () => {
  const { spawn } =
    await vi.importActual<typeof import("node:child_process")>("node:child_process");
  const child = spawn(process.execPath, [fixtureChildPath], { stdio: ["pipe", "pipe", "pipe"] });
  const references = [child.stdin, child.stdout, child.stderr].map((pipe) => {
    const counter = { active: 1 };
    Object.assign(pipe, { ref: () => counter.active++, unref: () => counter.active-- });
    return counter;
  });
  vi.mocked(childProcess.spawn).mockReturnValueOnce(child);
  try {
    for (let search = 0; search < 2; search++) {
      await runVectorKnnInSubprocess({
        databasePath: "fixture:ok",
        request: {
          query: { sql: "", parameters: [] },
          scopeCount: { sql: "", parameters: [] },
          vectorTable: "vectors",
          limit: 1,
          candidateParameter: 0,
          rowShape: {},
        },
        isRow: (_row): _row is never => false,
      });
      expect(references.map(({ active }) => active)).toEqual([0, 0, 0]);
    }
  } finally {
    const closed = once(child, "close");
    child.kill("SIGKILL");
    await closed;
    vi.restoreAllMocks();
  }
});

it.each(process.platform === "win32" || process.versions.bun ? [false] : [false, true])(
  "budgets the page cache without host forks when brokered=%s",
  async (brokered) => {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-vector-knn-"));
    const databasePath = path.join(directory, "memory.sqlite");
    await fs.writeFile(databasePath, "");
    const rowShape = { cache_size: "number" } as const;
    const broker = brokered ? createSpawnBrokerHost() : undefined;
    try {
      await broker?.ready();
      const nativeLaunches = vi.mocked(childProcess.spawn).mock.calls.length;
      // The child runs the plan's statement verbatim, so the statement can read back the
      // pragma that connection applied before the KNN query.
      await expect(
        runWithSpawnBroker(broker, () =>
          runVectorKnnInSubprocess({
            databasePath,
            request: {
              query: {
                sql: "SELECT cache_size FROM pragma_cache_size WHERE ? > 0",
                parameters: [0],
              },
              scopeCount: { sql: "SELECT 0 AS count", parameters: [] },
              vectorTable: "memory_index_chunks_vec",
              limit: 1,
              candidateParameter: 0,
              rowShape,
            },
            isRow: (row): row is { cache_size: number } => matchesVectorRow(row, rowShape),
          }),
        ),
      ).resolves.toEqual({ rows: [{ cache_size: -65536 }], fallbackScanRequired: false });
      expect(vi.mocked(childProcess.spawn).mock.calls.length - nativeLaunches).toBe(
        brokered ? 0 : 1,
      );
    } finally {
      await broker?.close();
      for (const result of vi.mocked(childProcess.spawn).mock.results) {
        if (result.type !== "return") {
          continue;
        }
        const child = result.value;
        if (child.exitCode === null && child.signalCode === null) {
          const closed = once(child, "close");
          child.kill("SIGKILL");
          await closed;
        }
      }
      await fs.rm(directory, { force: true, recursive: true });
    }
  },
);
