import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { bad, digest, gitBlob, object, parseObject, sha256, stable } from "./artifacts.mts";
import type { NativeRun, Source, Variant } from "./run.mts";

const pkg = "apps/macos-mlx-tts";
const proto = "apps/shared/OpenClawMLXTTSProtocol";
export const publishedInputs = [
  pkg + "/Package.swift",
  pkg + "/Package.resolved",
  pkg + "/Sources/OpenClawMLXTTSHelper/main.swift",
  pkg + "/Sources/OpenClawMLXTTSRuntime/MLXTTSHelperService.swift",
  proto + "/Sources/OpenClawMLXTTSProtocol/MLXTTSProtocol.swift",
];
const testsDir = pkg + "/Tests/OpenClawMLXTTSRuntimeTests/";
export const suites = {
  MLXTTSHelperServiceTests: testsDir + "MLXTTSHelperServiceTests.swift",
  MLXTTSModelConfigPreflightTests: testsDir + "MLXTTSModelConfigPreflightTests.swift",
};
const resolutionFile = "test/fixtures/macos-mlx-native/bad.Package.resolved";
export const selectedInputs = [
  ...publishedInputs,
  pkg + "/Sources/OpenClawMLXTTSRuntime/MLXTTSModelConfigPreflight.swift",
  ...Object.values(suites),
  resolutionFile,
];
const originalManifest = "2164677fc1096873f7130346d5b595945261cf688104deaa608c02a1d2c762cf";
const originalLock = "0be43dc0d1edf2f7ab547c5c5ed7f99ce4f9976e5b2e87a83494c6f6383af0a0";
const replayLock = "ed4fbe6da8823c6f5739d495df9912b40dca9670a96ae1089c62b29d8a85ca03";
const audioRevisions = {
  stable: "3506fb93cc3b9e4a642079d5384eaca0373962e6",
  bad: "6fd938669e45412f5c35e011e7086ecd20397dbd",
};
export const historical = { stable, bad };
export type Baseline = keyof typeof historical;

export function verifyTests(source: string, output: string) {
  const classes: Record<string, string[]> = {};
  let testCount = 0;
  for (const [name, relative] of Object.entries(suites)) {
    const swift = fs.readFileSync(path.join(source, relative), "utf8");
    const methods = Array.from(swift.matchAll(/^\s+func (test\w+)\(/gmu), (match) => match[1]!);
    assert(
      methods.length && new Set(methods).size === methods.length,
      name + ": missing or duplicate source test methods",
    );
    classes[name] = methods;
    testCount += methods.length;
    const opening = "Test Suite '" + name + "' started";
    const closing = "Test Suite '" + name + "' passed";
    const start = output.indexOf(opening);
    const end = output.indexOf(closing);
    assert(
      start >= 0 &&
        start < end &&
        output.lastIndexOf(opening) === start &&
        output.lastIndexOf(closing) === end,
      name + ": missing or repeated XCTest suite execution",
    );
    const pattern = new RegExp(
      "Test Case '-\\[(?:\\w+\\.)?" + name + " (test\\w+)\\]' (started|passed|failed|skipped)",
      "gu",
    );
    const events = Array.from(output.slice(start, end).matchAll(pattern));
    for (const state of ["started", "passed"]) {
      const actual = events.filter((match) => match[2] === state).map((match) => match[1]);
      assert.deepEqual(
        actual.toSorted(),
        methods.toSorted(),
        name + ": wrong or zero XCTest methods",
      );
    }
    const summary = output.slice(end).split("\n", 2)[1] ?? "";
    assert(
      new RegExp(
        "\\bExecuted " + methods.length + " tests?, with 0 failures \\(0 unexpected\\)",
        "u",
      ).test(summary),
      name + ": wrong XCTest suite count",
    );
  }
  assert(!/^Test Case .+ (?:failed|skipped)\b/mu.test(output), "selected XCTest failed or skipped");
  const finalCount = new RegExp(
    "Test Suite '(?:Selected tests|All tests)' passed[^\\n]*\\n\\s*Executed " +
      testCount +
      " tests?, with 0 failures \\(0 unexpected\\)",
    "u",
  );
  assert(finalCount.test(output), "missing selected XCTest aggregate closure");
  return { classes, testCount, outputSHA256: sha256(output) };
}

function entries(output: string) {
  return output.split("\n").map((line) => {
    const match = /^(100644|100755) blob ([a-f0-9]{40})\t([^\t\n]+)$/u.exec(line);
    assert(match, "unexpected snapshot entry");
    const [, mode, blob, relative] = match;
    assert(
      blob &&
        relative &&
        path.normalize(relative) === relative &&
        !path.isAbsolute(relative) &&
        !relative.startsWith("../"),
      "snapshot path escapes owned root",
    );
    return { mode, blob, relative };
  });
}

export async function verifySource(run: NativeRun, revision: string): Promise<Source> {
  assert(/^[0-9a-f]{40}$/u.test(revision), "invalid selected checkout SHA");
  const [head, tree] = (
    await run.command(["git", "rev-parse", "HEAD", revision + "^{tree}"], 30)
  ).split("\n");
  assert(
    head === revision && tree && /^[0-9a-f]{40}$/u.test(tree),
    "selected checkout HEAD mismatch",
  );
  const files = entries(
    await run.command(["git", "ls-tree", "-r", revision, "--", ...selectedInputs], 30),
  );
  const blobs = Object.fromEntries(files.map((entry) => [entry.relative, entry.blob]));
  for (const relative of selectedInputs) {
    const file = path.join(run.checkout, relative);
    assert(
      fs.lstatSync(file).isFile() && gitBlob(fs.readFileSync(file)) === blobs[relative],
      "selected helper input differs: " + relative,
    );
  }
  return { sha: revision, tree, blobs };
}

// The historical replay uses a separately pinned native resolution. Keep
// the original lock identity alongside the lock that actually built the binary.
export function prepareBadResolution(run: NativeRun, source: string, revision: string) {
  assert(revision === bad, "unexpected bad reference revision");
  const manifest = path.join(source, pkg, "Package.swift");
  const lock = path.join(source, pkg, "Package.resolved");
  assert(
    digest(manifest) === originalManifest && digest(lock) === originalLock,
    "bad reference historical inputs differ",
  );
  const fixture = path.join(run.checkout, resolutionFile);
  const info = fs.lstatSync(fixture, { throwIfNoEntry: false });
  assert(info?.isFile() && info.size === 3119, "bad reference resolution fixture unavailable");
  const data = fs.readFileSync(fixture);
  const blob = gitBlob(data);
  const selected = run.result.source;
  assert(
    selected && blob === selected.blobs[resolutionFile] && sha256(data) === replayLock,
    "bad reference resolution fixture differs from committed native resolution",
  );
  fs.writeFileSync(lock, data);
  const variant = run.result.variants.bad;
  assert(variant, "missing bad reference identity");
  variant.referenceResolution = {
    historicalLockSHA256: originalLock,
    buildLockSHA256: replayLock,
    fixture: resolutionFile,
    fixtureSourceSHA: selected.sha,
    fixtureBlob: blob,
  };
}

export async function snapshot(run: NativeRun, name: Baseline) {
  const revision = historical[name];
  run.begin(name + ": immutable source acquisition");
  const probe = await run.capture(["git", "cat-file", "-e", revision + "^{commit}"], 30);
  assert(
    !probe.failure && !probe.child.overflow && probe.code !== null,
    "historical source probe unavailable",
  );
  if (probe.code !== 0) {
    await run.command(
      [
        "git",
        "-c",
        "maintenance.auto=false",
        "-c",
        "gc.auto=0",
        "fetch",
        "--depth=1",
        "--no-auto-maintenance",
        "--no-write-commit-graph",
        "--no-tags",
        "--no-prune",
        "--no-prune-tags",
        "--no-write-fetch-head",
        "--no-recurse-submodules",
        "--refmap=",
        "https://github.com/openclaw/openclaw.git",
        revision,
      ],
      120,
    );
  }
  const target = path.join(run.scratch, name);
  fs.mkdirSync(target);
  const list = entries(await run.command(["git", "ls-tree", "-r", revision, "--", pkg, proto], 30));
  const blobs: Record<string, string> = {};
  for (const { mode, blob, relative } of list) {
    assert(
      relative.startsWith(pkg + "/") || relative.startsWith(proto + "/"),
      "unexpected snapshot path",
    );
    const file = path.join(target, relative);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const { child, code, failure } = await run.capture(
      ["git", "cat-file", "blob", blob],
      30,
      run.env,
      "blob",
    );
    assert(
      !failure && code === 0 && !child.overflow,
      "snapshot blob unavailable or exceeds scoped source bound",
    );
    assert(gitBlob(child.stdout) === blob, "snapshot blob mismatch");
    fs.writeFileSync(file, child.stdout, { flag: "wx" });
    fs.chmodSync(file, Number.parseInt(mode, 8) & 0o777);
    blobs[relative] = blob;
  }
  assert(
    publishedInputs.every((file) => blobs[file]),
    "incomplete helper snapshot",
  );
  run.result.variants[name] = {
    sha: revision,
    tree: await run.command(["git", "rev-parse", revision + "^{tree}"], 30),
    blobs,
  };
  if (name === "bad") prepareBadResolution(run, target, revision);
  return target;
}

export async function build(
  run: NativeRun,
  name: Baseline | "fixed",
  source: string,
): Promise<Variant> {
  run.begin(name + ": resolve and build");
  const dir = path.join(source, pkg);
  const manifest = path.join(dir, "Package.swift");
  const lock = path.join(dir, "Package.resolved");
  const inputs = () => ({ manifest: digest(manifest), lock: digest(lock) });
  const before = inputs();
  const buildRoot = path.join(run.scratch, name + "-build");
  await run.command(
    ["swift", "package", "--package-path", dir, "--scratch-path", buildRoot, "resolve"],
    120,
  );
  const resolved = inputs();
  const info = run.result.variants[name];
  assert(info, "missing source identity for " + name);
  const pins = parseObject(fs.readFileSync(lock)).pins;
  assert(Array.isArray(pins), "SwiftPM pins unavailable");
  Object.assign(info, { before, resolved, pins });
  if (name === "fixed") {
    for (const file of [manifest, lock]) {
      fs.copyFileSync(
        file,
        path.join(run.proofDir, path.basename(file)),
        fs.constants.COPYFILE_EXCL,
      );
    }
    fs.writeFileSync(
      path.join(run.proofDir, "SHA256SUMS"),
      resolved.manifest + "  Package.swift\n" + resolved.lock + "  Package.resolved\n",
      { flag: "wx" },
    );
  } else {
    const audio = pins
      .map((pin) => object(pin))
      .filter((pin) => pin.identity === "mlx-audio-swift");
    assert(
      audio.length === 1 && object(audio[0]?.state).revision === audioRevisions[name],
      name + ": wrong audio dependency baseline",
    );
  }
  info.committedResolutionMatches =
    before.manifest === resolved.manifest && before.lock === resolved.lock;
  assert(
    name === "fixed" || info.committedResolutionMatches,
    name + ": committed resolution changed",
  );
  const common = ["--build-system", "swiftbuild", "--package-path", dir, "-c", "debug"];
  const platform = [
    "--build-path",
    buildRoot,
    "--arch",
    "arm64",
    "--disable-index-store",
    "-Xswiftc",
    "-gline-tables-only",
  ];
  const args = ["swift", "build", ...common, "--product", "openclaw-mlx-tts", ...platform];
  const started = performance.now();
  await run.command(args, 480);
  const result = (await run.command([...args, "--show-bin-path"], 30)).split("\n").at(-1);
  assert(
    result && fs.realpathSync(result).startsWith(fs.realpathSync(buildRoot) + path.sep),
    "Swift bin directory escapes owned build",
  );
  const binary = path.join(result, "openclaw-mlx-tts");
  const library = path.join(result, "mlx-swift_Cmlx.bundle/Contents/Resources/default.metallib");
  assert(fs.statSync(library).size > 0, "missing MLX Metal resource");
  Object.assign(info, {
    buildSeconds: (performance.now() - started) / 1000,
    binarySHA256: digest(binary),
    metallibSHA256: digest(library),
  });
  const probe = path.join(buildRoot, "metal-capability");
  await run.command(
    [
      "swiftc",
      "-framework",
      "Metal",
      "-framework",
      "CoreGraphics",
      path.join(import.meta.dirname, "metal-capability.swift"),
      "-o",
      probe,
    ],
    60,
  );
  await run.command([probe, library, "optional"], 30);
  if (name === "fixed") {
    const filter = "OpenClawMLXTTSRuntimeTests\\.(" + Object.keys(suites).join("|") + ")/";
    const output = await run.command(
      ["swift", "test", ...common, ...platform, "--filter", filter],
      120,
    );
    info.tests = verifyTests(source, output);
  }
  assert.deepEqual(inputs(), before, name + ": inputs changed during build/tests");
  return { binary, library, probe };
}
