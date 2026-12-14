import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { withEnvAsync } from "../test-utils/env.js";
import { mockProcessPlatform } from "../test-utils/vitest-spies.js";
import { resolveInstalledPackageFrontend } from "../update/installation-identity.js";
import { resolveOpenClawInstallationRootSync } from "./openclaw-root.js";
import {
  readPackageReleaseSlotSync,
  resolvePackageReleaseSlotForRootSync,
} from "./package-release-slot-path.js";
import {
  adoptPackageReleaseSlot,
  capturePackageReleaseSlot,
  createPackageReleasePrefix,
  readPackageReleaseIdentity,
  switchPackageReleaseLink,
} from "./package-release-slot.js";
import { createPackageReleasePrefixFixture } from "./package-release-slot.test-support.js";
import { resolveUpdateInstallRoot, updateInstallRootsMatch } from "./update-install-root.js";

let dir: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "openclaw-release-slot-"));
});
afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(dir, { recursive: true, force: true });
});

const current = () => {};

describe.skipIf(process.platform === "win32")("release slot recognition", () => {
  it("keeps the link path as the installation identity across a release switch", async () => {
    const fixture = createPackageReleasePrefixFixture(dir);
    const first = fixture.addRelease("r1", "2026.11.3");
    const second = fixture.addRelease("r2", "2026.12.1");
    fixture.linkTo("r1");

    expect(resolveUpdateInstallRoot(fixture.slot)).toBe(fixture.slot);
    expect(resolveOpenClawInstallationRootSync(first, fixture.launcher)).toBe(fixture.slot);

    const capture = await capturePackageReleaseSlot(fixture.slot);
    if (capture.kind !== "link") {
      throw new Error("expected a link");
    }
    await switchPackageReleaseLink({
      slot: fixture.slot,
      expected: capture,
      target: path.relative(fixture.globalRoot, second),
      assertCurrent: current,
    });

    expect(fs.realpathSync(fixture.slot)).toBe(second);
    expect(resolveUpdateInstallRoot(fixture.slot)).toBe(fixture.slot);
    expect(resolveUpdateInstallRoot(second)).toBe(fixture.slot);
    expect(resolveUpdateInstallRoot(first)).toBe(first);
    expect(updateInstallRootsMatch(fixture.slot, second)).toBe(true);
    expect(updateInstallRootsMatch(second, fixture.slot)).toBe(true);
    expect(updateInstallRootsMatch(fixture.slot, first)).toBe(false);
    expect(resolveOpenClawInstallationRootSync(second, fixture.launcher)).toBe(fixture.slot);
    expect(resolveOpenClawInstallationRootSync(first, fixture.launcher)).toBe(first);
  });

  it("leaves npm link checkouts, plain directories and foreign targets on their real paths", () => {
    const fixture = createPackageReleasePrefixFixture(dir);
    const checkout = path.join(fs.realpathSync(dir), "checkout");
    fs.mkdirSync(checkout);
    fs.writeFileSync(path.join(checkout, "package.json"), JSON.stringify({ name: "openclaw" }));
    fs.symlinkSync(checkout, fixture.slot);
    expect(readPackageReleaseSlotSync(fixture.slot)).toBeNull();
    expect(resolveUpdateInstallRoot(fixture.slot)).toBe(checkout);
    expect(resolveOpenClawInstallationRootSync(checkout, path.join(checkout, "openclaw.mjs"))).toBe(
      checkout,
    );

    const hidden = fixture.addRelease(".stage", "2026.12.1");
    fixture.linkTo(".stage");
    expect(readPackageReleaseSlotSync(fixture.slot)).toBeNull();
    expect(resolvePackageReleaseSlotForRootSync(hidden)).toBeNull();

    fs.rmSync(fixture.slot);
    fixture.writePlainPackage("2026.11.3");
    expect(readPackageReleaseSlotSync(fixture.slot)).toBeNull();
    expect(resolveUpdateInstallRoot(fixture.slot)).toBe(fixture.slot);
  });

  it("does not treat a release of another prefix as this prefix's release", () => {
    const fixture = createPackageReleasePrefixFixture(dir);
    const other = createPackageReleasePrefixFixture(path.join(dir, "other"));
    const foreign = other.addRelease("r1", "2026.11.3");
    fs.symlinkSync(foreign, fixture.slot);
    expect(readPackageReleaseSlotSync(fixture.slot)).toBeNull();
    expect(resolveUpdateInstallRoot(fixture.slot)).toBe(foreign);
  });
});

describe.skipIf(process.platform === "win32")("release link lifecycle", () => {
  it("refuses a switch when the link changed after capture and leaves no temporary link", async () => {
    const fixture = createPackageReleasePrefixFixture(dir);
    fixture.addRelease("r1", "2026.11.3");
    const second = fixture.addRelease("r2", "2026.12.1");
    const third = fixture.addRelease("r3", "2026.12.2");
    fixture.linkTo("r1");
    const capture = await capturePackageReleaseSlot(fixture.slot);
    if (capture.kind !== "link") {
      throw new Error("expected a link");
    }
    fixture.linkTo("r3");

    await expect(
      switchPackageReleaseLink({
        slot: fixture.slot,
        expected: capture,
        target: path.relative(fixture.globalRoot, second),
        assertCurrent: current,
      }),
    ).rejects.toThrow(/changed since it was captured/u);
    expect(fs.realpathSync(fixture.slot)).toBe(third);
    expect(fs.readdirSync(fixture.globalRoot)).toEqual(["openclaw"]);
  });

  it("checks lease ownership before the rename and keeps the old link on loss", async () => {
    const fixture = createPackageReleasePrefixFixture(dir);
    const first = fixture.addRelease("r1", "2026.11.3");
    const second = fixture.addRelease("r2", "2026.12.1");
    fixture.linkTo("r1");
    const capture = await capturePackageReleaseSlot(fixture.slot);
    if (capture.kind !== "link") {
      throw new Error("expected a link");
    }
    await expect(
      switchPackageReleaseLink({
        slot: fixture.slot,
        expected: capture,
        target: path.relative(fixture.globalRoot, second),
        assertCurrent: () => {
          throw new Error("lease lost");
        },
      }),
    ).rejects.toThrow("lease lost");
    expect(fs.realpathSync(fixture.slot)).toBe(first);
    expect(fs.readdirSync(fixture.globalRoot)).toEqual(["openclaw"]);
  });

  it("removes leftover temporary links before switching, never directories", async () => {
    const fixture = createPackageReleasePrefixFixture(dir);
    fixture.addRelease("r1", "2026.11.3");
    const second = fixture.addRelease("r2", "2026.12.1");
    fixture.linkTo("r1");
    fs.symlinkSync("missing", path.join(fixture.globalRoot, ".openclaw.release-link-1-2-aa"));
    fs.mkdirSync(path.join(fixture.globalRoot, ".openclaw.release-link-3-4-bb"));
    const capture = await capturePackageReleaseSlot(fixture.slot);
    if (capture.kind !== "link") {
      throw new Error("expected a link");
    }
    await switchPackageReleaseLink({
      slot: fixture.slot,
      expected: capture,
      target: path.relative(fixture.globalRoot, second),
      assertCurrent: current,
    });
    expect(fs.readdirSync(fixture.globalRoot).toSorted()).toEqual([
      ".openclaw.release-link-3-4-bb",
      "openclaw",
    ]);
  });

  it("removes the waiting link and its release when adoption is refused before the exchange", async () => {
    const fixture = createPackageReleasePrefixFixture(dir);
    fixture.writePlainPackage("2026.11.3", "build-old");
    const before = await capturePackageReleaseSlot(fixture.slot);

    await expect(
      adoptPackageReleaseSlot({
        slot: fixture.slot,
        releasePrefix: await createPackageReleasePrefix(fixture.prefix, "2026.11.3"),
        expected: before,
        assertCurrent: () => {
          throw new Error("lease lost");
        },
      }),
    ).rejects.toThrow("lease lost");

    expect(await capturePackageReleaseSlot(fixture.slot)).toEqual(before);
    expect(fs.readdirSync(path.join(fixture.prefix, "releases"))).toEqual([]);
    expect(fs.readdirSync(fixture.globalRoot)).toEqual(["openclaw"]);
  });

  it("keeps the leftover link when adoption can neither finish nor move the directory back", async () => {
    const fixture = createPackageReleasePrefixFixture(dir);
    fixture.writePlainPackage("2026.11.3", "build-old");
    const before = await capturePackageReleaseSlot(fixture.slot);
    mockProcessPlatform("freebsd");
    const rename = fsp.rename.bind(fsp);
    let renames = 0;
    vi.spyOn(fsp, "rename").mockImplementation(async (from, to) => {
      renames += 1;
      if (renames > 1) {
        throw Object.assign(new Error("EIO: i/o error, rename"), { code: "EIO" });
      }
      await rename(from, to);
    });

    await expect(
      adoptPackageReleaseSlot({
        slot: fixture.slot,
        releasePrefix: await createPackageReleasePrefix(fixture.prefix, "2026.11.3"),
        expected: before,
        assertCurrent: current,
      }),
    ).rejects.toThrow("EIO");
    vi.restoreAllMocks();

    expect(fs.lstatSync(fixture.slot, { throwIfNoEntry: false })).toBeUndefined();
    const leftover = fs
      .readdirSync(fixture.globalRoot)
      .find((name) => name.startsWith(".openclaw.release-link-"));
    expect(leftover).toBeDefined();
    fs.renameSync(path.join(fixture.globalRoot, leftover!), fixture.slot);
    expect(await readPackageReleaseIdentity(fixture.slot)).toMatchObject({
      identity: before.identity,
      version: "2026.11.3",
    });
  });
});

describe("Windows junction release-slot resolution", () => {
  it("resolves blocked single/chained junctions via readlink without bypassing EACCES", async () => {
    const prefix = path.join(fs.realpathSync.native(dir), "git-install");
    const releaseRoot = path.join(prefix, "releases", "2026.12.1", "openclaw");
    fs.mkdirSync(path.join(releaseRoot, "dist"), { recursive: true });
    fs.writeFileSync(
      path.join(releaseRoot, "package.json"),
      '{"name":"openclaw","version":"2026.12.1"}',
    );
    fs.writeFileSync(path.join(releaseRoot, "dist", "build-info.json"), '{"buildId":"build-win"}');
    const slot = path.join(prefix, "openclaw");
    fs.symlinkSync(releaseRoot, slot, "junction");
    const legacyDir = path.join(prefix, "lib", "node_modules");
    fs.mkdirSync(legacyDir, { recursive: true });
    const legacySlot = path.join(legacyDir, "openclaw");
    fs.symlinkSync(slot, legacySlot, "junction");
    const deniedPrefix = path.join(fs.realpathSync.native(dir), "denied-install");
    const deniedRelease = path.join(deniedPrefix, "releases", "2026.12.1", "openclaw");
    fs.mkdirSync(deniedRelease, { recursive: true });
    const deniedSlot = path.join(deniedPrefix, "openclaw");
    fs.symlinkSync(deniedRelease, deniedSlot, "junction");

    const blockedSlots = new Set([slot, legacySlot]);
    const checkBlocked = <T extends fs.PathLike>(t: T): T => {
      const code = blockedSlots.has(String(t))
        ? (["UNKNOWN", -4094] as const)
        : String(t) === deniedSlot
          ? (["EACCES", -4092] as const)
          : null;
      if (code) {
        throw Object.assign(new Error(`${code[0]}: realpath`), { code: code[0], errno: code[1] });
      }
      return t;
    };
    mockProcessPlatform("win32");
    const [realpathNative, realpathAsync, statAsync] = [
      fs.realpathSync.native,
      fsp.realpath.bind(fsp),
      fsp.stat.bind(fsp),
    ];
    vi.spyOn(fs.realpathSync, "native").mockImplementation(((t: fs.PathLike, o?: never) =>
      realpathNative(checkBlocked(t), o)) as typeof fs.realpathSync.native);
    vi.spyOn(fsp, "realpath").mockImplementation(
      (async (t: fs.PathLike, o?: never) =>
        await realpathAsync(checkBlocked(t), o)) as typeof fsp.realpath,
    );
    vi.spyOn(fsp, "stat").mockImplementation(
      (async (t: fs.PathLike, o?: never) => await statAsync(checkBlocked(t), o)) as typeof fsp.stat,
    );

    const expectedRoot = realpathNative(releaseRoot);
    const expected = { path: expectedRoot, version: "2026.12.1", build: "build-win" };
    expect(readPackageReleaseSlotSync(slot)?.releaseRoot).toBe(expectedRoot);
    expect(readPackageReleaseSlotSync(legacySlot)).toBeNull();
    expect(await readPackageReleaseIdentity(slot)).toMatchObject(expected);
    expect(await readPackageReleaseIdentity(legacySlot)).toMatchObject(expected);
    expect(await capturePackageReleaseSlot(legacySlot)).toMatchObject({
      kind: "link",
      release: expected,
    });
    await withEnvAsync({ OPENCLAW_STATE_DIR: dir }, async () => {
      expect(await resolveInstalledPackageFrontend(slot)).toBeUndefined();
      expect(await resolveInstalledPackageFrontend(legacySlot)).toBeUndefined();
    });
    expect(readPackageReleaseSlotSync(deniedSlot)).toBeNull();
    await expect(readPackageReleaseIdentity(deniedSlot)).rejects.toThrow("EACCES");
  });
});
