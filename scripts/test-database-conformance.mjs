#!/usr/bin/env node
import { spawn, spawnSync } from "node:child_process";
import { readFileSync, statSync } from "node:fs";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { parseArgs, promisify } from "node:util";
import { listDirectoryTreeStrictSync } from "../src/infra/directory-walk.ts";
import {
  assignPostgresConformanceShards,
  createPostgresConformanceEstimator,
  resolvePostgresConformanceTargets,
} from "./lib/postgres-conformance-shards.mts";

const usage =
  "Usage: node scripts/test-database-conformance.mjs --engine postgres [--connection <dsn> | --list] [--shard <index>/<count>] [-- <targets and test options>]\n       node scripts/test-database-conformance.mjs --engine postgres --streaming-split [--multiple-readers] [--list]";
const writerEnv = "OPENCLAW_TEST_POSTGRES_CONFORMANCE_CONNECTION_STRING";
const readerEnv = "OPENCLAW_TEST_POSTGRES_CONFORMANCE_READ_CONNECTION_STRING";
const splitTargets = [
  "src/infra/database-engine/postgres-split.postgres.test.ts",
  "src/gateway/server-database-engine.postgres.test.ts",
  "src/infra/database-engine/port-provider.postgres.test.ts",
  "src/commands/doctor-database-diagnostics.postgres.test.ts",
  "src/commands/database-prepare-state.postgres.test.ts",
  "src/infra/database-engine/backup-schema-capture.test.ts",
  "src/infra/database-engine/port-command.integration.test.ts",
  "src/infra/gateway-lock-recovery.postgres.test.ts",
  "src/infra/update-candidate-state.postgres.test.ts",
  "src/infra/database-engine/port-command-refusals.postgres.test.ts",
  "extensions/workboard/src/sqlite-store.transport.postgres.test.ts",
  "extensions/logbook/src/store-transport.postgres.test.ts",
  "extensions/team-reports/src/store-recovery.postgres.test.ts",
];
const splitCases = [
  "physical streaming endpoint split",
  "admits an existing split PostgreSQL store",
  "routes direct maintenance reads only",
  "gives standalone replica statements",
  "keeps standalone replica",
  "inspects all PostgreSQL stores through the configured reader only",
  "prepares and revalidates the exact namespace",
  "keeps protected update admission",
  "restores a protected exact backup",
  "keeps protected Doctor retention",
  "publishes a verified port",
  "second replacement fails.*offline reader: true",
  "recovers a confirmed lease",
  "supplied namespace incarnation.*offline reader: true",
  "checks protected candidate versions",
  "resumes verified and incomplete",
  "keeps mutation planning",
  "saves a Logbook standup with the reader offline",
  "saves a Team Reports period with the reader offline",
].join("|");

function streamingEndpoint(key) {
  const value = process.env[key];
  const url = URL.parse(value ?? "");
  if (
    !url ||
    !["postgres:", "postgresql:"].includes(url.protocol) ||
    !(url.hostname || url.searchParams.get("host"))
  ) {
    console.error(`--streaming-split requires an explicit PostgreSQL endpoint in ${key}.`);
    throw new Error();
  }
  return value;
}

const separator = process.argv.indexOf("--", 2);
const forwarded = separator < 0 ? [] : process.argv.slice(separator + 1);
const explicitTargets = forwarded.length > 0 && !forwarded[0].startsWith("-");
let values;
let connection;
let reader;
let shardIndex;
let shardCount;
try {
  ({ values } = parseArgs({
    args: process.argv.slice(2, separator < 0 ? undefined : separator),
    options: {
      engine: { type: "string" },
      connection: { type: "string" },
      "streaming-split": { type: "boolean", default: false },
      "multiple-readers": { type: "boolean", default: false },
      shard: { type: "string" },
      list: { type: "boolean", default: false },
    },
  }));
  if (values.engine !== "postgres" || (values["multiple-readers"] && !values["streaming-split"])) {
    throw new Error();
  }
  if (values["streaming-split"]) {
    if (values.connection !== undefined || values.shard !== undefined || forwarded.length) {
      throw new Error();
    }
    connection = streamingEndpoint(writerEnv);
    reader = streamingEndpoint(readerEnv);
  } else {
    connection = values.connection;
    if (
      (!connection && !values.list) ||
      (connection && !["postgres:", "postgresql:"].includes(new URL(connection).protocol))
    ) {
      throw new Error();
    }
  }
  if (values.shard !== undefined) {
    const match = /^([1-9]\d*)\/([1-9]\d*)$/u.exec(values.shard);
    if (!match || explicitTargets) {
      throw new Error();
    }
    shardIndex = Number(match[1]);
    shardCount = Number(match[2]);
    if (!Number.isSafeInteger(shardCount) || shardIndex > shardCount) {
      throw new Error();
    }
  }
} catch {
  console.error(usage);
  process.exit(2);
}

let targets = reader
  ? values["multiple-readers"]
    ? splitTargets.slice(0, 1)
    : splitTargets
  : explicitTargets
    ? []
    : resolvePostgresConformanceTargets(
        ["src", "extensions"].flatMap((root) =>
          listDirectoryTreeStrictSync(fileURLToPath(new URL(`../${root}/`, import.meta.url)))
            .map((walkEntry) => walkEntry.relativePath)
            .filter((file) => file.endsWith(".test.ts"))
            .map((file) => `${root}/${file.replaceAll("\\", "/")}`)
            .toSorted(),
        ),
      );
if (shardCount) {
  if (shardCount > targets.length) {
    console.error(usage);
    process.exit(2);
  }
  const timings = JSON.parse(
    readFileSync(new URL("../config/postgres-conformance-timings.json", import.meta.url), "utf8"),
  );
  const shards = assignPostgresConformanceShards(
    targets,
    shardCount,
    createPostgresConformanceEstimator(timings, (file) => {
      try {
        return statSync(new URL(`../${file}`, import.meta.url)).size;
      } catch {
        return 0;
      }
    }),
  );
  const selected = new Set(shards[shardIndex - 1]);
  targets = targets.filter((target) => selected.has(target));
}
if (values.list) {
  await promisify(process.stdout.write.bind(process.stdout))(
    `${JSON.stringify(explicitTargets ? forwarded : [...targets, ...forwarded], null, 2)}\n`,
  );
  process.exit(0);
}

const preload = new URL("./test-database-conformance-preload.mjs", import.meta.url);
const env = { ...process.env };
if (reader) {
  delete env[writerEnv];
  delete env[readerEnv];
  env.OPENCLAW_TEST_POSTGRES_WRITER_CREDENTIALS = connection;
  env.OPENCLAW_TEST_POSTGRES_READER_CREDENTIALS = reader;
  env.OPENCLAW_TEST_POSTGRES_STREAMING_SPLIT = "1";
  preload.searchParams.set("streaming-split", "1");
  if (values["multiple-readers"]) {
    preload.searchParams.set("multiple-readers", "1");
  }
} else {
  preload.searchParams.set("connection", connection);
  const catalog = spawnSync(
    process.execPath,
    [
      "--import",
      fileURLToPath(new URL("./tsx.mjs", import.meta.url)),
      fileURLToPath(new URL("./generate-postgres-schema.mts", import.meta.url)),
      "--check-connection",
      connection,
    ],
    { encoding: "utf8" },
  );
  for (const output of [catalog.stdout, catalog.stderr]) {
    if (output) {
      process.stdout.write(output.replaceAll(connection, "[database connection]"));
    }
  }
  if (catalog.status !== 0) {
    process.exit(catalog.status ?? 1);
  }
}
const child = spawn(
  process.execPath,
  [
    "--import",
    fileURLToPath(new URL("./tsx.mjs", import.meta.url)),
    fileURLToPath(new URL("./test-projects.mts", import.meta.url)),
    ...targets,
    ...(reader
      ? [
          "-t",
          values["multiple-readers"] ? "pins an exported state snapshot" : splitCases,
          "--maxWorkers=1",
        ]
      : forwarded),
  ],
  {
    cwd: fileURLToPath(new URL("..", import.meta.url)),
    env: {
      ...env,
      NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ""} --import=${JSON.stringify(preload.href)}`,
    },
    stdio: ["inherit", "pipe", "pipe"],
  },
);
const endpoints = [connection, reader].filter(Boolean).toSorted((a, b) => b.length - a.length);
for (const [stream, output] of [
  [child.stdout, process.stdout],
  [child.stderr, process.stderr],
]) {
  createInterface({ input: stream }).on("line", (line) => {
    let safe = line.replaceAll(preload.href, "[database preload]");
    for (const endpoint of endpoints) {
      safe = safe.replaceAll(endpoint, "[database connection]");
    }
    output.write(`${safe}\n`);
  });
}
for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, () => child.kill(signal));
}
child.on("error", () => {
  console.error("Could not start database conformance tests.");
  process.exitCode = 1;
});
child.on("exit", (code, signal) => {
  process.exitCode = code ?? (signal === "SIGINT" ? 130 : 143);
});
