import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { collectPackageReleases, listPackageReleases } from "./package-release-retention.js";
import { readPackageReleaseSlotSync } from "./package-release-slot-path.js";
import { capturePackageReleaseSlot, switchPackageReleaseLink } from "./package-release-slot.js";
import {
  openPackageActivationJournal,
  resolvePackageActivationAnchor,
  resolvePackageActivationJournalPath,
} from "./package-update-activation-journal.js";
import { createPackageActivationLifetimeFixture } from "./package-update-activation-lifetime.test-support.js";
import {
  assertNoPendingPackageActivation,
  runPackageActivationRecovery,
} from "./package-update-activation.js";
import {
  killAtEveryBoundary,
  packageVersion as version,
  runSwitch,
  type KillSweepChildEnv,
  type KillSweepTools as Tools,
} from "./package-update-kill-sweep.test-support.js";
import { stagePackageRelease } from "./package-update-release-switch.test-support.js";
import type { PackageUpdateTransaction } from "./package-update-swap-contract.js";
import { swapStagedPackageInstall } from "./package-update-swap.js";
import { expectedPathExchangeRoute } from "./path-exchange.test-support.js";

let dir: string;
beforeEach(() => {
  dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "openclaw-release-crash-")));
});
afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

async function adoptAtEveryBoundary(tools?: Tools) {
  const sweep = await killAtEveryBoundary(dir, "plain", tools);
  const { complete } = sweep;
  const retained = fs
    .readdirSync(path.join(complete.prefix, "releases"))
    .filter((id) => id.startsWith("2026.11.3-"))
    .map((id) => path.join(complete.prefix, "releases", id, "lib", "node_modules", "openclaw"));
  expect(readPackageReleaseSlotSync(complete.slot)?.releaseRoot).toBe(complete.candidate);
  expect(retained.map(version)).toEqual(["2026.11.3"]);
  expect(fs.readdirSync(complete.globalRoot)).toEqual(["openclaw"]);
  return sweep;
}

describe.skipIf(process.platform === "win32")("release switch killed by SIGKILL", () => {
  it("before the temporary link: the old release stays selected and nothing is pending", async () => {
    const state = await runSwitch(dir, "before-temporary-link", "linked");
    expect(readPackageReleaseSlotSync(state.slot)?.releaseRoot).toBe(state.previous);
    expect(state.temporaryLinks()).toEqual([]);
    expect(version(state.candidate)).toBe("2026.12.1");
  });

  it("after the temporary link and before the rename: the next switch removes the leftover", async () => {
    const state = await runSwitch(dir, "before-rename", "linked");
    expect(readPackageReleaseSlotSync(state.slot)?.releaseRoot).toBe(state.previous);
    expect(state.temporaryLinks()).toHaveLength(1);

    const capture = await capturePackageReleaseSlot(state.slot);
    if (capture.kind !== "link") {
      throw new Error("expected the old link");
    }
    await switchPackageReleaseLink({
      slot: state.slot,
      expected: capture,
      target: path.relative(state.globalRoot, state.candidate),
      assertCurrent: () => {},
    });
    expect(readPackageReleaseSlotSync(state.slot)?.releaseRoot).toBe(state.candidate);
    expect(state.temporaryLinks()).toEqual([]);
  });

  it("after the rename and before confirmation: the link names the complete candidate", async () => {
    const state = await runSwitch(dir, "after-rename", "linked");
    expect(readPackageReleaseSlotSync(state.slot)?.releaseRoot).toBe(state.candidate);
    expect(version(state.slot)).toBe("2026.12.1");
    expect(state.temporaryLinks()).toEqual([]);
    const capture = await capturePackageReleaseSlot(state.slot);
    if (capture.kind !== "link") {
      throw new Error("expected the candidate link");
    }
    await switchPackageReleaseLink({
      slot: state.slot,
      expected: capture,
      target: path.relative(state.globalRoot, state.previous),
      assertCurrent: () => {},
    });
    expect(version(state.slot)).toBe("2026.11.3");
  });

  it.runIf(expectedPathExchangeRoute)(
    "at every boundary of an adoption: the package path serves a complete package",
    async () => {
      const { labels, killed, detail } = await adoptAtEveryBoundary();

      expect(killed.filter((run) => run.installed === null).map((run) => run.label)).toEqual([]);
      const switched = labels.findLastIndex((label) => label.startsWith("rename "));
      expect(killed.map((run) => run.installed)).toEqual(
        labels.map((_, index) => (index < switched ? "2026.11.3" : "2026.12.1")),
      );
      expect(labels.filter((label) => /^(start|end) /u.test(label))).toHaveLength(2);
      expect(detail).toContain(`by an atomic exchange (${expectedPathExchangeRoute})`);
    },
  );

  it("without an exchange tool: only the instant between the two renames has no package", async () => {
    const { killed, detail } = await adoptAtEveryBoundary("missing");
    expect(detail).toMatch(/two renames \(atomic exchange unavailable: .*ENOENT/u);

    const broken = killed.filter((run) => run.installed === null);
    expect(broken.map((run) => run.label)).toEqual([
      "rename lib/node_modules/openclaw -> releases/2026.11.3/lib/node_modules/openclaw",
    ]);
    const state = broken[0]!.state;
    expect(fs.lstatSync(state.slot, { throwIfNoEntry: false })).toBeUndefined();
    const [leftover] = state.temporaryLinks();
    expect(leftover).toBeDefined();
    fs.renameSync(path.join(state.globalRoot, leftover!), state.slot);
    expect(readPackageReleaseSlotSync(state.slot)).not.toBeNull();
    expect(version(state.slot)).toBe("2026.11.3");
    expect(fs.readlinkSync(path.join(state.prefix, "bin", "openclaw"))).toBe(
      "../lib/node_modules/openclaw/openclaw.mjs",
    );
  });

  it("before the exchange: the next update adopts again and collection removes the leftover", async () => {
    const state = await runSwitch(dir, "after-waiting-link", "plain");
    const releases = path.join(state.prefix, "releases");
    const leftover = fs.readdirSync(releases).find((id) => id.startsWith("2026.11.3-"))!;
    const waiting = path.join(releases, leftover, "lib", "node_modules", "openclaw");
    expect(fs.lstatSync(waiting).isSymbolicLink()).toBe(true);
    expect(fs.existsSync(waiting)).toBe(false);
    expect(version(state.slot)).toBe("2026.11.3");

    const next = await stagePackageRelease(
      { prefix: state.prefix, globalRoot: state.globalRoot, slot: state.slot },
      "2026.12.2",
    );
    const result = await swapStagedPackageInstall({ ...next, onTransaction: () => {} });

    expect(result.status).toBe("committed");
    expect(version(state.slot)).toBe("2026.12.2");
    const listed = await listPackageReleases(state.slot);
    expect(new Set(listed.map((release) => release.version))).toEqual(
      new Set(["2026.11.3", "2026.12.1", "2026.12.2"]),
    );
    expect(listed.map((release) => release.id)).not.toContain(leftover);
    const collected = await collectPackageReleases({
      slot: state.slot,
      prefix: state.prefix,
      readOpenRuns: async () => [],
      now: Date.now() + 2 * 24 * 60 * 60 * 1000,
    });
    expect(collected.warnings).toEqual([]);
    expect(collected.removed).toContain(path.join(releases, leftover));
    expect(fs.existsSync(path.join(releases, leftover))).toBe(false);
  });
});

describe.skipIf(process.platform === "win32")("package swap killed by SIGKILL", () => {
  const backups = (globalRoot: string) =>
    fs
      .readdirSync(globalRoot)
      .filter((name) => name.startsWith(".openclaw.package-backup-"))
      .map((name) => path.join(globalRoot, name));
  const launcherTarget = (prefix: string) => fs.realpathSync(path.join(prefix, "bin", "openclaw"));

  it.runIf(expectedPathExchangeRoute)(
    "at every boundary: the package path serves a complete package",
    async () => {
      const { labels, killed, complete, detail } = await killAtEveryBoundary(dir, "swap");

      expect(killed.filter((run) => run.installed === null).map((run) => run.label)).toEqual([]);
      expect(labels.filter((label) => /^(start|end) /u.test(label))).toHaveLength(2);
      const started = labels.findIndex((label) => label.startsWith("start "));
      const ended = labels.findIndex((label) => label.startsWith("end "));
      expect(killed.map((run) => run.installed)).toEqual(
        labels.map((_, index) => (index < ended ? "2026.11.3" : "2026.12.1")),
      );
      expect(detail).toContain(`by an atomic exchange (${expectedPathExchangeRoute})`);
      const preserved = labels.findLastIndex((label) => label.includes("update-recovery"));
      expect(preserved).toBeGreaterThan(-1);
      expect(preserved).toBeLessThan(started);
      const recovery = path.join(complete.root, "state", "update-recovery");
      const [bundle] = fs.readdirSync(recovery);
      expect(
        fs.readFileSync(path.join(recovery, bundle!, "files", "dist", "build-info.json"), "utf8"),
      ).toContain("build-old");
      expect(backups(complete.globalRoot).map(version)).toEqual(["2026.11.3"]);
    },
  );

  it.runIf(expectedPathExchangeRoute)(
    "before the exchange: the old package serves and the next verified swap removes the leftover",
    async () => {
      const complete = await runSwitch(path.join(dir, "complete"), "complete", "swap");
      const staged = complete.events.find((event) =>
        event.label?.endsWith("-> lib/node_modules/.openclaw.package-backup"),
      );
      const state = await runSwitch(dir, `boundary:${staged?.boundary}`, "swap");
      expect(version(state.slot)).toBe("2026.11.3");
      expect(backups(state.globalRoot).map(version)).toEqual(["2026.12.1"]);

      const next = await stagePackageRelease(
        { prefix: state.prefix, globalRoot: state.globalRoot, slot: state.slot },
        "2026.12.2",
        undefined,
        path.join(state.globalRoot, ".openclaw.update-stage-next"),
      );
      let transaction: PackageUpdateTransaction | undefined;
      const result = await swapStagedPackageInstall({
        ...next,
        onTransaction: (issued) => {
          transaction = issued;
        },
      });
      if (result.status !== "committed" || !transaction) {
        throw new Error(`expected a committed swap with a transaction: ${result.status}`);
      }
      expect(await transaction.complete({ activationVerified: true }, () => {})).toBeUndefined();
      expect(version(state.slot)).toBe("2026.12.2");
      expect(backups(state.globalRoot)).toEqual([]);
    },
  );

  it("without an exchange tool: only the instant between the two renames has no package", async () => {
    const { killed, detail } = await killAtEveryBoundary(dir, "swap", "missing");
    expect(detail).toMatch(/two moves \(atomic exchange unavailable: .*ENOENT/u);

    const broken = killed.filter((run) => run.installed === null);
    expect(broken.map((run) => run.label)).toEqual([
      "rename lib/node_modules/openclaw -> lib/node_modules/.openclaw.package-backup",
    ]);
    const state = broken[0]!.state;
    expect(fs.lstatSync(state.slot, { throwIfNoEntry: false })).toBeUndefined();
    fs.renameSync(backups(state.globalRoot)[0]!, state.slot);
    expect(version(state.slot)).toBe("2026.11.3");
    expect(launcherTarget(state.prefix)).toBe(path.join(state.slot, "openclaw.mjs"));
  });

  it.each(expectedPathExchangeRoute ? [undefined, "missing" as const] : ["missing" as const])(
    "after a failed verification: rollback restores the previous package (exchange tools: %s)",
    async (tools) => {
      const state = await runSwitch(dir, "complete", "swap", { tools, verification: "fails" });

      const outcome = state.events.at(-1);
      expect(outcome?.detail).toContain(tools ? "by two moves" : "by an atomic exchange");
      expect(outcome?.rollback).toEqual({ exitCode: 0, error: null });
      expect(version(state.slot)).toBe("2026.11.3");
      expect(fs.readFileSync(path.join(state.slot, "dist", "build-info.json"), "utf8")).toContain(
        "build-old",
      );
      expect(launcherTarget(state.prefix)).toBe(path.join(state.slot, "openclaw.mjs"));
      expect(fs.readdirSync(state.globalRoot).toSorted()).toEqual([
        ".openclaw.update-stage-fixture",
        "openclaw",
      ]);
    },
  );
});

describe.skipIf(process.platform === "win32")("journaled publication killed by SIGKILL", () => {
  const fixtures = createPackageActivationLifetimeFixture();
  let journal: { root: string; env: KillSweepChildEnv };
  beforeEach(() => {
    const { root, childGuardEnv } = fixtures.setup();
    journal = { root, env: childGuardEnv };
  });
  afterEach(() => fixtures.cleanup());
  const anchored = (name: string) => `lib/node_modules/.openclaw.package-activation/${name}`;
  const read = (slot: string) =>
    openPackageActivationJournal(resolvePackageActivationAnchor(slot), { readOnly: true }).read();

  async function recover(slot: string) {
    const anchor = resolvePackageActivationAnchor(slot);
    if (!fs.existsSync(resolvePackageActivationJournalPath(anchor))) {
      expect(() => assertNoPendingPackageActivation(slot)).not.toThrow();
      return undefined;
    }
    const operation = read(slot).descriptor.operationId;
    const repair = () => runPackageActivationRecovery(anchor, "repair", operation);
    const layout = () => ({
      record: { ...read(slot), revision: 0 },
      beside: fs.readdirSync(path.dirname(slot)).toSorted(),
      anchor: fs.readdirSync(anchor).toSorted(),
      serves: version(slot),
    });
    const repaired = await repair();
    const settled = layout();
    if (repaired.phase === "aborted") {
      await expect(repair()).rejects.toThrow("Forward publication is disarmed (aborted).");
    } else {
      expect(await repair()).toEqual(repaired);
    }
    expect(layout()).toEqual(settled);
    expect(await runPackageActivationRecovery(anchor, "retire", operation)).toMatchObject({
      phase: "complete",
    });
    expect(fs.existsSync(anchor)).toBe(false);
    expect(() => assertNoPendingPackageActivation(slot)).not.toThrow();
    return repaired.phase;
  }

  it.runIf(expectedPathExchangeRoute)(
    "at every boundary: the package path serves a complete package and recovery settles it",
    { timeout: 300_000 },
    () =>
      fixtures.lifetime.run(async () => {
        const { labels, killed, detail } = await killAtEveryBoundary(
          journal.root,
          "journal",
          undefined,
          journal.env,
        );

        expect(killed.filter((run) => run.installed === null).map((run) => run.label)).toEqual([]);
        expect(labels.filter((label) => /^(start|end) /u.test(label))).toHaveLength(2);
        const ended = labels.findIndex((label) => label.startsWith("end "));
        const serves = labels.map((_, index) => (index < ended ? "2026.11.3" : "2026.12.1"));
        expect(killed.map((run) => run.installed)).toEqual(serves);
        expect(detail).toContain(`published by an atomic exchange (${expectedPathExchangeRoute})`);
        const waiting = labels.indexOf(
          `rename ${anchored("candidate")} -> ${anchored("previous")}`,
        );
        expect(waiting).toBe(ended - 2);
        expect(read(killed[waiting]!.state.slot)).toMatchObject({
          phase: "publishing",
          intent: { kind: "publish" },
          publications: [],
        });
        const preserved = labels.findLastIndex((label) => label.includes("update-recovery"));
        expect(preserved).toBeGreaterThan(-1);
        expect(preserved).toBeLessThan(waiting - 1);

        const published = labels.findIndex((label) => label.startsWith("renameSync "));
        const outcomes: Array<string | undefined> = [];
        for (const run of killed) {
          outcomes.push(await recover(run.state.slot));
        }
        expect(outcomes).toEqual(
          labels.map((_, index) =>
            index < published ? undefined : index < ended ? "aborted" : "publication-complete",
          ),
        );
        expect(killed.map((run) => version(run.state.slot))).toEqual(serves);
      }),
  );

  it(
    "without an exchange tool: only the instant between the two moves has no package",
    { timeout: 300_000 },
    () =>
      fixtures.lifetime.run(async () => {
        const { killed, detail } = await killAtEveryBoundary(
          journal.root,
          "journal",
          "missing",
          journal.env,
        );
        expect(detail).toMatch(/two moves \(atomic exchange unavailable: .*ENOENT/u);

        const broken = killed.filter((run) => run.installed === null);
        expect(broken.map((run) => run.label)).toEqual([
          `rename lib/node_modules/openclaw -> ${anchored("previous")}`,
          "journal commit",
        ]);
        for (const run of broken) {
          expect(() => assertNoPendingPackageActivation(run.state.slot)).toThrow(/incomplete/u);
          expect(await recover(run.state.slot)).toBe("publication-complete");
          expect(version(run.state.slot)).toBe("2026.12.1");
        }
      }),
  );

  it.each(expectedPathExchangeRoute ? [undefined, "missing" as const] : ["missing" as const])(
    "after a failed verification: rollback restores the previous package (exchange tools: %s)",
    (tools) =>
      fixtures.lifetime.run(async () => {
        const state = await runSwitch(journal.root, "complete", "journal", {
          tools,
          verification: "fails",
          env: journal.env,
        });

        const outcome = state.events.at(-1);
        expect(outcome?.detail).toContain(tools ? "by two moves" : "by an atomic exchange");
        expect(outcome?.rollback).toEqual({ exitCode: 0, error: null });
        expect(version(state.slot)).toBe("2026.11.3");
        expect(fs.realpathSync(path.join(state.prefix, "bin", "openclaw"))).toBe(
          path.join(state.slot, "openclaw.mjs"),
        );
        expect(read(state.slot).phase).toBe("rolled-back");
        const anchor = resolvePackageActivationAnchor(state.slot);
        const operation = read(state.slot).descriptor.operationId;
        expect(await runPackageActivationRecovery(anchor, "retire", operation)).toMatchObject({
          phase: "complete",
        });
        expect(fs.existsSync(anchor)).toBe(false);
        expect(version(state.slot)).toBe("2026.11.3");
      }),
  );
});
