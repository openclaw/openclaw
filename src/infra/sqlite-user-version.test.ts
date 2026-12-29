import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, expect, it, vi } from "vitest";

const install = vi.hoisted(() => ({ root: null as string | null, container: false }));
vi.mock("./openclaw-root.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./openclaw-root.js")>();
  return {
    ...actual,
    resolveOpenClawPackageRootSync: (
      options: Parameters<typeof actual.resolveOpenClawPackageRootSync>[0],
    ) => install.root ?? actual.resolveOpenClawPackageRootSync(options),
  };
});
vi.mock("./container-environment.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./container-environment.js")>()),
  isContainerEnvironment: () => install.container,
}));

vi.mock("../version.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../version.js")>();
  return { ...actual, resolveRuntimeServiceCommit: () => "aaaaaaa" };
});
import { OpenClawDatabaseSchemaPreflightError } from "../state/openclaw-database-preflight.messages.js";
import { VERSION } from "../version.js";
import { enableNodeSqliteKyselyStatementCache } from "./kysely-sync-cache-state.js";
import {
  createNewerSqliteSchemaVersionError,
  readSqliteUserVersion,
  writeSqliteUserVersion,
} from "./sqlite-user-version.js";

afterEach(() => {
  install.root = null;
  install.container = false;
  vi.unstubAllEnvs();
});

const npmRoot = "npm/lib/node_modules/openclaw";
const steps =
  "npm install -g openclaw@9999.1.1 --allow-scripts=openclaw\nopenclaw node install --force\n";
const switched = "node-runtime/service/9999.1.1/lib/node_modules/openclaw";

type RefusalCase = {
  name: string;
  root: string;
  starts?: string;
  profile?: string;
  container?: boolean;
  unreadable?: boolean;
  readOnly?: boolean;
  writer?: string;
  commands?: string;
};

it.runIf(process.platform !== "win32").for<RefusalCase>([
  { name: "switched npm node", root: npmRoot, starts: switched, commands: steps },
  {
    name: "switched npm node with a profile",
    root: npmRoot,
    starts: switched,
    profile: "work",
    commands: steps.replace("openclaw node", "openclaw --profile work node"),
  },
  { name: "npm node with a leftover copy", root: npmRoot, starts: `../${npmRoot}` },
  { name: "npm Gateway without a node service", root: npmRoot },
  { name: "the switched copy itself", root: `state/${switched}`, starts: switched },
  {
    name: "pnpm",
    root: "pnpm/global/5/.pnpm/openclaw@1/node_modules/openclaw",
    starts: switched,
  },
  { name: "Bun", root: ".bun/install/global/node_modules/openclaw", starts: switched },
  { name: "Git checkout or app", root: "src/openclaw", starts: switched },
  { name: "container", root: npmRoot, starts: switched, container: true },
  { name: "unreadable service", root: npmRoot, starts: switched, unreadable: true },
  { name: "npm folder without write access", root: npmRoot, starts: switched, readOnly: true },
  { name: "development writer", root: npmRoot, starts: switched, writer: "9999.1.1-dev.1" },
])("names only steps that fit the install: $name", (test, context) => {
  context.skip(test.readOnly === true && process.getuid?.() === 0, "root can write everywhere");
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "openclaw-refusal-"));
  try {
    const state = path.join(home, "state");
    const units = path.join(home, ".config/systemd/user");
    install.root = path.join(home, test.root);
    install.container = test.container ?? false;
    fs.mkdirSync(install.root, { recursive: true });
    fs.mkdirSync(path.join(state, switched), { recursive: true });
    fs.mkdirSync(units, { recursive: true });
    vi.stubEnv("HOME", home);
    vi.stubEnv("XDG_CONFIG_HOME", undefined);
    vi.stubEnv("OPENCLAW_PROFILE", test.profile);
    vi.stubEnv("OPENCLAW_CONTAINER_HINT", undefined);
    if (test.starts) {
      const unit = path.join(
        units,
        `openclaw-node${test.profile ? `-${test.profile}` : ""}.service`,
      );
      if (test.unreadable) {
        fs.mkdirSync(unit);
      } else {
        const entry = path.join(state, test.starts, "openclaw.mjs");
        fs.writeFileSync(unit, `[Service]\nExecStart=/usr/bin/node ${entry} node run\n`);
      }
    }
    if (test.readOnly) {
      fs.chmodSync(path.dirname(install.root), 0o555);
    }
    const { message } = createNewerSqliteSchemaVersionError(
      "OpenClaw state database",
      path.join(state, "state/openclaw.sqlite"),
      12,
      11,
      test.writer ?? "9999.1.1",
    );
    expect(message).not.toContain("openclaw update");
    if (test.commands) {
      expect(message).toContain(`\n${test.commands}`);
    } else {
      expect(message).not.toMatch(/npm install|node install/);
      expect(message.includes("https://docs.openclaw.ai/install.")).toBe(!test.writer);
    }
  } finally {
    if (test.readOnly) {
      fs.chmodSync(path.join(home, path.dirname(test.root)), 0o755);
    }
    fs.rmSync(home, { recursive: true, force: true });
  }
});

it("writes signed 32-bit versions inside a transaction and rejects values that SQLite would truncate", () => {
  using db = new DatabaseSync(":memory:");
  db.exec("BEGIN");
  for (const version of [0, 7, 2147483647]) {
    writeSqliteUserVersion(db, version);
    expect(readSqliteUserVersion(db)).toBe(version);
  }
  for (const version of [-1, 1.5, 2147483648, Number.NaN, Number.POSITIVE_INFINITY]) {
    expect(() => writeSqliteUserVersion(db, version)).toThrow(RangeError);
    expect(readSqliteUserVersion(db)).toBe(2147483647);
  }
  db.exec("ROLLBACK");
  expect(readSqliteUserVersion(db)).toBe(0);
});

it.each([false, true])(
  "reads fresh versions and only reuses statements when enabled=%s",
  (cacheEnabled) => {
    using db = new DatabaseSync(":memory:");
    if (cacheEnabled) {
      enableNodeSqliteKyselyStatementCache(db);
    }
    const prepare = vi.spyOn(db, "prepare");
    expect(readSqliteUserVersion(db)).toBe(0);
    for (const version of [5, 3, 0]) {
      db.exec(`PRAGMA user_version = ${version}`);
      expect(readSqliteUserVersion(db)).toBe(version);
    }
    db.exec("BEGIN; PRAGMA user_version = 9");
    expect(readSqliteUserVersion(db)).toBe(9);
    db.exec("ROLLBACK");
    expect(readSqliteUserVersion(db)).toBe(0);
    if (cacheEnabled) {
      expect(prepare.mock.calls.length).toBeLessThan(6);
    } else {
      expect(prepare).toHaveBeenCalledTimes(6);
    }
  },
);

it.each(["runtime", "doctor-maintenance"] as const)("handles %s writers", (kind) => {
  for (const writer of ["9999.1.1", VERSION, "2000.1.1", "2026.11.6-dev.1", undefined]) {
    const newer = writer === "9999.1.1";
    const error = createNewerSqliteSchemaVersionError("db", "/tmp/db", 12, 11, writer, kind);

    expect(error.name).toBe("SqliteSchemaVersionError");
    expect(error.message).toContain("https://docs.openclaw.ai/reference/database-schemas");
    expect(error.message).toMatch(/uses newer schema version 12; this build supports 11/);
    expect(error.message).toContain(`OpenClaw ${VERSION} (aaaaaaa) installed at `);
    expect(error.message).toContain("supports schema 12 or newer");
    expect(error.message).toMatch(/restore your pre-update backup.*openclaw backup create/);
    expect(error.message).not.toMatch(/Do not downgrade|Upgrade OpenClaw/);
    expect(error.message.includes("newer than this Gateway")).toBe(newer);
    expect(error.message).not.toContain("doctor --fix");
    const writerShown =
      kind === "runtime" ? Boolean(writer) : Boolean(writer) && writer !== VERSION;
    expect(error.message.includes("It was written")).toBe(writerShown);
    expect(error.message.includes("a different build with a newer schema")).toBe(
      writerShown && !newer,
    );
    if (kind === "runtime") {
      const preflight = new OpenClawDatabaseSchemaPreflightError([
        {
          kind: "state",
          path: "/tmp/test.sqlite",
          foundVersion: 12,
          supportedVersion: 11,
          writerAppVersion: writer,
        },
      ]);
      expect(preflight.message.includes("newer than this Gateway")).toBe(newer);
      expect(preflight.message.includes("Use the newer install")).toBe(newer);
      expect(preflight.message.includes("Use a build that supports these schemas")).toBe(!newer);
      expect(preflight.message).not.toContain("at least as new as the writer");
    }
  }
});
