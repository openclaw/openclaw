import childProcess from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { beforeAll, describe, expect, it } from "vitest";
import { readHeadFloorSides } from "../../scripts/check-schema-reader-floor.mts";
import { SCHEMA_READER_FLOOR_PATHS } from "../../scripts/lib/schema-reader-floor-files.mjs";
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
    ...before,
    version: before.version + (change.bump ?? 0),
    sql: change.sql ? change.sql(before.sql) : before.sql,
    compatibility: change.compatibility ?? before.compatibility,
    postgresSteps: change.postgresSteps ?? [],
  };
  return evaluateSchemaReaderFloor({ base, head, changedGuardFiles });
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

/** The maximum floor retained by the base's PostgreSQL publishers. */
function baseFloor(family: SchemaFamily): number {
  return Math.max(...current[family].postgresSteps.map((step) => step.minReader ?? step.version));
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

it("fails a new PostgreSQL step above the stored floor and outside the strict-floor contract", () => {
  const agent = current.agent.version;
  const floor = baseFloor("agent");
  const messages = evaluate("agent", {
    bump: 1,
    sql: (sql) => addColumn(sql, "session_windows", "floor_probe TEXT"),
    postgresSteps: [{ version: agent + 1, minReader: agent }],
  });
  expect(messages).toHaveLength(2);
  expect(messages[0]).toContain("not AGENT_STRICT_READER_FLOOR");
  expect(messages[1]).toContain(`floor rises from ${floor} to ${agent}`);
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
  const messages = evaluate("agent", {
    postgresSteps: steps.map((step) =>
      step === target ? { version: step.version, minReader: step.version } : step,
    ),
  });
  expect(messages).toHaveLength(2);
  expect(messages[0]).toContain("not AGENT_STRICT_READER_FLOOR");
  expect(messages[1]).toContain(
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
    }),
  ).toEqual([]);
});

it("fails any classifier edit", () => {
  const [message] = evaluate("agent", {}, ["src/infra/sqlite-schema-contract.ts"]);
  expect(message).toContain("cannot be decided cheaply");
});

it.each(["strict", "fresh"] as const)(
  "fails either direction of a changed agent %s constant",
  (key) => {
    for (const delta of [-1, 1]) {
      const head = {
        ...current,
        agent: {
          ...current.agent,
          agentReaderFloors: {
            ...current.agent.agentReaderFloors!,
            [key]: current.agent.agentReaderFloors![key] + delta,
          },
        },
      };
      expect(
        evaluateSchemaReaderFloor({ base: current, head, changedGuardFiles: [] })[0],
      ).toContain(
        key === "strict"
          ? "AGENT_STRICT_READER_FLOOR changes"
          : "AGENT_SCHEMA_READER_FLOOR changes",
      );
    }
  },
);

it("retains the stored PostgreSQL floor when the newest step declares a lower floor", () => {
  const agent = {
    ...current.agent,
    postgresSteps: [{ version: 44 }, { version: 45, minReader: 43 }],
  };
  const head = { ...agent, version: 46, postgresSteps: [{ version: 46, minReader: 44 }] };
  const messages = evaluateSchemaReaderFloor({
    base: { ...current, agent },
    head: { ...current, agent: head },
    changedGuardFiles: [],
  });
  // The strict-floor violation is still red, but 44 does not raise the stored floor of 44.
  expect(messages).toHaveLength(1);
  expect(messages[0]).toContain("not AGENT_STRICT_READER_FLOOR");
});

/**
 * Run the simulation the way CI does: a plain Node process owns its maintenance lease and the
 * real head admission path. `policy` replaces the base reader-floor constants.
 */
function simulate(policy?: { strict: number; fresh: number }): string[] {
  const root = fileURLToPath(new URL("../..", import.meta.url));
  const check = pathToFileURL(path.join(root, "scripts/check-schema-reader-floor.mts")).href;
  // A separate process: the tooling test worker has no shared-state host broker for the lease.
  const result = childProcess.spawnSync(
    process.execPath,
    [
      "--import",
      path.join(root, "scripts/tsx.mjs"),
      "--input-type=module",
      "-e",
      `const check = await import(${JSON.stringify(check)});
       const { agent } = await check.readHeadFloorSides();
       const policy = ${JSON.stringify(policy ?? null)};
       const base = policy ? { ...agent, agentReaderFloors: policy } : agent;
       const { messages } = await check.simulateAgentReaderFloors(base, agent.version);
       console.log("FLOOR_RESULT=" + JSON.stringify(messages));`,
    ],
    { cwd: root, encoding: "utf8", timeout: 120_000, maxBuffer: 4 * 1024 * 1024 },
  );
  expect(result.status, result.stderr).toBe(0);
  const line = result.stdout.split("\n").find((candidate) => candidate.startsWith("FLOOR_RESULT="));
  expect(line, result.stdout).toBeDefined();
  return JSON.parse(line!.slice("FLOOR_RESULT=".length)) as string[];
}

it("migrates every SQLite seed through real head admission to the base policy's floor", () => {
  expect(simulate()).toEqual([]);
}, 150_000);

it("fails when fresh and pre-43 stores publish a floor other than the base policy's", () => {
  // A fresh-store floor one below head: head's fresh and pre-43 publishers now disagree with
  // the policy, the same mismatch the pre-fix publishers had after an additive bump.
  const findings = simulate({ strict: 43, fresh: current.agent.version - 1 });
  expect(findings.filter((message) => message.includes("(fresh)"))).toHaveLength(1);
  expect(findings.filter((message) => message.includes("(pre-strict)"))).toHaveLength(1);
  expect(findings.some((message) => message.includes("(strict-recorded)"))).toBe(false);
}, 150_000);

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
  const declares =
    /\bget minReader\(\)|export function (?:get\w*MinReader|agentReaderFloor)\(|\bminReader\s*:\s*AGENT_STRICT_READER_FLOOR/u;
  const writers = files.filter((file) => {
    const source = sources.get(file)!;
    return stores.test(source) || declares.test(source) || /\bagentReaderFloor\(/u.test(source);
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
