import childProcess from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { beforeAll, describe, expect, it } from "vitest";
import {
  checkAgentPortFloorOwners,
  readHeadFloorSides,
} from "../../scripts/check-schema-reader-floor.mts";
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
    freshPostgresFloor?: number;
    stateReaderFloors?: Sides["state"]["stateReaderFloors"];
    migrationSchema?: (version: number) => string;
  } = {},
  changedGuardFiles: string[] = [],
) {
  const base = { agent: current.agent, state: current.state };
  const before = current[family];
  const head: FloorInput["head"] = {
    agent: { ...current.agent, postgresSteps: [] },
    state: { ...current.state, postgresSteps: [] },
  };
  const version = before.version + (change.bump ?? 0);
  const sql = change.sql ? change.sql(before.sql) : before.sql;
  head[family] = {
    ...before,
    version,
    sql,
    compatibility: change.compatibility ?? before.compatibility,
    postgresSteps: change.postgresSteps ?? [],
    ...(family === "agent"
      ? {
          freshPostgresFloor: change.freshPostgresFloor ?? before.freshPostgresFloor,
          // A real bump answers its own version from the canonical SQL and keeps released ones.
          migrationSchema:
            change.migrationSchema ??
            ((target: number) => (target === version ? sql : before.migrationSchema!(target))),
        }
      : {
          stateReaderFloors: change.stateReaderFloors ?? {
            layout: (before.stateReaderFloors?.layout ?? before.version) + (change.bump ?? 0),
            fresh: (before.stateReaderFloors?.fresh ?? before.version) + (change.bump ?? 0),
          },
        }),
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
    const version =
      family === "state" ? current.state.stateReaderFloors!.layout : current[family].version;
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
  expect(message).toContain("ordinary physical layout and default reader floor unchanged");
  expect(message).toContain("CLAW_STARTUP_ADDITIVE_STATE_COLUMN_DEFINITIONS");
});

it("distinguishes ordinary shared-state layout from an opt-in reader capability", () => {
  expect(current.state.stateReaderFloors).toEqual({ layout: 42, fresh: 42 });
  const base: FloorInput["base"] = {
    agent: current.agent,
    state: {
      ...current.state,
      version: 42,
      stateReaderFloors: undefined,
      postgresSteps: current.state.postgresSteps.filter((step) => step.version <= 42),
    },
  };
  const messages = evaluateSchemaReaderFloor({
    base,
    head: current,
    changedGuardFiles: ["src/state/openclaw-state-schema-publication.ts"],
  });
  expect(messages).toHaveLength(3);
  expect(messages[0]).toContain("edits the schema classifier or this check");
  expect(messages[1]).toContain("ordinary physical layout stays at 42");
  expect(messages[1]).toContain("default reader floor stays at 42");
  expect(messages[1]).toContain("opt-in write can still commit a higher per-store floor");
  expect(messages[2]).toContain("declares floor 42");
  expect(messages[2]).toContain("declaration is unverified");
  expect(messages.every((message) => message.includes("a maintainer lands this PR by hand"))).toBe(
    true,
  );
  expect(messages.join("\n")).not.toContain("floor rises from 42 to 43");
});

it.each([
  { stateReaderFloors: { layout: 44, fresh: 42 }, message: "physical layout from 42 to 44" },
  { stateReaderFloors: { layout: 42, fresh: 44 }, message: "floor rises from 42 to 44" },
])("refuses a raised ordinary shared-state boundary %j", ({ stateReaderFloors, message }) => {
  const messages = evaluate("state", { bump: 1, stateReaderFloors });
  expect(messages[0]).toContain(message);
  expect(messages[0]).toContain("a maintainer lands this PR by hand");
});

it("refuses to lower the ordinary shared-state reader requirement", () => {
  const messages = evaluate("state", { stateReaderFloors: { layout: 42, fresh: 41 } });
  expect(messages[0]).toContain("floor 42 to 41");
  expect(messages[0]).toContain(
    "Previously committed stores must retain their higher reader requirements",
  );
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
    postgresSteps: [{ version: state + 1, minReader: baseFloor("state") }],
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

describe("an additive agent bump edits only content-checked files", () => {
  const strict = () => current.agent.agentReaderFloors!.strict;
  const usageTable = (sql: string) =>
    `${sql}\nCREATE TABLE IF NOT EXISTS session_usage_probe (\n  source_id INTEGER PRIMARY KEY,\n  total REAL NOT NULL\n) STRICT;\n`;
  const newStep = (sql = "CREATE TABLE session_usage_probe (source_id bigint PRIMARY KEY);") => ({
    version: current.agent.version + 1,
    minReader: strict(),
    sql: `${sql}\nUPDATE schema_meta SET schema_version = ${current.agent.version + 1} WHERE meta_key = 'primary';`,
  });
  const bump = (change: Parameters<typeof evaluate>[1] = {}) =>
    evaluate("agent", {
      bump: 1,
      sql: usageTable,
      postgresSteps: [...current.agent.postgresSteps, newStep()],
      ...change,
    });

  it("passes new tables with a PostgreSQL step at the strict floor", () => {
    expect(bump()).toEqual([]);
  });

  it("fails a fresh PostgreSQL floor above the policy", () => {
    const [message, ...rest] = bump({ freshPostgresFloor: current.agent.version + 1 });
    expect(rest).toEqual([]);
    expect(message).toContain("a fresh PostgreSQL agent store publishes floor");
  });

  it("fails step SQL that writes the floor itself", () => {
    const [message, ...rest] = bump({
      postgresSteps: [
        ...current.agent.postgresSteps,
        newStep("UPDATE openclaw_schema_meta SET version = version WHERE store = 'agent';"),
      ],
    });
    expect(rest).toEqual([]);
    expect(message).toContain("writes reader-floor metadata in its SQL");
  });

  it("fails a rewritten released PostgreSQL step", () => {
    const steps = current.agent.postgresSteps;
    const released = steps.at(-1)!;
    const [message, ...rest] = bump({
      postgresSteps: [
        ...steps.slice(0, -1),
        { ...released, sql: `${released.sql}\nSELECT 1;` },
        newStep(),
      ],
    });
    expect(rest).toEqual([]);
    expect(message).toContain(`released PostgreSQL agent migration to schema ${released.version}`);
  });

  it("fails a history that rewrites a released version", () => {
    const head = current.agent.version + 1;
    const [message, ...rest] = bump({
      migrationSchema: (version) =>
        version === head
          ? usageTable(current.agent.sql)
          : version === 44
            ? usageTable(current.agent.migrationSchema!(44))
            : current.agent.migrationSchema!(version),
    });
    expect(rest).toEqual([]);
    expect(message).toContain("changes the SQLite schema of released versions 44.");
  });

  it("fails a step floor above the strict floor", () => {
    const messages = bump({
      postgresSteps: [
        ...current.agent.postgresSteps,
        { ...newStep(), minReader: current.agent.version },
      ],
    });
    expect(messages.some((message) => message.includes("not AGENT_STRICT_READER_FLOOR"))).toBe(
      true,
    );
  });
});

it("requires the port descriptor to publish floors through the guarded owner", async () => {
  const { loadAgentPortDescriptor } =
    await import("../../src/infra/database-engine/agent-port-descriptor.js");
  expect(await checkAgentPortFloorOwners()).toEqual([]);
  const findings = await checkAgentPortFloorOwners(async (version) => ({
    ...(await loadAgentPortDescriptor(version)),
    readMinReader: undefined,
  }));
  expect(findings.length).toBeGreaterThan(0);
  expect(findings[0]).toContain("does not use `readAgentPortMinReader`");
}, 60_000);

it("reads the base catalog from the base SQL, not the head's generated catalogs", () => {
  // Regenerated head catalogs drop the base SQL hash; the base keeps a column the head assets lack.
  const baseSql = addColumn(current.agent.sql, "session_windows", "floor_base TEXT");
  const sides = (sql: string) => ({
    agent: {
      ...current.agent,
      sql,
      migrationSchema: (version: number) =>
        version === current.agent.version ? sql : current.agent.migrationSchema!(version),
    },
    state: current.state,
  });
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
    version: 45,
    migrationSchema: undefined,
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
  const { strict, fresh } = current.agent.agentReaderFloors!;
  // Change only the fresh floor, keeping it within the range a reader can actually publish.
  const findings = simulate({ strict, fresh: fresh === strict ? current.agent.version : strict });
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
