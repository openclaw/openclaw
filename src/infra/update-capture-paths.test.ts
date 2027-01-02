import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { assertNotUpdateCapturePath } from "./update-capture-paths.js";

const markerName = ".openclaw-private-update-capture";
const markerContent = "openclaw-private-update-capture-v1\n";
const directoryLink = process.platform === "win32" ? "junction" : "dir";
const dirs = useAutoCleanupTempDirTracker(afterEach);

let root: string;
let marker: string;
let source: string;
let stateDir: string;
const expectInvalidMarker = (file = source) =>
  expect(() => assertNotUpdateCapturePath(file, stateDir)).toThrow("Private update capture marker");
beforeEach(() => {
  root = dirs.make("capture-marker-");
  marker = path.join(root, markerName);
  source = path.join(root, "raw.txt");
  stateDir = path.join(root, "unrelated-state");
  fs.writeFileSync(source, "synthetic retained bytes");
});
afterEach(() => vi.restoreAllMocks());

it("checks absent markers and capture roots without throwing on each missing path", () => {
  const probe = vi.spyOn(fs, "lstatSync");
  assertNotUpdateCapturePath(source, stateDir);
  expect(probe.mock.results.some((result) => result.type === "throw")).toBe(false);
  fs.writeFileSync(marker, markerContent);
  expect(() => assertNotUpdateCapturePath(source, stateDir)).toThrow("Private update captures");
});

it.each(["marker", "capture root"])("refuses unreadable %s but tolerates ENOTDIR", (kind) => {
  const name = kind === "marker" ? markerName : "unrelated-state.update-captures";
  const original = fs.lstatSync.bind(fs);
  let code = "ENOTDIR";
  vi.spyOn(fs, "lstatSync").mockImplementation((file, options) => {
    if (path.basename(String(file)) === name) {
      throw Object.assign(new Error(code), { code });
    }
    return original(file, options);
  });
  assertNotUpdateCapturePath(source, stateDir);
  code = "EACCES";
  expectInvalidMarker();
});

it.each(["oversized", "dangling symlink"])("rejects %s markers", (kind) => {
  if (kind === "dangling symlink") {
    fs.symlinkSync(path.join(root, "missing"), marker);
  } else {
    fs.writeFileSync(marker, "x".repeat(4096));
  }
  expectInvalidMarker();
  expect(fs.readFileSync(source, "utf8")).toBe("synthetic retained bytes");
});

it.skipIf(process.platform === "win32")("refuses a FIFO marker without opening it", () => {
  execFileSync("mkfifo", [marker]);
  const open = vi.spyOn(fs, "openSync");
  expectInvalidMarker();
  expect(open).not.toHaveBeenCalled();
});

it("does not let a valid child marker hide a malformed ancestor marker", () => {
  fs.writeFileSync(marker, "invalid");
  const child = path.join(root, "child");
  fs.mkdirSync(child);
  fs.writeFileSync(path.join(child, markerName), markerContent);
  expectInvalidMarker(path.join(child, "raw.txt"));
});

it("refuses marker replacement during a bounded read even with identical bytes", () => {
  fs.writeFileSync(marker, markerContent);
  const original = fs.statSync(marker, { bigint: true });
  const read = fs.readSync.bind(fs);
  let replaced = false;
  vi.spyOn(fs, "readSync").mockImplementation((...args) => {
    const result = read(...args);
    const opened = fs.fstatSync(args[0], { bigint: true });
    if (!replaced && opened.dev === original.dev && opened.ino === original.ino) {
      replaced = true;
      fs.renameSync(marker, `${marker}.old`);
      fs.writeFileSync(marker, markerContent);
    }
    return result;
  });
  expectInvalidMarker();
  expect(replaced).toBe(true);
});
it.each([
  ["hop/../../hop/../raw.txt", "Private update captures are excluded"],
  ["private/raw.txt/", null],
])("resolves capture symlink target %s in filesystem order", (target, error) => {
  const privateDir = path.join(root, "private");
  fs.mkdirSync(path.join(privateDir, "child"), { recursive: true });
  fs.writeFileSync(path.join(privateDir, markerName), markerContent);
  fs.writeFileSync(path.join(privateDir, "raw.txt"), "private bytes");
  fs.symlinkSync(path.join(privateDir, "child"), path.join(root, "hop"), directoryLink);
  const alias = path.join(root, "alias");
  fs.symlinkSync(target, alias);
  const assertion = expect(() => assertNotUpdateCapturePath(alias, stateDir));
  if (error) {
    assertion.toThrow(error);
  } else {
    assertion.not.toThrow();
  }
});

it("names the path and errno when an ordinary permission error blocks the check", () => {
  const denied = path.join(root, "denied");
  fs.mkdirSync(denied);
  const target = path.join(denied, "raw.txt");
  const realLstat = fs.lstatSync.bind(fs);
  vi.spyOn(fs, "lstatSync").mockImplementation(((candidate: fs.PathLike, ...rest: unknown[]) => {
    if (String(candidate) === denied) {
      throw Object.assign(new Error(`EACCES: permission denied, lstat '${denied}'`), {
        code: "EACCES",
        path: denied,
      });
    }
    return (realLstat as (...args: unknown[]) => unknown)(candidate, ...rest);
  }) as typeof fs.lstatSync);

  let failure: unknown;
  try {
    assertNotUpdateCapturePath(target, stateDir);
  } catch (error) {
    failure = error;
  }
  expect(failure).toBeInstanceOf(Error);
  const message = (failure as Error).message;
  expect(message).toContain("Private update capture marker is unreadable; export refused.");
  expect(message).toContain(denied);
  expect(message).toContain("EACCES");
});
