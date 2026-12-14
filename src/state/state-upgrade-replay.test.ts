import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { prepareDoctorDatabaseMigrations } from "../commands/doctor-schema-migrations.js";
import { closeOpenClawStateDatabaseAsync } from "./openclaw-state-db-cache.js";
import { APPLIED_UPGRADE_PREFIX, UPGRADE_WORK_PREFIX } from "./state-upgrade-receipts.js";
import {
  inspectPendingHistoricalUpgradePlanHold,
  replayInterruptedStateUpgrade,
} from "./state-upgrade-replay.js";
import { upgradeStateOnGatewayStart } from "./state-upgrade-startup.js";

const dirs = useAutoCleanupTempDirTracker((cleanup) =>
  afterEach(async () => {
    await closeOpenClawStateDatabaseAsync();
    vi.restoreAllMocks();
    cleanup();
  }),
);

it("refuses a shipped v2026.11.10 copy-and-swap plan with HOLD, zero renames, and preserved files across replay, startup, and Doctor", async () => {
  const stateDir = dirs.make("state-upgrade-replay-historical-");
  const env = {
    OPENCLAW_STATE_DIR: stateDir,
    OPENCLAW_CONFIG_PATH: path.join(stateDir, "openclaw.json"),
  };
  const appVersion = "2026.11.10";
  const workDir = path.join(stateDir, `${UPGRADE_WORK_PREFIX}${appVersion}-123-456`);
  const shadow = path.join(workDir, "state");
  const live = path.join(stateDir, "state", "openclaw.sqlite");
  const next = path.join(shadow, "state", "openclaw.sqlite");
  const sidecar = path.join(stateDir, "upgrade-summary.json");
  const nextSidecar = path.join(shadow, "upgrade-summary.json");
  const removed = path.join(stateDir, "obsolete.txt");
  fs.mkdirSync(path.dirname(live), { recursive: true });
  fs.mkdirSync(path.dirname(next), { recursive: true });
  {
    using original = new DatabaseSync(live);
    original.exec("CREATE TABLE markers (value TEXT); INSERT INTO markers VALUES ('original');");
    using staged = new DatabaseSync(next);
    staged.exec("CREATE TABLE markers (value TEXT); INSERT INTO markers VALUES ('upgraded');");
  }
  fs.writeFileSync(nextSidecar, '{"upgraded":true}');
  fs.writeFileSync(removed, "obsolete");
  const plan = {
    appVersion,
    ops: [
      { live, next, kind: "replace" },
      { live: sidecar, next: nextSidecar, kind: "add" },
      { live: removed, kind: "remove" },
    ],
  };
  fs.writeFileSync(path.join(workDir, "plan.json"), JSON.stringify(plan));

  // Replay refuses with named HOLD before applyPlan.
  await expect(replayInterruptedStateUpgrade(env, stateDir, { info: () => {} })).rejects.toThrow(
    /HOLD:.*2026\.11\.10/u,
  );

  // Startup refuses before invoking the config guard.
  let guarded = false;
  await expect(
    upgradeStateOnGatewayStart(env, () => {
      guarded = true;
      return true;
    }),
  ).rejects.toThrow(/HOLD:.*2026\.11\.10/u);
  expect(guarded).toBe(false);

  // Doctor surfaces the same HOLD before touching any database.
  await expect(
    prepareDoctorDatabaseMigrations({
      env,
      pendingDatabasePaths: [live],
    }),
  ).rejects.toThrow(/HOLD:.*2026\.11\.10/u);

  // Zero renames, zero deletions, plan + staged files + live DB all preserved intact.
  using untouchedLive = new DatabaseSync(live, { readOnly: true });
  expect(untouchedLive.prepare("SELECT value FROM markers").all()).toEqual([{ value: "original" }]);
  using untouchedStaged = new DatabaseSync(next, { readOnly: true });
  expect(untouchedStaged.prepare("SELECT value FROM markers").all()).toEqual([
    { value: "upgraded" },
  ]);
  expect(fs.existsSync(sidecar)).toBe(false);
  expect(fs.existsSync(removed)).toBe(true);
  expect(fs.existsSync(path.join(workDir, "plan.json"))).toBe(true);
  expect(fs.existsSync(path.join(stateDir, `${APPLIED_UPGRADE_PREFIX}${appVersion}.json`))).toBe(
    false,
  );
});

it("refuses with named HOLD on EIO or invalid JSON when reading plan.json (never treats as absent)", async () => {
  const stateDir = dirs.make("state-upgrade-replay-eio-");
  const env = {
    OPENCLAW_STATE_DIR: stateDir,
    OPENCLAW_CONFIG_PATH: path.join(stateDir, "openclaw.json"),
  };
  const workDir = path.join(stateDir, `${UPGRADE_WORK_PREFIX}2026.11.10-eio`);
  fs.mkdirSync(workDir, { recursive: true });
  const planPath = path.join(workDir, "plan.json");
  fs.writeFileSync(planPath, "{ invalid json");

  // Parse error -> HOLD (unreadable), never absent.
  expect(inspectPendingHistoricalUpgradePlanHold(stateDir)).toMatch(/HOLD:.*unreadable:/u);
  await expect(replayInterruptedStateUpgrade(env, stateDir, { info: () => {} })).rejects.toThrow(
    /HOLD:.*unreadable:/u,
  );

  // Simulated EIO on fs.readFileSync -> HOLD (unreadable: EIO), never absent.
  const origReadFileSync = fs.readFileSync;
  vi.spyOn(fs, "readFileSync").mockImplementation(((target: fs.PathOrFileDescriptor, ...rest) => {
    if (typeof target === "string" && target === planPath) {
      const eio = Object.assign(new Error("EIO: i/o error, read"), { code: "EIO" });
      throw eio;
    }
    return (origReadFileSync as (...args: unknown[]) => unknown)(target, ...rest);
  }) as typeof fs.readFileSync);

  expect(inspectPendingHistoricalUpgradePlanHold(stateDir)).toMatch(/HOLD:.*unreadable:.*EIO/u);
  await expect(replayInterruptedStateUpgrade(env, stateDir, { info: () => {} })).rejects.toThrow(
    /HOLD:.*unreadable:.*EIO/u,
  );
  await expect(
    prepareDoctorDatabaseMigrations({
      env,
      pendingDatabasePaths: [],
    }),
  ).rejects.toThrow(/HOLD:.*unreadable:.*EIO/u);
});

it("points historical HOLD messages at an existing docs file and verified heading anchor", () => {
  const stateDir = dirs.make("state-upgrade-replay-doc-anchor-");
  const workDir = path.join(stateDir, `${UPGRADE_WORK_PREFIX}2026.11.10-doc`);
  fs.mkdirSync(workDir, { recursive: true });
  const planPath = path.join(workDir, "plan.json");

  const assertDocAnchorExists = (message: string | undefined) => {
    expect(message).toBeDefined();
    const match = message?.match(/\b(docs\/[^\s#)]+)#([a-z0-9-]+)\b/u);
    expect(match).not.toBeNull();
    const docRelPath = match?.[1];
    const anchor = match?.[2];
    expect(docRelPath).toBeDefined();
    expect(anchor).toBeDefined();
    if (!docRelPath || !anchor) {
      throw new Error("Expected doc path and anchor in HOLD message");
    }
    const docAbsPath = path.join(process.cwd(), docRelPath);
    expect(fs.existsSync(docAbsPath)).toBe(true);
    const markdown = fs.readFileSync(docAbsPath, "utf8");
    const headingSlugs = new Set(
      markdown
        .split(/\r?\n/u)
        .map((line) => line.match(/^#{1,6}\s+(.+?)\s*$/u)?.[1])
        .filter((heading): heading is string => typeof heading === "string")
        .map((heading) =>
          heading
            .toLowerCase()
            .replace(/[^a-z0-9\s-]/gu, "")
            .trim()
            .replace(/\s+/gu, "-"),
        ),
    );
    const hasExplicitAnchor = markdown.includes(`id="${anchor}"`);
    expect(headingSlugs.has(anchor) || hasExplicitAnchor).toBe(true);
  };

  // Readable plan HOLD message
  fs.writeFileSync(planPath, JSON.stringify({ appVersion: "2026.11.10", ops: [] }));
  assertDocAnchorExists(inspectPendingHistoricalUpgradePlanHold(stateDir));

  // Unreadable/malformed plan HOLD message
  fs.writeFileSync(planPath, "{ invalid json");
  assertDocAnchorExists(inspectPendingHistoricalUpgradePlanHold(stateDir));

  // Recovery doc clearly distinguishes offline archive activation from stopped-set-image undo
  // and preserves whole families including shared sidecars and configured/registered agent paths.
  const docAbsPath = path.join(process.cwd(), "docs/cli/doctor/sqlite-maintenance.md");
  const markdown = fs.readFileSync(docAbsPath, "utf8");
  const sectionStart = markdown.indexOf("## Historical upgrade plan recovery");
  expect(sectionStart).toBeGreaterThan(-1);
  const section = markdown.slice(sectionStart);
  expect(section).toMatch(/openclaw backup restore\b[^\n]*--target\b/u);
  expect(section).toMatch(/staging/iu);
  expect(section).toMatch(/offline activation/iu);
  expect(section).toMatch(/stopped-set[- ]image undo/iu);
  expect(section).toMatch(/agentDir|configured\/registered/iu);
});

it.runIf(
  process.platform !== "win32" && typeof process.getuid === "function" && process.getuid() !== 0,
)(
  "refuses with named HOLD on EACCES when stateDir or its parent directory is not searchable (never treats as absent)",
  async () => {
    const outer = dirs.make("state-upgrade-replay-eacces-");
    const lockedParent = path.join(outer, "locked-parent");
    const stateDir = path.join(lockedParent, "state-root");
    const workDir = path.join(stateDir, `${UPGRADE_WORK_PREFIX}2026.11.10-eacces`);
    fs.mkdirSync(workDir, { recursive: true });
    fs.writeFileSync(
      path.join(workDir, "plan.json"),
      JSON.stringify({ appVersion: "2026.11.10", ops: [] }),
    );
    const env = {
      OPENCLAW_STATE_DIR: stateDir,
      OPENCLAW_CONFIG_PATH: path.join(outer, "openclaw.json"),
    };

    // Proven ENOENT under a searchable parent -> no HOLD.
    expect(
      inspectPendingHistoricalUpgradePlanHold(path.join(outer, "genuinely-missing")),
    ).toBeUndefined();

    // Non-searchable parent directory -> EACCES must fail closed with named HOLD.
    fs.chmodSync(lockedParent, 0o000);
    try {
      expect(inspectPendingHistoricalUpgradePlanHold(stateDir)).toMatch(/HOLD:.*Cannot inspect/u);
      await expect(
        replayInterruptedStateUpgrade(env, stateDir, { info: () => {} }),
      ).rejects.toThrow(/HOLD:.*Cannot inspect/u);
      let guarded = false;
      await expect(
        upgradeStateOnGatewayStart(env, () => {
          guarded = true;
          return true;
        }),
      ).rejects.toThrow(/HOLD:.*Cannot inspect/u);
      expect(guarded).toBe(false);
    } finally {
      fs.chmodSync(lockedParent, 0o700);
    }

    // Non-readable stateDir itself -> EACCES must also fail closed with named HOLD.
    fs.chmodSync(stateDir, 0o000);
    try {
      expect(inspectPendingHistoricalUpgradePlanHold(stateDir)).toMatch(/HOLD:.*Cannot inspect/u);
    } finally {
      fs.chmodSync(stateDir, 0o700);
    }
  },
);

it("ignores a readable regular file prefixed with .upgrade- while failing closed on a symlink entry", () => {
  const stateDir = dirs.make("state-upgrade-replay-regfile-");
  fs.writeFileSync(path.join(stateDir, `${UPGRADE_WORK_PREFIX}incomplete`), "not a directory");
  expect(inspectPendingHistoricalUpgradePlanHold(stateDir)).toBeUndefined();

  fs.symlinkSync(
    path.join(stateDir, `${UPGRADE_WORK_PREFIX}incomplete`),
    path.join(stateDir, `${UPGRADE_WORK_PREFIX}symlink`),
  );
  expect(inspectPendingHistoricalUpgradePlanHold(stateDir)).toMatch(/HOLD:.*unreadable:/u);
});
