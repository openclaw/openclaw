import fs from "node:fs";
import path from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { readHeadFloorSides } from "../../scripts/check-schema-reader-floor.mts";
import {
  isSchemaReaderFloorGuardFile,
  SCHEMA_READER_FLOOR_PATHS,
} from "../../scripts/lib/schema-reader-floor-files.mjs";
import {
  evaluateSchemaReaderFloor,
  type FloorInput,
  type PostgresStep,
  type SchemaFamily,
} from "../../scripts/lib/schema-reader-floor.mts";
import { listDirectoryTreeStrictSync } from "../../src/infra/directory-walk.js";

type Sides = Awaited<ReturnType<typeof readHeadFloorSides>>;
let current: Sides;

beforeAll(async () => {
  current = await readHeadFloorSides();
});

// One existing table and an unreferenced nullable column per store.
const FIXTURE = {
  agent: { table: "session_windows", column: "  previous_session_id TEXT,\n" },
  state: { table: "cron_jobs", column: "  declaration_key TEXT,\n" },
} as const;

function addColumn(sql: string, table: string, definition: string): string {
  const opener = `CREATE TABLE IF NOT EXISTS ${table} (\n`;
  return sql.replace(opener, `${opener}  ${definition},\n`);
}

function dropColumn(sql: string, table: string, line: string): string {
  const start = sql.indexOf(`CREATE TABLE IF NOT EXISTS ${table} (\n`);
  return sql.slice(0, start) + sql.slice(start).replace(line, "");
}

function evaluate(
  family: SchemaFamily,
  change: {
    sql?: (sql: string) => string;
    bump?: number;
    postgresSteps?: PostgresStep[];
    compatibility?: Sides[SchemaFamily]["compatibility"];
    changedPostgresCatalogFiles?: string[];
    postgresCatalog?: Sides[SchemaFamily]["postgresCatalog"];
  } = {},
  changedGuardFiles: string[] = [],
) {
  const base = { agent: current.agent, state: current.state };
  const before = current[family];
  const head: FloorInput["head"] = {
    agent: { ...current.agent, postgresSteps: [] },
    state: { ...current.state, postgresSteps: [] },
  };
  head[family] = {
    version: before.version + (change.bump ?? 0),
    sql: change.sql ? change.sql(before.sql) : before.sql,
    compatibility: change.compatibility ?? before.compatibility,
    postgresSteps: change.postgresSteps ?? [],
    postgresCatalog: change.postgresCatalog ?? before.postgresCatalog,
  };
  return evaluateSchemaReaderFloor({
    base,
    head,
    changedGuardFiles,
    changedPostgresCatalogFiles: change.changedPostgresCatalogFiles ?? [],
  });
}

it("passes current main", () => {
  expect(evaluate("agent")).toEqual([]);
});

describe.each(["agent", "state"] as const)("%s store", (family) => {
  const { table, column } = FIXTURE[family];

  it("passes a nullable column without a version bump", () => {
    expect(evaluate(family, { sql: (sql) => addColumn(sql, table, "floor_probe TEXT") })).toEqual(
      [],
    );
  });

  it("fails a non-null column without a version bump", () => {
    const [message, ...rest] = evaluate(family, {
      sql: (sql) => addColumn(sql, table, "floor_probe TEXT NOT NULL DEFAULT ''"),
    });
    expect(rest).toEqual([]);
    expect(message).toContain("without a version bump");
    expect(message).toContain(`floor_probe TEXT NOT NULL DEFAULT ''\` on table \`${table}\``);
    expect(message).toContain("`floor_probe TEXT`");
  });

  it("fails a dropped column", () => {
    const [message] = evaluate(family, { sql: (sql) => dropColumn(sql, table, column) });
    expect(message).toContain(`table \`${table}\` loses column`);
  });

  it("fails a non-null column with a version bump and names the floors", () => {
    const version = current[family].version;
    const [message] = evaluate(family, {
      bump: 1,
      sql: (sql) => addColumn(sql, table, "floor_probe INTEGER NOT NULL DEFAULT 0"),
    });
    expect(message).toContain(`floor rises from ${version} to ${version + 1}`);
  });

  it("fails an allowlist entry for an existing column", () => {
    const name =
      family === "agent" ? "AGENT_SCHEMA_COMPATIBILITY" : "STATE_RUNTIME_SCHEMA_COMPATIBILITY";
    const compatibility = current[family].compatibility;
    const target = family === "agent" ? "session_windows.session_key" : "cron_jobs.job_id";
    const [message, ...rest] = evaluate(family, {
      compatibility: {
        ...compatibility,
        [name]: {
          ...compatibility[name],
          allowedMissingColumns: [...(compatibility[name]?.allowedMissingColumns ?? []), target],
        },
      },
    });
    expect(rest).toEqual([]);
    expect(message).toContain(`\`${name}.allowedMissingColumns\` gains \`${target}\``);
  });
});

it("keeps the per-agent floor for a nullable column step and fails the shared-state step", () => {
  expect(
    evaluate("agent", {
      bump: 1,
      sql: (sql) => addColumn(sql, "session_windows", "floor_probe TEXT"),
    }),
  ).toEqual([]);
  const [message] = evaluate("state", {
    bump: 1,
    sql: (sql) => addColumn(sql, "cron_jobs", "floor_probe TEXT"),
  });
  expect(message).toContain("raises its floor on every version bump");
  expect(message).toContain("CLAW_STARTUP_ADDITIVE_STATE_COLUMN_DEFINITIONS");
});

/** The floor the base's newest PostgreSQL step declares. */
function baseFloor(family: SchemaFamily): number {
  const { version, postgresSteps } = current[family];
  return postgresSteps.find((step) => step.version === version)?.minReader ?? version;
}

it("requires a declared PostgreSQL floor that the SQLite step supports", () => {
  const agent = current.agent.version;
  const sql = addColumn(current.agent.sql, "session_windows", "floor_probe TEXT");
  expect(
    evaluate("agent", { bump: 1, sql: () => sql, postgresSteps: [{ version: agent + 1 }] })[0],
  ).toContain("declares no lower floor");
  expect(
    evaluate("agent", {
      bump: 1,
      sql: () => sql,
      postgresSteps: [{ version: agent + 1, minReader: baseFloor("agent") }],
    }),
  ).toEqual([]);
  const state = current.state.version;
  const messages = evaluate("state", {
    bump: 1,
    postgresSteps: [{ version: state + 1, minReader: state }],
  });
  expect(messages[1]).toContain("has no check that a step is additive");
});

it("fails a new PostgreSQL step whose floor is above the base step's floor", () => {
  const agent = current.agent.version;
  const floor = baseFloor("agent");
  expect(floor).toBeLessThan(agent);
  const [message, ...rest] = evaluate("agent", {
    bump: 1,
    sql: (sql) => addColumn(sql, "session_windows", "floor_probe TEXT"),
    postgresSteps: [{ version: agent + 1, minReader: agent }],
  });
  expect(rest).toEqual([]);
  expect(message).toContain(`floor rises from ${floor} to ${agent}`);
});

it.each([0, -1, 1.5])("fails a declared floor %s that the runtime rejects", (minReader) => {
  const agent = current.agent.version;
  const [message, ...rest] = evaluate("agent", {
    bump: 1,
    sql: (sql) => addColumn(sql, "session_windows", "floor_probe TEXT"),
    postgresSteps: [{ version: agent + 1, minReader }],
  });
  expect(rest).toEqual([]);
  expect(message).toContain(
    `migration to schema ${agent + 1} declares floor ${minReader}, which the runtime rejects`,
  );
});

it("fails a raised floor on an existing PostgreSQL step and names it", () => {
  const steps = current.agent.postgresSteps;
  const target = steps.findLast(
    (step) =>
      step.minReader !== undefined &&
      step.minReader < step.version &&
      step.version <= current.agent.version,
  )!;
  const [message, ...rest] = evaluate("agent", {
    postgresSteps: steps.map((step) =>
      step === target ? { version: step.version, minReader: step.version } : step,
    ),
  });
  expect(rest).toEqual([]);
  expect(message).toContain(
    `migration to schema ${target.version} raises its declared floor from ${target.minReader} to ${target.version}`,
  );
});

it("judges a new column by the base reader's allowances", () => {
  const compatibility = current.agent.compatibility;
  const name = "AGENT_SCHEMA_COMPATIBILITY";
  const definition = "floor_probe TEXT NOT NULL DEFAULT ''";
  const [message, ...rest] = evaluate("agent", {
    sql: (sql) => addColumn(sql, "session_windows", definition),
    compatibility: {
      ...compatibility,
      [name]: {
        ...compatibility[name],
        allowedColumnDefinitions: {
          ...compatibility[name]?.allowedColumnDefinitions,
          "session_windows.floor_probe": [definition],
        },
      },
    },
  });
  expect(rest).toEqual([]);
  expect(message).toContain("without a version bump");
  expect(message).toContain(`\`${definition}\` on table \`session_windows\``);
});

it("passes an additive step with a version bump next to unchanged existing steps", () => {
  const agent = current.agent.version;
  expect(
    evaluate("agent", {
      bump: 1,
      sql: (sql) => addColumn(sql, "session_windows", "floor_probe TEXT"),
      postgresSteps: [
        ...current.agent.postgresSteps,
        { version: agent + 1, minReader: baseFloor("agent") },
      ],
    }),
  ).toEqual([]);
});

it("reads the base catalog from the base SQL, not the head's generated catalogs", () => {
  // Regenerated head catalogs drop the base SQL hash; the base keeps a column the head assets lack.
  const baseSql = addColumn(current.agent.sql, "session_windows", "floor_base TEXT");
  const sides = (sql: string) => ({ agent: { ...current.agent, sql }, state: current.state });
  expect(
    evaluateSchemaReaderFloor({
      base: sides(baseSql),
      head: sides(addColumn(baseSql, "session_windows", "floor_probe TEXT")),
      changedGuardFiles: [],
      changedPostgresCatalogFiles: [],
    }),
  ).toEqual([]);
});

it("fails any classifier edit", () => {
  const [message] = evaluate("agent", {}, ["src/infra/sqlite-schema-contract.ts"]);
  expect(message).toContain("cannot be decided cheaply");
});

it("reads every runtime file that stores, declares or computes a reader floor", () => {
  const files = ["src/state", "src/infra/database-engine"].flatMap((root) =>
    listDirectoryTreeStrictSync(root)
      .map((entry) => path.posix.join(root, entry.relativePath.replaceAll("\\", "/")))
      .filter(
        (file) =>
          file.endsWith(".ts") &&
          !file.endsWith(".test.ts") &&
          !/test-support|\.generated/u.test(file),
      ),
  );
  const sources = new Map(files.map((file) => [file, fs.readFileSync(file, "utf8")]));
  // Stores a floor: writes the min_reader column (an assigned value, `= ?`, or the column DDL).
  const stores = /\bmin_reader\b[ \t]*(?::[ \t]*(?!number\b)|=[ \t]*\?|INTEGER|BIGINT)/u;
  // Declares a PostgreSQL step floor: a `minReader` getter or a `get...MinReader` helper.
  const declares = /\bget minReader\(\)|export function get\w*MinReader\(/u;
  const writers = files.filter((file) => {
    const source = sources.get(file)!;
    return stores.test(source) || declares.test(source);
  });
  // Top-level comma-separated items between the parenthesis at `open` and its match.
  const items = (source: string, open: number) => {
    const found: string[] = [];
    let depth = 0;
    let start = open + 1;
    for (let index = open; index < source.length; index++) {
      const char = source[index]!;
      if ("([{".includes(char)) {
        depth++;
      } else if (")]}".includes(char)) {
        depth--;
        if (depth === 0) {
          found.push(source.slice(start, index));
          break;
        }
      } else if (char === "," && depth === 1) {
        found.push(source.slice(start, index));
        start = index + 1;
      }
    }
    return found.filter((item) => item.trim() !== "");
  };
  // Computes the floor it stores: passes the floor argument to a writer's export.
  const writerFunctions = writers.flatMap((file) => {
    const source = sources.get(file)!;
    return [...source.matchAll(/export function (\w+)\(/gu)].flatMap((match) => {
      const parameters = items(source, match.index + match[0].length - 1);
      const slot = parameters.findIndex((parameter) => /\bminReader\b/u.test(parameter));
      return slot < 0
        ? []
        : [{ name: match[1]!, slot, object: /^\s*\w+\??\s*:\s*\{/u.test(parameters[slot]!) }];
    });
  });
  const callers = files.filter((file) => {
    const source = sources.get(file)!;
    return writerFunctions.some(({ name, slot, object }) =>
      [...source.matchAll(new RegExp(`(?<!function )\\b${name}\\(`, "gu"))].some((call) => {
        const argument = items(source, call.index + call[0].length - 1)[slot];
        return argument !== undefined && (!object || /\bminReader\b/u.test(argument));
      }),
    );
  });
  const listed = new Set<string>(SCHEMA_READER_FLOOR_PATHS);
  expect(
    [...new Set([...writers, ...callers])].filter((file) => !listed.has(file)).toSorted(),
  ).toEqual([]);
});

it("fails a PostgreSQL catalog change without a version bump", () => {
  const file = "src/state/postgres-schema.generated/agent.postgres.sql";
  const [message, ...rest] = evaluate("agent", { changedPostgresCatalogFiles: [file] });
  expect(rest).toEqual([]);
  expect(message).toContain(`\`${file}\``);
  expect(message).toContain("a maintainer lands this PR by hand");
});

it("ignores generated SQLite catalogs when checking PostgreSQL version bumps", () => {
  for (const name of [
    ...["agent", "state", "client", "daemon", "memory"].flatMap((store) => [
      `sqlite-${store}-catalogs.ts`,
      `sqlite-${store}-catalogs.json`,
    ]),
    "sqlite-catalogs.ts",
    "manifest.json",
    "portability-report.json",
    "portability-report.md",
    "agent-port.json",
    "state-port.json",
  ]) {
    expect(
      evaluate("agent", {
        changedPostgresCatalogFiles: [`src/state/postgres-schema.generated/${name}`],
      }),
    ).toEqual([]);
  }
});

it("requires the changed PostgreSQL catalog's own family to advance", () => {
  const file = "src/state/postgres-schema.generated/state.postgres.sql";
  const [message, ...rest] = evaluate("agent", {
    bump: 1,
    changedPostgresCatalogFiles: [file],
  });
  expect(rest).toEqual([]);
  expect(message).toContain(`\`${file}\``);
  expect(message).toContain("cannot be classified");
});

describe("PostgreSQL catalog compatibility", () => {
  const column = {
    table: "floor_probe",
    kind: "column",
    value: {
      name: "retained",
      type: "text",
      nullable: true,
      identity: false,
      default: null,
      position: 1,
    },
  };
  const catalog = [{ table: "floor_probe", kind: "table", value: null }, column];
  function compare(postgresCatalog: typeof catalog, bump = 1, changedSources: string[] = []) {
    const version = current.agent.version;
    const base = {
      agent: { ...current.agent, postgresCatalog: catalog },
      state: current.state,
    };
    return evaluateSchemaReaderFloor({
      base,
      head: {
        ...base,
        agent: {
          ...base.agent,
          version: version + bump,
          postgresCatalog,
          postgresSteps: [
            ...current.agent.postgresSteps,
            ...(bump ? [{ version: version + bump, minReader: baseFloor("agent") }] : []),
          ],
        },
      },
      changedGuardFiles: changedSources.filter(isSchemaReaderFloorGuardFile),
      changedPostgresCatalogFiles: ["src/state/postgres-schema.generated/agent-runtime.ts"],
    });
  }
  it.each([
    ["drop", catalog.slice(0, 1)],
    ["type change", [catalog[0]!, { ...column, value: { ...column.value, type: "bigint" } }]],
    [
      "tightened constraint",
      [catalog[0]!, { ...column, value: { ...column.value, nullable: false } }],
    ],
    ["rename", [catalog[0]!, { ...column, value: { ...column.value, name: "renamed" } }]],
  ])("rejects a new step with the old reader floor after a column %s", (_name, head) => {
    expect(compare(head).join("\n")).toContain("not additive");
  });
  it("passes a nullable PostgreSQL addition with a version bump", () => {
    expect(
      compare([...catalog, { ...column, value: { ...column.value, name: "added", position: 2 } }]),
    ).toEqual([]);
  });
  it("does not let an additive fact mask a mixed PostgreSQL trigger-generator edit", () => {
    expect(
      compare(
        [...catalog, { ...column, value: { ...column.value, name: "added", position: 2 } }],
        1,
        ["scripts/lib/postgres-schema-triggers.mts"],
      ).join("\n"),
    ).toContain("edits the schema classifier or this check");
  });
  it("rejects an existing step's visible catalog edit at the same version", () => {
    expect(compare(catalog.slice(0, 1), 0).join("\n")).toContain("not additive");
  });

  it("identifies versioned migration DDL for the existing-file guard", () => {
    const file = "src/state/postgres-schema.generated/state-v34-v35.postgres.sql";
    expect(isSchemaReaderFloorGuardFile(file)).toBe(true);
    expect(
      isSchemaReaderFloorGuardFile("src/state/postgres-schema.generated/state.postgres.sql"),
    ).toBe(false);
    const [message] = evaluate("state", {}, [file]);
    expect(message).toContain(`edits the schema classifier or this check (\`${file}\`)`);
  });
});
