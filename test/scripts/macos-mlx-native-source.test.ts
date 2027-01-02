import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import * as artifacts from "../../scripts/lib/macos-mlx-native/artifacts.mts";
import {
  build,
  historical,
  prepareBadResolution,
  publishedInputs,
  selectedInputs,
  snapshot,
  suites,
  verifySource,
  verifyTests,
} from "../../scripts/lib/macos-mlx-native/source.mts";
import { nativeRun, nodeCommand } from "./macos-mlx-native.test-support.js";

const root = fileURLToPath(new URL("../../", import.meta.url));
const resolution = "test/fixtures/macos-mlx-native/bad.Package.resolved";
const checkout = "a".repeat(40);
const tree = "b".repeat(40);
const manifest = "apps/macos-mlx-tts/Package.swift";
const lock = "apps/macos-mlx-tts/Package.resolved";
function put(base: string, relative: string, bytes: string | Buffer) {
  const file = path.join(base, relative);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, bytes);
  return file;
}
function entry(name: string, data: Buffer) {
  return "100644 blob " + artifacts.gitBlob(data) + "\t" + name;
}

it("binds every selected input to the checkout, including both test classes and the replay lock", async () => {
  const run = nativeRun();
  const list = selectedInputs
    .map((file) => {
      const data = fs.readFileSync(path.join(root, file));
      put(run.checkout, file, data);
      return entry(file, data);
    })
    .join("\n");
  const command = vi
    .spyOn(run, "command")
    .mockImplementation(async (argv) => (argv[1] === "rev-parse" ? checkout + "\n" + tree : list));
  await expect(verifySource(run, checkout)).resolves.toMatchObject({
    sha: checkout,
    tree,
    blobs: { [resolution]: "9923235468d35fe0e7b78382e5f1f1625dabd33a" },
  });
  expect(command).toHaveBeenCalledWith(
    ["git", "ls-tree", "-r", checkout, "--", ...selectedInputs],
    30,
  );
  expect(Object.values(suites)).toHaveLength(2);
  for (const file of [...Object.values(suites), resolution]) {
    expect(selectedInputs).toContain(file);
    expect(publishedInputs).not.toContain(file);
  }
  await expect(verifySource(run, tree)).rejects.toThrow("HEAD mismatch");
  put(run.checkout, suites.MLXTTSModelConfigPreflightTests, "changed");
  await expect(verifySource(run, checkout)).rejects.toThrow("selected helper input differs");
});

it.skipIf(process.platform === "win32")(
  "acquires one missing historical commit and verifies its exact bytes without demanding later files",
  async () => {
    const run = nativeRun();
    const data = Buffer.from("committed fixture\n");
    const list = publishedInputs.map((file) => entry(file, data)).join("\n");
    const command = vi
      .spyOn(run, "command")
      .mockImplementation(async (argv) => (argv[1] === "ls-tree" ? list : tree));
    const probe = await run.capture(nodeCommand("process.exitCode=1"), 2);
    const blob = await run.capture(nodeCommand('console.log("committed fixture")'), 2);
    const capture = vi.spyOn(run, "capture").mockResolvedValueOnce(probe).mockResolvedValue(blob);
    const directory = await snapshot(run, "stable");
    const fetch = command.mock.calls[0]![0];
    expect(fetch).toEqual(
      expect.arrayContaining([
        "fetch",
        "--depth=1",
        "--no-auto-maintenance",
        "--no-write-commit-graph",
        "--no-write-fetch-head",
        "--no-tags",
        "--no-prune",
        "--no-recurse-submodules",
        "--refmap=",
      ]),
    );
    expect(fetch.slice(-2)).toEqual([
      "https://github.com/openclaw/openclaw.git",
      historical.stable,
    ]);
    for (const name of publishedInputs) {
      expect(fs.readFileSync(path.join(directory, name))).toEqual(data);
    }
    for (const name of selectedInputs.filter((file) => !publishedInputs.includes(file))) {
      expect(fs.existsSync(path.join(directory, name))).toBe(false);
    }
    expect(capture).toHaveBeenCalledTimes(1 + publishedInputs.length);
    expect(run.result.variants.stable).toMatchObject({ sha: historical.stable, tree });
    command.mockResolvedValueOnce(entry(manifest, Buffer.from("other")));
    await expect(snapshot(run, "bad")).rejects.toThrow("snapshot blob mismatch");
    expect(fs.existsSync(path.join(run.scratch, "bad", manifest))).toBe(false);
  },
);

function badReference() {
  const run = nativeRun();
  const source = path.join(run.scratch, "bad");
  const input = put(source, manifest, "fixture manifest");
  const original = put(source, lock, "fixture lock");
  const fixture = put(run.checkout, resolution, fs.readFileSync(path.join(root, resolution)));
  const digest = artifacts.digest;
  const manifestHash = "2164677fc1096873f7130346d5b595945261cf688104deaa608c02a1d2c762cf";
  const lockHash = "0be43dc0d1edf2f7ab547c5c5ed7f99ce4f9976e5b2e87a83494c6f6383af0a0";
  vi.spyOn(artifacts, "digest").mockImplementation((file) => {
    if (file === input && fs.readFileSync(input, "utf8") === "fixture manifest") {
      return manifestHash;
    }
    if (file === original && fs.readFileSync(original, "utf8") === "fixture lock") {
      return lockHash;
    }
    return digest(file);
  });
  const blobs: Record<string, string> = {
    [resolution]: "9923235468d35fe0e7b78382e5f1f1625dabd33a",
  };
  run.result.source = { sha: checkout, tree, blobs };
  run.result.variants.bad = { sha: historical.bad, blobs: { original: "preserve" } };
  return { run, source, input, original, fixture, blobs, lockHash };
}

describe("historical resolution", () => {
  it("records the original input and committed replay bytes separately", () => {
    const { run, source, input, original, fixture, lockHash } = badReference();
    prepareBadResolution(run, source, historical.bad);
    expect(fs.readFileSync(input, "utf8")).toBe("fixture manifest");
    expect(fs.readFileSync(original)).toEqual(fs.readFileSync(fixture));
    expect(run.result.variants.bad).toMatchObject({
      blobs: { original: "preserve" },
      referenceResolution: {
        historicalLockSHA256: lockHash,
        fixtureSourceSHA: checkout,
        buildLockSHA256: "ed4fbe6da8823c6f5739d495df9912b40dca9670a96ae1089c62b29d8a85ca03",
      },
    });
  });

  it.each(["revision", "manifest", "lock", "missing", "uncommitted", "canonical", "symlink"])(
    "leaves the original lock alone on a %s mismatch",
    (fault) => {
      const { run, source, input, original, fixture, blobs } = badReference();
      if (fault === "manifest") {
        fs.writeFileSync(input, "changed");
      }
      if (fault === "lock") {
        fs.writeFileSync(original, "changed");
      }
      if (fault === "uncommitted") {
        delete blobs[resolution];
      }
      if (fault === "canonical") {
        const bytes = Buffer.from(
          fs.readFileSync(fixture, "utf8").replace("eventsource", "eventSource"),
        );
        fs.writeFileSync(fixture, bytes);
        blobs[resolution] = artifacts.gitBlob(bytes);
      }
      if (fault === "missing" || fault === "symlink") {
        fs.unlinkSync(fixture);
      }
      if (fault === "symlink") {
        fs.symlinkSync(input, fixture);
      }
      const before = fs.readFileSync(original);
      expect(() =>
        prepareBadResolution(
          run,
          source,
          fault === "revision" ? historical.stable : historical.bad,
        ),
      ).toThrow();
      expect(fs.readFileSync(original)).toEqual(before);
      expect(run.result.variants.bad).not.toHaveProperty("referenceResolution");
    },
  );
});

function xctestOutput(directory: string) {
  const lines = ["Test Suite 'Selected tests' started at fixture."];
  let total = 0;
  function finish(name: string, count: number) {
    lines.push(
      "Test Suite '" + name + "' passed at fixture.",
      " Executed " + count + " tests, with 0 failures (0 unexpected) in 0 seconds",
    );
  }
  for (const [name, relative] of Object.entries(suites)) {
    const swift = fs.readFileSync(path.join(root, relative), "utf8");
    put(directory, relative, swift);
    const cases = swift
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line.startsWith("func test"))
      .map((line) => line.slice(5, line.indexOf("(")));
    total += cases.length;
    lines.push("Test Suite '" + name + "' started at fixture.");
    for (const id of cases) {
      for (const state of ["started", "passed"]) {
        lines.push(
          "Test Case '-[OpenClawMLXTTSRuntimeTests." + name + " " + id + "]' " + state + ".",
        );
      }
    }
    finish(name, cases.length);
  }
  finish("Selected tests", total);
  lines.push("Test run with 0 tests in 0 suites passed");
  return lines.join("\n");
}

function swiftFixture(name: "fixed" | "bad", mutate?: "resolve" | "build") {
  const run = nativeRun();
  put(run.checkout, manifest, "fixture manifest");
  const pins =
    name === "fixed"
      ? []
      : [
          {
            identity: "mlx-audio-swift",
            state: { revision: "6fd938669e45412f5c35e011e7086ecd20397dbd" },
          },
        ];
  const input = put(run.checkout, lock, JSON.stringify({ pins }));
  const output = xctestOutput(run.checkout);
  run.result.variants[name] = {};
  const command = vi.spyOn(run, "command").mockImplementation(async (argv) => {
    if (argv.includes("--show-bin-path")) {
      const bin = path.join(run.scratch, name + "-build/bin");
      put(
        bin,
        "mlx-swift_Cmlx.bundle/Contents/Resources/default.metallib",
        "fixture Metal library",
      );
      put(bin, "openclaw-mlx-tts", "fixture executable");
      return bin;
    }
    if (
      argv[0] === "swift" &&
      ((mutate === "resolve" && argv[1] === "package") ||
        (mutate === "build" && argv[1] === (name === "fixed" ? "test" : "build")))
    ) {
      fs.writeFileSync(input, JSON.stringify({ pins, changed: true }));
    }
    return argv[1] === "test" ? output : "fixture output";
  });
  return { run, command, output, invoke: () => build(run, name, run.checkout) };
}

describe("Swift build and XCTest evidence", () => {
  it("matches the selected methods and both suite closures, ignoring an empty Swift Testing footer", async () => {
    const { run, command, output, invoke } = swiftFixture("fixed");
    await invoke();
    const tests = command.mock.calls.find(
      ([args]) => args[0] === "swift" && args[1] === "test",
    )![0];
    const filter = new RegExp(tests[tests.indexOf("--filter") + 1]!, "u");
    for (const name of Object.keys(suites)) {
      expect("OpenClawMLXTTSRuntimeTests." + name + "/testFixture").toMatch(filter);
    }
    expect(run.result.variants.fixed).toMatchObject({
      committedResolutionMatches: true,
      tests: {
        classes: {
          MLXTTSHelperServiceTests: expect.any(Array),
          MLXTTSModelConfigPreflightTests: expect.any(Array),
        },
      },
    });
    for (const invalid of [
      output.replace("MLXTTSModelConfigPreflightTests", "WrongClass"),
      "Test run with 0 tests in 0 suites passed",
      output.replace("testValidObjectsAndArraysDoNotRecover", "testWrongMethod"),
      output.replace(/Executed \d+ tests/u, "Executed 0 tests"),
      output.replace("Test Suite 'Selected tests' passed", "missing"),
      output + "\nTest Case 'fixture' skipped.",
      output + "\n" + output,
    ]) {
      expect(() => verifyTests(run.checkout, invalid)).toThrow();
    }
  });

  it("retains the actual resolution receipt but fails when the selected lock was stale", async () => {
    const { run, command, invoke } = swiftFixture("fixed", "resolve");
    await expect(invoke()).rejects.toThrow("inputs changed");
    expect(command.mock.calls.some(([args]) => args[1] === "test")).toBe(true);
    expect(run.result.variants.fixed?.committedResolutionMatches).toBe(false);
    expect(fs.readFileSync(path.join(run.proofDir, "Package.resolved"), "utf8")).toContain(
      "changed",
    );
  });

  it("stops before building a historical resolution that changed", async () => {
    const { command, invoke } = swiftFixture("bad", "resolve");
    await expect(invoke()).rejects.toThrow("committed resolution changed");
    expect(command.mock.calls.some(([args]) => args[1] === "build")).toBe(false);
  });

  it.each(["fixed", "bad"] as const)("rejects mutations after the %s resolution", async (name) => {
    await expect(swiftFixture(name, "build").invoke()).rejects.toThrow("inputs changed");
  });
});
