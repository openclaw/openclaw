import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join } from "node:path";
import { test } from "node:test";
import {
  checkAbi,
  collectAbiReport,
  isolatedEnvironment,
  launchProbe,
  parseVersionNeeds,
  probeGStreamer,
  resolveGStreamerTools,
  withUiEnvironment,
} from "./packaged-runtime-smoke.mjs";

const amd64 = "Advanced Micro Devices X86-64";
const runtime = "usr/lib/OpenClaw/desktop-runtime";
const prefix = "OPENCLAW-BUN-RUNTIME-V1\n";
const read = (path) => readFileSync(path, "utf8");
const json = (path) => JSON.parse(read(path));

function scratch(t) {
  const root = mkdtempSync(join(tmpdir(), "OpenClaw smoke "));
  t.after(() => rmSync(root, { force: true, recursive: true }));
  return root;
}

function write(file, contents, mode = 0o600) {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, contents, { mode });
  return file;
}

function tool(file, body) {
  return write(file, "#!/bin/sh\nset -eu\n" + body + "\n", 0o700);
}

function versions(names) {
  return `Version needs section '.gnu.version_r' contains 1 entry:
  000000: Version: 1  File: libc.so.6  Cnt: ${names.length}
${names.map((name, index) => `  0x10:   Name: ${name}  Flags: none  Version: ${index + 2}`).join("\n")}`;
}

function elf(names = [], machine = amd64) {
  return `\x7fELF\n  Machine: ${machine}\n${versions(names)}\n`;
}

function fixture(t, outer = elf()) {
  const root = scratch(t);
  const appdir = join(root, "squashfs-root");
  mkdirSync(appdir);
  const image = write(join(root, "OpenClaw.AppImage"), outer);
  const readelf = tool(
    join(root, "readelf"),
    `
test "$2" = --wide && test "$LC_ALL" = C || exit 2
case "$1" in
 --file-header) sed -n '2p' "$3" ;;
 --version-info) sed '1,2d' "$3" ;;
 *) exit 3 ;;
esac`,
  );
  const dir = join(appdir, runtime);
  const collect = (options = {}) =>
    collectAbiReport(image, appdir, { readelf, host: "x86_64", ...options });
  function bundle(
    files = { "bin/bun": elf() },
    description = { flavor: "jit", executable: "bin/bun" },
  ) {
    const manifest = { platform: "linux", runtime: description, files: {} };
    for (const [path, contents] of Object.entries(files)) {
      write(join(dir, path), prefix + contents);
      manifest.files[path] = createHash("sha256").update(contents).digest("hex");
    }
    return write(join(dir, "manifest.json"), JSON.stringify(manifest));
  }
  return { root, appdir, dir, image, readelf, collect, bundle };
}

const historical = { allowLegacyRuntime: true };

await test("only an entirely absent runtime can use the historical opt-in", async (t) => {
  const { dir, collect } = fixture(t);
  await assert.rejects(() => collect(), /Missing required bundled runtime/);
  const report = await collect(historical);
  assert.equal(report.runtime, null);
  assert.deepEqual(
    report.files.map((f) => f.path),
    ["OpenClaw.AppImage"],
  );
  mkdirSync(join(dir, "bin"), { recursive: true });
  await assert.rejects(() => collect(historical), /invalid runtime manifest/);
});

await test("GCC 12.1 ceilings include numeric requirements but exclude definitions", async (t) => {
  const names = [
    "GLIBC_2.9",
    "GLIBC_2.35",
    "GLIBC_2.9",
    "GLIBCXX_3.4.30",
    "CXXABI_1.3.13",
    "GCC_12.0.0",
    "OTHER_1",
  ];
  const definitions =
    "Version definition section '.gnu.version_d' contains 1 entry:\n  Name: GLIBC_9.99\n";
  const { root, collect } = fixture(t, elf(names) + definitions);
  const report = await collect(historical);
  checkAbi(root, report);
  assert.deepEqual(report.maximumRequired, {
    GLIBC: "2.35",
    GLIBCXX: "3.4.30",
    CXXABI: "1.3.13",
    GCC: "12.0.0",
  });
  assert.deepEqual(report.files[0].requires.GLIBC, ["2.9", "2.35"]);
  assert.deepEqual(
    parseVersionNeeds(definitions + versions(names), "input", "x86_64"),
    report.files[0].requires,
  );
});

for (const name of ["GLIBC_2.36", "GLIBCXX_3.4.31", "CXXABI_1.3.14", "GCC_13.0.0"]) {
  await test(`refuses ${name} above the ABI ceiling`, async (t) => {
    const { root, collect } = fixture(t, elf([name]));
    const report = await collect(historical);
    assert.throws(
      () => checkAbi(root, report),
      (err) => err.message.includes(name + " (limit "),
    );
  });
}

await test("CXXABI target variants are sorted and count only on x86_64", async (t) => {
  const names = ["CXXABI_TM_1", "CXXABI_FLOAT128", "CXXABI_1.3.13"];
  const { root, collect } = fixture(t, elf(names));
  const report = await collect(historical);
  checkAbi(root, report);
  assert.deepEqual(report.files[0].requires.CXXABI, ["1.3.13", "FLOAT128", "TM_1"]);
  assert.equal(report.maximumRequired.CXXABI, "1.3.13");
  for (const name of names.slice(0, 2)) {
    assert.throws(
      () => parseVersionNeeds(versions([name]), "artifact", "aarch64"),
      /unknown CXXABI version/,
    );
  }
});

await test("rejects unrecognized versions in every ABI family", () => {
  for (const name of [
    "GLIBC_ABI_DT_RELR",
    "GLIBCXX_DEBUG_MESSAGE_LENGTH",
    "CXXABI_FUTURE",
    "CXXABI_IEEE128_1.3.13",
    "GCC_PRIVATE",
  ]) {
    assert.throws(
      () => parseVersionNeeds(versions([name]), "artifact", "x86_64"),
      (err) => err.message.endsWith("version " + name),
    );
  }
});

await test("matches architecture aliases and rejects mismatched or unknown hosts and ELF machines", async (t) => {
  const { image, collect } = fixture(t);
  for (const [host, expected, machine] of [
    ["AMD64", "x86_64", amd64],
    ["x86_64", "x86_64", amd64],
    ["arm64", "aarch64", "AArch64"],
    ["aarch64", "aarch64", "AArch64"],
  ]) {
    write(image, elf([], machine));
    assert.equal((await collect({ ...historical, host })).architecture, expected);
  }
  await assert.rejects(
    () => collect(historical),
    /architecture mismatch: artifact is aarch64, host is x86_64/,
  );
  await assert.rejects(
    () => collect({ ...historical, host: "mips" }),
    /unsupported host architecture/,
  );
  write(image, elf([], "PowerPC"));
  await assert.rejects(() => collect(historical), /unsupported ELF machine/);
  write(image, "plain text");
  await assert.rejects(() => collect(historical), /not a regular ELF/);
});

await test("writes deterministic relative-path ABI evidence before rejection, including the outer ELF", async (t) => {
  const { root, appdir, collect } = fixture(t, elf(["GLIBC_2.36"]));
  write(join(appdir, "usr/lib/libz.so"), elf(["GLIBC_2.17", "GLIBC_2.35"]));
  write(join(appdir, "bin/app"), elf(["GLIBCXX_3.4.29"]));
  write(join(appdir, "README"), "plain text");
  symlinkSync("bin/app", join(appdir, "launcher"));
  const report = await collect(historical);
  assert.deepEqual(
    report.files.map(({ path, source }) => [path, source]),
    [
      ["OpenClaw.AppImage", "appimage-runtime"],
      ["bin/app", "appdir"],
      ["usr/lib/libz.so", "appdir"],
    ],
  );
  assert.throws(() => checkAbi(root, report), /AppImage ABI floor exceeded/);
  const file = join(root, "abi.json");
  const first = read(file);
  assert.deepEqual(JSON.parse(first), report);
  assert.ok(!first.includes(root));
  const second = await collect(historical);
  assert.throws(() => checkAbi(root, second), /GLIBC_2\.36/);
  assert.equal(read(file), first);
});

await test("readelf receives absolute paths under a relative temp directory starting with a dash", (t) => {
  const { root, image, appdir, readelf, bundle } = fixture(t);
  bundle();
  mkdirSync(join(root, "-scratch"));
  writeFileSync(
    readelf,
    read(readelf).replace('test "$2"', 'case "$3" in /*) ;; *) exit 8 ;; esac\ntest "$2"'),
  );
  const script = `
    import { collectAbiReport } from ${JSON.stringify(new URL("./packaged-runtime-smoke.mjs", import.meta.url).href)};
    const [image, appdir, readelf] = process.argv.slice(1);
    await collectAbiReport(image, appdir, { host: "x86_64", readelf });
  `;
  const outcome = spawnSync(
    process.execPath,
    ["--input-type=module", "-e", script, image, appdir, readelf],
    {
      cwd: root,
      env: { ...process.env, TMPDIR: "-scratch" },
      encoding: "utf8",
      timeout: 15000,
    },
  );
  assert.equal(outcome.status, 0, outcome.stderr);
});

await test("readelf errors identify the manifest resource instead of the temporary decoded name", async (t) => {
  const { readelf, collect, bundle } = fixture(t);
  bundle();
  tool(
    readelf,
    `if [ "$1" = --file-header ]; then sed -n '2p' "$3"; else echo "$3: synthetic failure" >&2; exit 1; fi`,
  );
  await assert.rejects(() => collect(), {
    message: `readelf failed for ${runtime}/bin/bun with exit 1: ${runtime}/bin/bun: synthetic failure`,
  });
  await assert.rejects(() => collect({ readelf: readelf + ".absent" }), /readelf is required/);
});

for (const version of ["current", "historical"]) {
  await test(`checks ${version} JIT bundles at their original path, including the prefix and decoded digest`, async (t) => {
    const { root, dir, bundle, collect } = fixture(t, elf(["GLIBC_2.17"]));
    const path = bundle({ "bin/bun": elf(["GLIBC_2.36", "GLIBCXX_3.4.30"]) });
    if (version === "historical") {
      const manifest = json(path);
      delete manifest.runtime;
      write(path, JSON.stringify(manifest));
    }
    const report = await collect();
    assert.deepEqual(report.runtime, { flavor: "jit", executable: "bin/bun" });
    assert.deepEqual(report.files.at(-1), {
      path: runtime + "/bin/bun",
      source: "appdir",
      requires: { GLIBC: ["2.36"], GLIBCXX: ["3.4.30"], CXXABI: [], GCC: [] },
    });
    assert.throws(() => checkAbi(root, report), /bin\/bun requires GLIBC_2\.36/);
    const bin = join(dir, "bin/bun");
    write(bin, "BROKEN\n" + elf());
    await assert.rejects(() => collect(historical), /invalid runtime envelope/);
    write(bin, prefix + elf());
    await assert.rejects(() => collect(historical), /runtime checksum mismatch/);
  });
}

await test("requires an explicitly declared ELF executable for the host architecture", async (t) => {
  const { bundle, collect } = fixture(t);
  bundle(undefined, null);
  await assert.rejects(() => collect(historical), /invalid runtime manifest/);
  bundle(undefined, { flavor: "aot", executable: "standalone/openclaw" });
  await assert.rejects(() => collect(historical), /invalid runtime manifest/);
  bundle({ "bin/bun": "text" });
  await assert.rejects(() => collect(), /does not contain an ELF/);
  bundle({ "bin/bun": elf([], "AArch64") });
  await assert.rejects(() => collect(), /architecture does not match/);
});

await test("includes AOT binaries and native sidecars, verifies non-ELF resources without scanning them", async (t) => {
  const { root, dir, bundle, collect } = fixture(t);
  const description = { flavor: "aot", executable: "standalone/openclaw" };
  const contents = "x".repeat(1024 * 1024 + 17);
  bundle(
    {
      "standalone/openclaw": elf(["GLIBC_2.17"]) + contents + "\n",
      "standalone/runtime/native/addon.node": elf(["GLIBC_2.36"]),
      "standalone/manifest.json": JSON.stringify({ mode: "aot", contents }),
    },
    description,
  );
  const report = await collect();
  assert.deepEqual(report.runtime, description);
  assert.deepEqual(
    report.files.map((f) => f.path),
    [
      "OpenClaw.AppImage",
      runtime + "/standalone/openclaw",
      runtime + "/standalone/runtime/native/addon.node",
    ],
  );
  assert.throws(() => checkAbi(root, report), /addon\.node requires GLIBC_2\.36/);
  write(join(dir, "standalone/manifest.json"), prefix + "{}");
  await assert.rejects(() => collect(), /runtime checksum mismatch/);
});

await test("reports foreign npm prebuilds and verifies their digest without enforcing their ABI", async (t) => {
  const { root, dir, bundle, collect } = fixture(t);
  const name = "package/node_modules/example/prebuilds/linux-arm64/addon.node";
  bundle({ "bin/bun": elf(), [name]: elf(["GLIBC_99.0"], "AArch64") });
  const report = await collect();
  assert.deepEqual(report.runtime.nonTargetResources, [
    { path: runtime + "/" + name, architecture: "aarch64" },
  ]);
  checkAbi(root, report);
  write(join(dir, name), prefix + "tampered");
  await assert.rejects(() => collect(), /runtime checksum mismatch/);
});

await test("rejects absent and redirected resources, including redirected parents", async (t) => {
  const { root, dir, bundle, collect } = fixture(t);
  bundle();
  const bin = join(dir, "bin/bun");
  const target = join(root, "external");
  renameSync(bin, target);
  await assert.rejects(() => collect(), /runtime resource is missing/);
  symlinkSync(target, bin);
  await assert.rejects(() => collect(), /redirected runtime resource/);
  renameSync(join(dir, "bin"), join(dir, "outside"));
  symlinkSync("outside", join(dir, "bin"));
  await assert.rejects(() => collect(), /redirected runtime resource/);
});

await test("manifest identities cannot escape the bundle or alias an existing file", async (t) => {
  const { bundle, collect } = fixture(t);
  const path = bundle();
  const manifest = json(path);
  for (const name of [
    "../external",
    "/bin/bun",
    "bin//bun",
    "bin/./bun",
    "bin\\bun",
    "C:/bin/bun",
  ]) {
    write(
      path,
      JSON.stringify({ ...manifest, files: { ...manifest.files, [name]: "0".repeat(64) } }),
    );
    await assert.rejects(() => collect(), /invalid resource identity/);
  }
});

await test("the Linux launcher passes a single URI to the desktop companion", () => {
  const source = join(import.meta.dirname, "../src-tauri");
  const { desktopTemplate } = json(join(source, "tauri.conf.json")).bundle.linux.deb;
  const desktop = read(join(source, desktopTemplate));
  const entry = desktop.split("[Desktop Entry]")[1]?.split("\n[")[0];
  assert.deepEqual(entry?.match(/^Exec=.*$/gmu), ["Exec={{exec}} %u"]);
  assert.deepEqual(entry?.match(/^MimeType=.*$/gmu), ["MimeType={{mime_type}};"]);
});

await test("AT-SPI sockets get a short temporary path that is cleaned on success and failure", async (t) => {
  const home = join(scratch(t), "deep-ci-workspace-".repeat(8));
  const env = isolatedEnvironment(home);
  assert.equal(env.HOME, home);
  assert.equal(env.PATH, "/usr/bin:/bin");
  assert.equal(env.TMPDIR, join(home, "tmp"));
  const probe = (ui) => {
    assert.ok(ui.TMPDIR.length < 80);
    assert.ok(!ui.TMPDIR.startsWith(home));
    write(join(ui.TMPDIR, "ready"), "");
    return ui.TMPDIR;
  };
  assert.equal(existsSync(await withUiEnvironment(env, probe)), false);
  let dir;
  await assert.rejects(
    () =>
      withUiEnvironment(env, (ui) => {
        dir = probe(ui);
        throw new Error("failed first run");
      }),
    /failed first run/,
  );
  assert.equal(existsSync(dir), false);
  assert.equal(env.TMPDIR, join(home, "tmp"));
});

await test("selects explicit GStreamer tools over an incompatible PATH and uses packaged plugins", async (t) => {
  const root = scratch(t);
  const appdir = join(root, "AppDir");
  const host = join(root, "host tools");
  const matching = join(root, "matching tools");
  const log = join(root, "invocations");
  const sample = write(join(root, "sample file.wav"), "");
  write(join(appdir, "apprun-hooks/linuxdeploy-plugin-gstreamer.sh"), "export HOOK=loaded\n");
  for (const name of ["gst-inspect-1.0", "gst-launch-1.0"]) {
    tool(join(host, name), "exit 42");
  }
  tool(join(host, "timeout"), 'test "$1" = 30s\nshift\nexec "$@"');
  tool(
    join(matching, "gst-inspect-1.0"),
    `
test "$HOOK" = loaded
test "$GST_PLUGIN_SYSTEM_PATH_1_0" = "$APPDIR/usr/lib/gstreamer-1.0"
test -z "$GST_PLUGIN_PATH_1_0"
echo "$1" >> "$LOG"`,
  );
  const launch = tool(
    join(matching, "gst-launch-1.0"),
    `
test "$HOOK" = loaded
test "$1" = -q && test "$2" = playbin && test "$3" = "uri=file://$SAMPLE" || exit 1
echo "playback" >> "$LOG"`,
  );
  const tools = resolveGStreamerTools(matching);
  const env = { PATH: host, LOG: log, SAMPLE: sample };
  const { elements, playback } = await probeGStreamer(appdir, root, env, [sample], tools);
  assert.equal(playback.wav.exitCode, 0);
  assert.equal(elements.length, 34);
  assert.equal(elements.at(-1), "avdec_mp3\tok");
  assert.deepEqual(read(log).trim().split("\n"), [
    ...elements.map((x) => x.split("\t")[0]),
    "playback",
  ]);
  tool(launch, "exit 42");
  await assert.rejects(
    () => probeGStreamer(appdir, root, env, [sample], tools),
    /Packaged playback failed/,
  );
});

await test("a selected GStreamer directory must supply both executables", (t) => {
  const root = scratch(t);
  for (const name of ["gst-inspect-1.0", "gst-launch-1.0"]) {
    assert.throws(
      () => resolveGStreamerTools(root),
      (err) => err.message.includes(name + " is missing"),
    );
    const path = write(join(root, name), "");
    assert.throws(
      () => resolveGStreamerTools(root),
      (err) => err.message.includes(name + " is not executable"),
    );
    chmodSync(path, 0o700);
  }
});

await test("an early launcher exit still terminates children in its private process group", async (t) => {
  const cwd = scratch(t);
  const env = isolatedEnvironment(join(cwd, "home"));
  const command = tool(
    join(cwd, "early exit"),
    `
sleep 30 &
echo $! > child
exit 31`,
  );
  const result = await launchProbe([command], cwd, "early", { cwd, env });
  assert.deepEqual(result, { alive: false, exitCode: 31, pids: [] });
  const pid = Number(read(join(cwd, "child")));
  assert.ok(Number.isSafeInteger(pid) && pid > 1);
  if (process.platform === "linux") {
    try {
      assert.match(read(`/proc/${pid}/status`), /^State:\s+Z\b/mu);
    } catch (error) {
      assert.equal(error.code, "ENOENT");
    }
  } else {
    assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
  }
});

await test(
  "live probe records its process tree and reaps the executable",
  { skip: process.platform !== "linux" },
  async (t) => {
    const cwd = scratch(t);
    const env = isolatedEnvironment(join(cwd, "home"));
    const result = await launchProbe(["/bin/sleep", "30"], cwd, "live", {
      cwd,
      env,
      duration: 150,
    });
    assert.equal(result.alive, true);
    assert.equal(result.exitCode, null);
    assert.equal(result.pids.length, 1);
    assert.match(read(join(cwd, "live.maps.txt")), /\/sleep/u);
    assert.throws(() => process.kill(result.pids[0], 0), { code: "ESRCH" });
  },
);

await test("Ctrl-C reaps a stuck probe before removing its workspace and socket directory", (t) => {
  const cwd = scratch(t);
  mkdirSync(join(cwd, "relative"));
  const script = `
    import { writeFileSync } from "node:fs";
    import { run, withSmokeWorkspace, withUiEnvironment } from ${JSON.stringify(new URL("./packaged-runtime-smoke.mjs", import.meta.url).href)};
    await withSmokeWorkspace((root, signal) => withUiEnvironment({}, ({TMPDIR}) => {
      writeFileSync("created.json", JSON.stringify([root, TMPDIR]));
      return run(root, "blocked.log", ["/bin/sh", "-c", 'echo $$ > stuck; kill -INT "$PPID"; exec sleep 30'], { signal });
    }));
  `;
  const result = spawnSync(process.execPath, ["--input-type=module", "-e", script], {
    cwd,
    env: { ...process.env, TMPDIR: "relative" },
    encoding: "utf8",
    timeout: 15000,
  });
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /interrupted by SIGINT/u);
  const pid = Number(read(join(cwd, "stuck")));
  assert.ok(Number.isSafeInteger(pid) && pid > 1);
  assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
  const [root, sockets] = json(join(cwd, "created.json"));
  assert.ok(isAbsolute(root));
  assert.equal(basename(dirname(root)), "relative");
  assert.equal(existsSync(root), false);
  assert.equal(existsSync(sockets), false);
});

await test("interruption reaps the private group before the probe reports failure", (t) => {
  const cwd = scratch(t);
  const command = tool(
    join(cwd, "interrupt"),
    'echo $$ > leader\nkill -INT "$PPID"\nexec sleep 30',
  );
  const script = `
   import { launchProbe, isolatedEnvironment, withSmokeWorkspace } from ${JSON.stringify(new URL("./packaged-runtime-smoke.mjs", import.meta.url).href)};
   const [cwd,command]=process.argv.slice(1);
   await withSmokeWorkspace((root, signal) => launchProbe([command],cwd,"interrupted",{cwd,signal,env:isolatedEnvironment(root+"/home")}));
 `;
  const result = spawnSync(process.execPath, ["--input-type=module", "-e", script, cwd, command], {
    cwd,
    encoding: "utf8",
    timeout: 15000,
  });
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /interrupted by SIGINT/u);
  const pid = Number(read(join(cwd, "leader")));
  assert.ok(Number.isSafeInteger(pid) && pid > 1);
  assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
});
