import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import fsPromises from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { withEnvAsync } from "../test-utils/env.js";
import { readPackageReleaseLeases } from "./package-release-lease.js";
import { startPackageReleaseLeaseHolder } from "./package-release-lease.test-support.js";
import {
  collectPackageReleases,
  listPackageReleases,
  PACKAGE_RELEASE_MIN_AGE_MS,
} from "./package-release-retention.js";
import {
  capturePackageReleaseSlot,
  isOpenClawOwnedPackagePrefix,
  readPackageReleaseIdentity,
  resolvePackageReleaseTarget,
  switchPackageReleaseLink,
} from "./package-release-slot.js";
import { createPackageReleasePrefixFixture } from "./package-release-slot.test-support.js";
import { createUpdateRunRecordFixture } from "./update-run-record.test-support.js";

let dir: string;
beforeEach(() => {
  dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "openclaw-release-retention-")));
});
afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

const noOpenRuns = async () => [];
const LEASED_MANIFEST = JSON.stringify({
  name: "openclaw",
  version: "1.0.0",
  openclaw: { releaseLeaseProtocol: 1 },
});
const releasesOf = (prefix: string) =>
  fs
    .readdirSync(path.join(prefix, "releases"))
    .filter((name) => !name.startsWith("."))
    .toSorted();

async function switchTo(
  fixture: ReturnType<typeof createPackageReleasePrefixFixture>,
  root: string,
) {
  const capture = await capturePackageReleaseSlot(fixture.slot);
  if (capture.kind !== "link") {
    throw new Error("expected a link");
  }
  await switchPackageReleaseLink({
    slot: fixture.slot,
    expected: capture,
    target: path.relative(fixture.globalRoot, root),
    assertCurrent: () => {},
  });
}

function createGitRepository() {
  const repo = path.join(dir, "repo");
  fs.mkdirSync(repo);
  const git = (...args: string[]) =>
    execFileSync(
      "git",
      [
        "-c",
        "core.hooksPath=/dev/null",
        "-c",
        "commit.gpgsign=false",
        "-c",
        "user.name=Test",
        "-c",
        "user.email=test@example.com",
        "-C",
        repo,
        ...args,
      ],
      {
        encoding: "utf8",
        env: {
          ...process.env,
          GIT_DIR: undefined,
          GIT_COMMON_DIR: undefined,
          GIT_WORK_TREE: undefined,
        },
      },
    );
  git("init", "--quiet");
  fs.writeFileSync(path.join(repo, "package.json"), LEASED_MANIFEST);
  fs.writeFileSync(path.join(repo, ".gitignore"), "node_modules/\ndist/\n");
  git("add", ".");
  git("commit", "--quiet", "-m", "fixture");
  return { repo, git };
}

describe.skipIf(process.platform === "win32")("release collection", () => {
  it("reclaims only surplus published builds through a symlinked prefix", async () => {
    const fixture = createPackageReleasePrefixFixture(dir);
    const prefix = path.join(dir, "alias");
    fs.symlinkSync(fixture.prefix, prefix);
    const container = (id: string) => path.join(fixture.prefix, "releases", id);
    const surplus = [randomUUID(), "git-abc123", "2026.12.1.42"];
    const kept = [
      "selected",
      "running",
      "previous",
      "source",
      "from",
      "to",
      "stage",
      "retired",
      "bound",
      "repair",
      "private",
      "linked",
      "unleased",
      ".staging-new",
    ];
    for (const id of [...surplus, ...kept]) {
      fixture.addRelease(id, "2026.12.1");
    }
    const root = fixture.releaseRoot;
    for (const id of surplus) {
      fs.writeFileSync(path.join(root(id), "package.json"), LEASED_MANIFEST);
    }
    const archive = path.join(dir, "archive.tgz");
    const link = path.join(prefix, "releases", "source", "link.tgz");
    fs.writeFileSync(archive, "archive");
    fs.symlinkSync(archive, link);
    fs.writeFileSync(path.join(root("private"), "package.json"), '{"name":"other"}');
    const linked = path.join(root("linked"), "package.json");
    fs.unlinkSync(linked);
    fs.symlinkSync(path.join(root("selected"), "package.json"), linked);
    const identity = { dev: 1, ino: 2, birthtimeMs: 3 };
    const manifestSha256 = "a".repeat(64);
    const location = { stateDir: dir, configPath: path.join(dir, "config.json") };
    const run = createUpdateRunRecordFixture("active", {
      status: "running",
      phase: "staging",
      finishedAtMs: null,
      origin: {
        packageRelease: {
          slot: fixture.slot,
          from: await readPackageReleaseIdentity(root("from")),
          to: await readPackageReleaseIdentity(root("to")),
        },
        packageStage: { prefix: container("stage"), packageRoot: root("stage"), identity },
        updateRecoveryCapture: {
          manifestSha256,
          configWrites: [],
          status: "pending",
          retirement: {
            ...location,
            directory: dir,
            installRoot: root("retired"),
            identity,
            outcome: "committed",
          },
          forwardResolution: {
            kind: "forward-resolved",
            completedAtMs: 3,
            binding: {
              ...location,
              runId: "active",
              failedAtMs: 2,
              manifestSha256,
              candidateSha256: null,
              preparedSha256: null,
              installRoot: root("bound"),
            },
            repair: {
              root: root("repair"),
              packageSha256: manifestSha256,
              node: process.execPath,
              nodeVersion: process.versions.node,
              build: "fixture",
              artifact: {
                rootIdentity: "fixture",
                module: path.join(root("repair"), "module.js"),
                entry: path.join(root("repair"), "openclaw.mjs"),
                inventorySha256: manifestSha256,
                executableIdentity: "node",
                executableSha256: manifestSha256,
              },
            },
          },
        },
      },
    });
    fixture.linkTo("running");
    const stop = await startPackageReleaseLeaseHolder(root("running"));
    try {
      await switchTo(fixture, root("selected"));
      const now = Date.now();
      const future = new Date(now + 5_000);
      fs.utimesSync(container("git-abc123"), future, future);
      const options = {
        prefix,
        slot: fixture.slot,
        now,
        reclaimSurplus: true,
        keep: [path.join(prefix, "releases", "previous"), link],
      };
      expect(
        await collectPackageReleases({
          ...options,
          readOpenRuns: async () =>
            Array.from({ length: 100 }, (_, i) => ({ ...run, runId: String(i) })),
        }),
      ).toMatchObject({ removed: [], warnings: [expect.stringContaining("100")] });
      const result = await collectPackageReleases({ ...options, readOpenRuns: async () => [run] });
      expect(result.warnings).toEqual([]);
      expect(fs.readFileSync(link, "utf8")).toBe("archive");
      expect(result.removed.toSorted()).toEqual(surplus.map(container).toSorted());
      for (const id of kept) {
        expect(fs.existsSync(root(id)), id).toBe(true);
      }
    } finally {
      await stop();
    }
  });

  it.each(["leased", "selected"])(
    "unlocks a Git release %s during retirement and retires it once free",
    async (race) => {
      const prefix = path.join(dir, "prefix");
      const slot = path.join(prefix, "openclaw");
      const container = path.join(prefix, "releases", "git-unused");
      const checkout = path.join(container, "openclaw");
      const selected = path.join(prefix, "releases", "selected", "openclaw");
      fs.mkdirSync(selected, { recursive: true });
      fs.symlinkSync(selected, slot);
      const { git } = createGitRepository();
      git("worktree", "add", "--quiet", "--detach", checkout);
      const admin = git("-C", checkout, "rev-parse", "--absolute-git-dir").trim();
      const lease = path.join(
        prefix,
        "releases",
        ".leases",
        "git-unused",
        `${process.pid}-unknown-abcd`,
      );
      const open = fs.openSync;
      const spy = vi.spyOn(fs, "openSync").mockImplementation((...args) => {
        const fd = open(...args);
        if (args[0] === path.join(admin, "locked") && args[1] === "wx") {
          if (race === "selected") {
            fs.unlinkSync(slot);
            fs.symlinkSync(checkout, slot);
          } else {
            fs.mkdirSync(path.dirname(lease), { recursive: true });
            fs.writeFileSync(lease, "");
          }
        }
        return fd;
      });
      const collect = () =>
        collectPackageReleases({ prefix, slot, reclaimSurplus: true, readOpenRuns: noOpenRuns });
      expect(await collect().finally(() => spy.mockRestore())).toEqual({
        removed: [],
        warnings: [],
      });
      expect(fs.existsSync(path.join(admin, "locked"))).toBe(false);
      expect(fs.existsSync(path.join(checkout, "package.json"))).toBe(true);
      if (race === "selected") {
        expect(fs.realpathSync(slot)).toBe(checkout);
        fs.unlinkSync(slot);
        fs.symlinkSync(selected, slot);
      } else {
        fs.unlinkSync(lease);
      }
      expect(await collect()).toEqual({ removed: [container], warnings: [] });
      expect(git("worktree", "list", "--porcelain")).not.toContain(checkout);
    },
  );

  it.each(["aliases", "lock", "publication", "repair", "missing"] as const)(
    "retires only collectible Git worktrees and preserves locks and outside checkouts (%s)",
    async (race) => {
      const { repo, git } = createGitRepository();

      const prefix = path.join(dir, "prefix");
      const releasePrefix = (id: string) => path.join(prefix, "releases", id);
      const root = (id: string) =>
        id === "raced"
          ? path.join(releasePrefix(id), "lib", "node_modules", "openclaw")
          : path.join(releasePrefix(id), "openclaw");
      for (const id of ["old", "selected", "young", "locked", ".staging-killed"]) {
        git("worktree", "add", "--quiet", "--detach", root(id), "HEAD");
      }
      fs.symlinkSync(path.relative(prefix, root("selected")), path.join(prefix, "openclaw"));
      fs.mkdirSync(path.join(root("old"), "node_modules"));
      fs.writeFileSync(
        path.join(root("old"), "node_modules", "fixture"),
        "ignored build dependency",
      );
      fs.writeFileSync(
        path.join(root("old"), "untracked-build-output"),
        "existing release artifact",
      );
      const legacyAlias = path.join(releasePrefix("old"), "lib", "node_modules", "openclaw");
      fs.mkdirSync(path.dirname(legacyAlias), { recursive: true });
      fs.symlinkSync(root("old"), legacyAlias);
      git("worktree", "lock", root("locked"));

      const outside = path.join(dir, "outside", "openclaw");
      const missing = path.join(dir, "missing");
      git("worktree", "add", "--quiet", "--detach", outside, "HEAD");
      git("worktree", "add", "--quiet", "--detach", missing, "HEAD");
      fs.rmSync(missing, { recursive: true });
      fs.mkdirSync(releasePrefix("alias"));
      fs.symlinkSync(outside, root("alias"));
      const broken = path.join(dir, "broken");
      fs.mkdirSync(broken);
      fs.writeFileSync(path.join(broken, ".git"), "gitdir: missing\n");
      fs.mkdirSync(releasePrefix("broken-alias"));
      fs.symlinkSync(broken, root("broken-alias"));
      fs.mkdirSync(root("forged"), { recursive: true });
      fs.copyFileSync(path.join(outside, ".git"), path.join(root("forged"), ".git"));
      const outsideAdmin = git("-C", outside, "rev-parse", "--absolute-git-dir").trim();
      fs.mkdirSync(path.join(outside, "nested"));
      fs.symlinkSync(path.join(outside, "nested"), path.join(root("forged"), "redirect"));
      const outsideBacklink = `${root("forged")}/${race === "missing" ? "absent" : "redirect"}/..`;
      fs.writeFileSync(path.join(outsideAdmin, "gitdir"), `${outsideBacklink}/.git\n`);
      if (race === "missing") {
        expect(() => fs.realpathSync.native(outsideBacklink)).toThrow();
      } else {
        expect(fs.realpathSync.native(outsideBacklink)).toBe(outside);
      }
      const interrupted = path.join(prefix, "releases", ".collecting-interrupted-deadbeef");
      const retired = path.join(prefix, "releases", ".collecting-retired-deadbeef");
      for (const id of ["interrupted", "retired"]) {
        git("worktree", "add", "--quiet", "--detach", root(id), "HEAD");
      }
      const interruptedAdmin = git(
        "-C",
        root("interrupted"),
        "rev-parse",
        "--absolute-git-dir",
      ).trim();
      for (const [id, hidden] of [
        ["interrupted", interrupted],
        ["retired", retired],
      ] as const) {
        fs.renameSync(releasePrefix(id), hidden);
      }
      git("worktree", "add", "--quiet", "--force", "--detach", root("interrupted"), "HEAD");
      const replacementAdmin = git(
        "-C",
        root("interrupted"),
        "rev-parse",
        "--absolute-git-dir",
      ).trim();
      fs.writeFileSync(path.join(root("interrupted"), "replacement"), "must survive collection");
      git("worktree", "add", "--quiet", "--detach", root("partial"), "HEAD");
      const partialAdmin = git("-C", root("partial"), "rev-parse", "--absolute-git-dir").trim();
      const partial = path.join(prefix, "releases", ".collecting-partial-deadbeef");
      fs.renameSync(releasePrefix("partial"), partial);
      fs.unlinkSync(path.join(partialAdmin, "commondir"));
      git("worktree", "add", "--quiet", "--detach", root("reused"), "HEAD");
      const reusedAdmin = git("-C", root("reused"), "rev-parse", "--absolute-git-dir").trim();
      const reused = path.join(prefix, "releases", ".collecting-reused-deadbeef");
      fs.renameSync(releasePrefix("reused"), reused);
      git("worktree", "remove", "--", root("reused"));
      git("worktree", "add", "--quiet", "--detach", root("reused"), "HEAD");
      expect(git("-C", root("reused"), "rev-parse", "--absolute-git-dir").trim()).toBe(reusedAdmin);
      fs.writeFileSync(path.join(root("reused"), "replacement"), "must retain reused registration");
      const quarantineAlias = path.join(prefix, "releases", ".collecting-alias-deadbeef");
      fs.symlinkSync(path.dirname(outside), quarantineAlias);
      const racedRepo = path.join(dir, "raced-repo");
      git("init", "--quiet", racedRepo);
      git("-C", racedRepo, "commit", "--quiet", "--allow-empty", "-m", "fixture");
      git("-C", racedRepo, "worktree", "add", "--quiet", "--detach", root("raced"), "HEAD");
      const racedAdmin = git("-C", root("raced"), "rev-parse", "--absolute-git-dir").trim();
      fs.symlinkSync(root("raced"), path.join(releasePrefix("raced"), "openclaw"));
      const stagingRoot = (id: string) =>
        path.join(prefix, "releases", `.staging-${id}`, "openclaw");
      for (const id of ["unrepaired", "pruned"]) {
        git("worktree", "add", "--quiet", "--detach", stagingRoot(id), "HEAD");
        fs.renameSync(path.dirname(stagingRoot(id)), releasePrefix(id));
      }
      const unrepairedAdmin = git(
        "-C",
        root("unrepaired"),
        "rev-parse",
        "--absolute-git-dir",
      ).trim();
      git("worktree", "remove", "--", stagingRoot("pruned"));
      git("worktree", "remove", "--", root("retired"));
      const past = new Date(Date.now() - 2 * PACKAGE_RELEASE_MIN_AGE_MS);
      for (const id of [
        "old",
        "selected",
        "locked",
        "alias",
        "broken-alias",
        "forged",
        "unrepaired",
        "pruned",
        ".staging-killed",
        ...(race === "publication" || race === "missing" ? [] : ["raced"]),
      ]) {
        fs.utimesSync(releasePrefix(id), past, past);
      }

      if (race === "publication" || race === "repair" || race === "missing") {
        fs.writeFileSync(
          path.join(root("raced"), "replacement"),
          "must retain inspected successor",
        );
      }
      const administrationFd = fs.openSync(racedAdmin, fs.constants.O_RDONLY);
      let replaced = false;
      let inspections = 0;
      const replaceCheckout = () => {
        git("-C", racedRepo, "worktree", "remove", "--", root("raced"));
        git("-C", racedRepo, "worktree", "add", "--quiet", "--detach", root("raced"), "HEAD");
        expect(git("-C", root("raced"), "rev-parse", "--absolute-git-dir").trim()).toBe(racedAdmin);
        fs.writeFileSync(
          path.join(root("raced"), "replacement"),
          "must retain inspected successor",
        );
        replaced = true;
      };
      const lstat = fsPromises.lstat;
      const statSpy = vi.spyOn(fsPromises, "lstat").mockImplementation(async (...args) => {
        if (
          race === "aliases" &&
          args[0] === path.join(root("raced"), ".git") &&
          ++inspections === 2
        ) {
          replaceCheckout();
        }
        return lstat(...args);
      });
      const open = fs.openSync;
      const openSpy = vi.spyOn(fs, "openSync").mockImplementation((...args) => {
        if (
          race === "lock" &&
          !replaced &&
          args[0] === path.join(racedAdmin, "locked") &&
          args[1] === "wx"
        ) {
          replaceCheckout();
        }
        return open(...args);
      });
      const reassigned = path.join(dir, "reassigned");
      const rename = fsPromises.rename;
      const renameSpy = vi.spyOn(fsPromises, "rename").mockImplementation(async (...args) => {
        await rename(...args);
        if (race === "repair" && args[0] === releasePrefix("raced")) {
          fs.renameSync(path.join(String(args[1]), "lib", "node_modules", "openclaw"), reassigned);
          git("-C", racedRepo, "worktree", "repair", reassigned);
          replaced = true;
        }
      });
      const outcome = await withEnvAsync(
        { GIT_DIR: path.join(dir, "absent-git-dir"), GIT_COMMON_DIR: repo, GIT_WORK_TREE: repo },
        () =>
          collectPackageReleases({
            slot: path.join(prefix, "openclaw"),
            prefix,
            readOpenRuns: noOpenRuns,
          }),
      ).finally(() => {
        statSpy.mockRestore();
        openSpy.mockRestore();
        renameSpy.mockRestore();
        fs.closeSync(administrationFd);
      });
      expect(replaced).toBe(race !== "publication" && race !== "missing");
      const registrations = git("worktree", "list", "--porcelain", "-z")
        .split("\0")
        .filter((field) => field.startsWith("worktree "))
        .map((field) => field.slice("worktree ".length));
      expect(registrations).not.toContain(root("old"));
      expect(registrations).not.toContain(root(".staging-killed"));
      expect(registrations.filter((rootPath) => rootPath === root("interrupted"))).toHaveLength(1);
      expect(fs.existsSync(interruptedAdmin)).toBe(false);
      expect(fs.existsSync(replacementAdmin)).toBe(true);
      expect(fs.readFileSync(path.join(root("interrupted"), "replacement"), "utf8")).toBe(
        "must survive collection",
      );
      const survivingRacedRoot = race === "repair" ? reassigned : root("raced");
      expect(git("-C", racedRepo, "worktree", "list", "--porcelain")).toContain(survivingRacedRoot);
      expect(fs.existsSync(path.join(racedAdmin, "gitdir"))).toBe(true);
      expect(fs.existsSync(path.join(racedAdmin, "locked"))).toBe(false);
      expect(fs.readFileSync(path.join(survivingRacedRoot, "replacement"), "utf8")).toBe(
        "must retain inspected successor",
      );
      expect.soft(registrations).toContain(outsideBacklink);
      expect(fs.existsSync(path.join(outsideAdmin, "gitdir"))).toBe(true);
      expect(git("-C", outside, "rev-parse", "--is-inside-work-tree").trim()).toBe("true");
      expect(registrations.filter((rootPath) => rootPath === root("reused"))).toHaveLength(1);
      expect(fs.existsSync(reusedAdmin)).toBe(true);
      expect(fs.readFileSync(path.join(root("reused"), "replacement"), "utf8")).toBe(
        "must retain reused registration",
      );
      expect(fs.existsSync(reused)).toBe(true);
      expect(fs.lstatSync(quarantineAlias).isSymbolicLink()).toBe(true);
      expect(registrations).not.toContain(root("retired"));
      expect(fs.existsSync(interrupted)).toBe(false);
      expect(fs.existsSync(retired)).toBe(false);
      expect(fs.existsSync(path.join(partial, "openclaw", ".git"))).toBe(true);
      expect(fs.existsSync(path.join(partialAdmin, "gitdir"))).toBe(true);
      expect(fs.existsSync(root("old"))).toBe(false);
      for (const kept of [root("selected"), root("young"), root("locked")]) {
        expect(registrations).toContain(kept);
        expect(fs.existsSync(path.join(kept, "package.json"))).toBe(true);
      }
      expect(fs.existsSync(path.join(outside, "package.json"))).toBe(true);
      expect(registrations).toContain(missing);
      expect(registrations).toContain(stagingRoot("unrepaired"));
      expect(fs.existsSync(unrepairedAdmin)).toBe(true);
      expect(registrations).not.toContain(stagingRoot("pruned"));
      expect(fs.existsSync(root("unrepaired"))).toBe(false);
      expect(fs.existsSync(root("pruned"))).toBe(false);
      expect(fs.existsSync(root("forged"))).toBe(true);
      expect(fs.readFileSync(path.join(broken, ".git"), "utf8")).toBe("gitdir: missing\n");
      expect(outcome.removed.toSorted()).toEqual(
        ["alias", "broken-alias", "old", "unrepaired", "pruned", ".staging-killed"]
          .map(releasePrefix)
          .toSorted(),
      );
      expect(outcome.warnings).toHaveLength(race === "publication" || race === "missing" ? 6 : 7);
      expect(outcome.warnings).toEqual(
        expect.arrayContaining([
          expect.stringContaining(releasePrefix("forged")),
          expect.stringContaining(releasePrefix("locked")),
          expect.stringContaining(partial),
          expect.stringContaining(reused),
          expect.stringContaining(quarantineAlias),
          expect.stringContaining(stagingRoot("unrepaired")),
          ...(race === "publication" || race === "missing"
            ? []
            : [expect.stringContaining(releasePrefix("raced"))]),
        ]),
      );
    },
  );

  it("removes only releases deselected more than a day ago that nothing names", async () => {
    const fixture = createPackageReleasePrefixFixture(dir);
    fixture.addRelease("old", "2026.10.9");
    fixture.addRelease("named", "2026.11.1");
    fixture.addRelease("previous", "2026.11.3");
    const selected = fixture.addRelease("selected", "2026.12.1");
    fixture.linkTo("previous");
    const installed = new Date(Date.now() - 30 * PACKAGE_RELEASE_MIN_AGE_MS);
    fs.utimesSync(path.join(fixture.prefix, "releases", "previous"), installed, installed);
    await switchTo(fixture, selected);
    const openRun = createUpdateRunRecordFixture("active", {
      origin: {
        packageRelease: {
          slot: fixture.slot,
          from: await readPackageReleaseIdentity(fixture.releaseRoot("named")),
          to: await readPackageReleaseIdentity(selected),
        },
      },
    });
    fs.mkdirSync(path.join(fixture.prefix, "releases", ".collecting-x-00"));
    const past = new Date(Date.now() - 2 * PACKAGE_RELEASE_MIN_AGE_MS);
    for (const id of ["old", "named"]) {
      fs.utimesSync(path.join(fixture.prefix, "releases", id), past, past);
    }

    const soon = await collectPackageReleases({
      slot: fixture.slot,
      prefix: fixture.prefix,
      readOpenRuns: async () => [openRun],
      now: Date.now() + 60 * 60 * 1000,
    });
    expect(soon.removed).toEqual([path.join(fixture.prefix, "releases", "old")]);
    expect(releasesOf(fixture.prefix)).toEqual(["named", "previous", "selected"]);
    expect(fs.existsSync(path.join(fixture.prefix, "releases", ".collecting-x-00"))).toBe(false);

    const later = await collectPackageReleases({
      slot: fixture.slot,
      prefix: fixture.prefix,
      readOpenRuns: async () => [openRun],
      now: Date.now() + PACKAGE_RELEASE_MIN_AGE_MS + 60_000,
    });
    expect(later.removed).toEqual([path.join(fixture.prefix, "releases", "previous")]);
    expect(releasesOf(fixture.prefix)).toEqual(["named", "selected"]);
  });

  it("removes what a killed update staged once it is a day old", async () => {
    const fixture = createPackageReleasePrefixFixture(dir);
    fixture.addRelease("selected", "2026.12.1");
    fixture.linkTo("selected");
    const releases = path.join(fixture.prefix, "releases");
    const past = new Date(Date.now() - 2 * PACKAGE_RELEASE_MIN_AGE_MS);
    for (const id of [".staging-old", ".staging-young", ".collecting-.staging-x-00", ".trial"]) {
      fs.mkdirSync(path.join(releases, id, "npm-prefix"), { recursive: true });
    }
    for (const id of [".staging-old", ".trial"]) {
      fs.utimesSync(path.join(releases, id), past, past);
    }

    const outcome = await collectPackageReleases({
      slot: fixture.slot,
      prefix: fixture.prefix,
      readOpenRuns: noOpenRuns,
    });

    expect(outcome).toEqual({ removed: [path.join(releases, ".staging-old")], warnings: [] });
    expect(fs.readdirSync(releases).toSorted()).toEqual([".staging-young", ".trial", "selected"]);
  });

  it("keeps a release a live process leases, and collects it after the lease is released", async () => {
    const fixture = createPackageReleasePrefixFixture(dir);
    const running = fixture.addRelease("running", "2026.11.3");
    const next = fixture.addRelease("next", "2026.12.1");
    fixture.linkTo("running");
    const later = Date.now() + PACKAGE_RELEASE_MIN_AGE_MS + 60_000;
    const collect = () =>
      collectPackageReleases({
        slot: fixture.slot,
        prefix: fixture.prefix,
        readOpenRuns: noOpenRuns,
        now: later,
      });

    const leaseDir = path.join(fixture.prefix, "releases", ".leases", "running");
    const first = await startPackageReleaseLeaseHolder(running);
    let second: (() => Promise<void>) | undefined;
    try {
      second = await startPackageReleaseLeaseHolder(running);
      expect(fs.readdirSync(leaseDir)).toHaveLength(2);
      await switchTo(fixture, next);
      await first();
      expect((await collect()).removed).toEqual([]);
      expect(
        (await listPackageReleases(fixture.slot)).find(({ id }) => id === "running"),
      ).toMatchObject({ selected: false, leased: true, version: "2026.11.3" });
    } finally {
      await Promise.all([first(), second?.()]);
    }
    expect(fs.readdirSync(leaseDir)).toEqual([]);
    expect((await collect()).removed).toEqual([path.join(fixture.prefix, "releases", "running")]);
  });

  it("keeps everything when open update runs cannot be read", async () => {
    const fixture = createPackageReleasePrefixFixture(dir);
    fixture.addRelease("old", "2026.10.9");
    fixture.addRelease("selected", "2026.12.1");
    fixture.linkTo("selected");
    const outcome = await collectPackageReleases({
      slot: fixture.slot,
      prefix: fixture.prefix,
      readOpenRuns: async () => {
        throw new Error("database busy");
      },
      now: Date.now() + PACKAGE_RELEASE_MIN_AGE_MS + 60_000,
    });
    expect(outcome).toEqual({
      removed: [],
      warnings: [expect.stringContaining("database busy")],
    });
    expect(releasesOf(fixture.prefix)).toEqual(["old", "selected"]);
  });

  it("collects nothing when the package path is not a release link", async () => {
    const fixture = createPackageReleasePrefixFixture(dir);
    fixture.addRelease("orphan", "2026.10.9");
    fixture.writePlainPackage("2026.11.3");
    const outcome = await collectPackageReleases({
      slot: fixture.slot,
      prefix: fixture.prefix,
      readOpenRuns: noOpenRuns,
      now: Date.now() + PACKAGE_RELEASE_MIN_AGE_MS + 60_000,
    });
    expect(outcome.removed).toEqual([]);
    expect(releasesOf(fixture.prefix)).toEqual(["orphan"]);
  });

  it("leases a retained release after its link selects another, but not hidden or unlinked trees", async () => {
    const fixture = createPackageReleasePrefixFixture(dir);
    const retained = fixture.addRelease("retained", "2026.12.1");
    const hidden = fixture.addRelease(".staging-pending", "2026.12.2");
    fixture.addRelease("selected", "2026.11.3");
    fixture.linkTo("selected");
    const unlinked = createPackageReleasePrefixFixture(path.join(dir, "unlinked"));
    const orphan = unlinked.addRelease("orphan", "2026.12.1");
    const stops = [];
    try {
      for (const root of [hidden, orphan, retained]) {
        stops.push(await startPackageReleaseLeaseHolder(root));
      }
      expect(fs.readdirSync(path.join(fixture.prefix, "releases", ".leases"))).toEqual([
        "retained",
      ]);
      expect(readPackageReleaseLeases(fixture.prefix, "retained").live).toBe(1);
      expect(fs.existsSync(path.join(unlinked.prefix, "releases", ".leases"))).toBe(false);
    } finally {
      for (const stop of stops) {
        await stop();
      }
    }
  });
});

describe.skipIf(process.platform === "win32")("which installations get release directories", () => {
  it("selects install-cli and durable copies, and leaves other prefixes on the swap", () => {
    const state = path.join(dir, "state");
    const installCli = createPackageReleasePrefixFixture(
      path.join(dir, "cli", "tools", "node-v24.22.1"),
    );
    const tools = path.join(dir, "home", "tools");
    fs.mkdirSync(tools, { recursive: true });
    fs.renameSync(installCli.prefix, path.join(tools, "node-v24.22.1"));
    fs.symlinkSync("node-v24.22.1", path.join(tools, "node"));
    const cliPackage = path.join(tools, "node-v24.22.1", "lib", "node_modules", "openclaw");
    fs.mkdirSync(cliPackage);
    expect(resolvePackageReleaseTarget(cliPackage, { OPENCLAW_STATE_DIR: state })).toEqual({
      slot: cliPackage,
      prefix: path.join(tools, "node-v24.22.1"),
    });

    const durable = path.join(state, "npm", "lib", "node_modules", "openclaw");
    fs.mkdirSync(durable, { recursive: true });
    expect(isOpenClawOwnedPackagePrefix(path.join(state, "npm"), state)).toBe(true);
    expect(resolvePackageReleaseTarget(durable, { OPENCLAW_STATE_DIR: state })?.slot).toBe(durable);

    for (const prefix of [
      path.join(dir, "usr-local"),
      path.join(dir, ".nvm", "versions", "node", "v24.22.1"),
    ]) {
      const packageRoot = path.join(prefix, "lib", "node_modules", "openclaw");
      fs.mkdirSync(packageRoot, { recursive: true });
      expect(resolvePackageReleaseTarget(packageRoot, { OPENCLAW_STATE_DIR: state })).toBeNull();
    }
    expect(
      resolvePackageReleaseTarget(path.join(dir, "missing", "lib", "node_modules", "openclaw"), {
        OPENCLAW_STATE_DIR: state,
      }),
    ).toBeNull();
    fs.rmSync(path.join(tools, "node"));
    expect(resolvePackageReleaseTarget(cliPackage, { OPENCLAW_STATE_DIR: state })).toBeNull();
  });
});

it.each(["flat", "nested"] as const)(
  "retains %s prepared PostgreSQL anchors until their database images are retired",
  async (layout) => {
    const fixture = createPackageReleasePrefixFixture(dir);
    fixture.addRelease("selected", "2026.12.14");
    fixture.addRelease("prepared", "2026.12.14");
    fixture.linkTo("selected");
    const release = path.join(fixture.prefix, "releases", "prepared");
    const recovery = path.join(
      layout === "flat" ? release : path.dirname(fixture.releaseRoot("prepared")),
      ".postgres-recovery",
    );
    fs.mkdirSync(recovery);
    fs.writeFileSync(path.join(recovery, "receipts.sqlite"), "retained evidence");
    const result = await collectPackageReleases({
      prefix: fixture.prefix,
      slot: fixture.slot,
      readOpenRuns: noOpenRuns,
      now: Date.now() + PACKAGE_RELEASE_MIN_AGE_MS + 1_000,
    });
    expect(result.removed).not.toContain(release);
    expect(
      result.warnings.some((warning) => warning.includes("prepared PostgreSQL recovery")),
    ).toBe(true);
    expect(fs.readFileSync(path.join(recovery, "receipts.sqlite"), "utf8")).toBe(
      "retained evidence",
    );
  },
);
