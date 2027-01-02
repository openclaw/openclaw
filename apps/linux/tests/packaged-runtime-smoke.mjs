#!/usr/bin/env node
import { execFile, spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  accessSync,
  closeSync,
  constants,
  copyFileSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readdirSync,
  readSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { constants as osConstants, machine, tmpdir } from "node:os";
import { basename, extname, join, relative, resolve } from "node:path";
import { setImmediate, setTimeout as delay } from "node:timers/promises";
import { parseArgs, promisify } from "node:util";

const execFileAsync = promisify(execFile);

const runtimePath = "usr/lib/OpenClaw/desktop-runtime";
const envelope = Buffer.from("OPENCLAW-BUN-RUNTIME-V1\n");
const elf = Buffer.from("\x7fELF");
const limits = { GLIBC: "2.35", GLIBCXX: "3.4.30", CXXABI: "1.3.13", GCC: "12.0.0" };
const families = Object.keys(limits);
const numeric = /^\d+(?:\.\d+)*$/u;
const pathInfo = (path) => lstatSync(path, { throwIfNoEntry: false });
const isFile = (path) => statSync(path, { throwIfNoEntry: false })?.isFile();
const text = (path) => readFileSync(path, "utf8");
const lexical = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const elements = [
  "filesrc",
  "queue",
  "typefind",
  "typefindfunctions",
  "appsrc",
  "appsink",
  "giosrc",
  "souphttpsrc",
  "playbin",
  "decodebin",
  "audioconvert",
  "audioresample",
  "volume",
  "videoconvert",
  "videoscale",
  "videorate",
  "autoaudiosink",
  "pulsesink",
  "qtdemux",
  "matroskademux",
  "wavparse",
  "oggdemux",
  "opusparse",
  "opusdec",
  "vorbisdec",
  "vp8dec",
  "vp9dec",
  "aacparse",
  "h264parse",
  "id3demux",
  "mpegaudioparse",
  "avdec_aac",
  "avdec_h264",
  "avdec_mp3",
];

function withFile(path, flags, action) {
  const fd = openSync(path, flags, 0o600);
  try {
    return action(fd);
  } finally {
    closeSync(fd);
  }
}

function* walk(dir, skip) {
  for (const item of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, item.name);
    if (path === skip) {
      continue;
    }
    if (item.isDirectory()) {
      yield* walk(path, skip);
    } else if (item.isFile() || item.isSymbolicLink()) {
      yield path;
    }
  }
}

function exitStatus(child) {
  if (child.error) {
    throw child.error;
  }
  if (child.signal) {
    return -osConstants.signals[child.signal];
  }
  if (typeof child.status !== "number") {
    throw new Error("Command did not report an exit status");
  }
  return child.status;
}

async function inspect(file, source, readelf, option, signal) {
  signal?.throwIfAborted();
  const pending = execFileAsync(readelf, [option, "--wide", file], {
    env: { ...process.env, LC_ALL: "C" },
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
  // Wait for readelf to close the decoded file before removing the ABI workspace.
  const interrupt = () => pending.child.kill("SIGKILL");
  signal?.addEventListener("abort", interrupt, { once: true });
  try {
    return (await pending).stdout;
  } catch (error) {
    signal?.throwIfAborted();
    if (error.code === "ENOENT") {
      throw new Error("readelf is required for AppImage ABI inspection", { cause: error });
    }
    const code = error.signal ? -osConstants.signals[error.signal] : error.code;
    if (typeof code !== "number") {
      throw error;
    }
    const detail = (error.stdout + error.stderr).trim().replaceAll(file, () => source);
    throw new Error(
      `readelf failed for ${source} with exit ${code}${detail ? ": " + detail : ""}`,
      { cause: error },
    );
  } finally {
    signal?.removeEventListener("abort", interrupt);
  }
}

async function elfArchitecture(file, source, readelf, signal) {
  const header = await inspect(file, source, readelf, "--file-header", signal);
  const name = /^[ \t]*Machine:[ \t]*(.+)$/mu.exec(header)?.[1].trim();
  if (!name) {
    throw new Error(`readelf did not report an ELF machine for ${source}`);
  }
  if (name === "Advanced Micro Devices X86-64") {
    return "x86_64";
  }
  if (name === "AArch64") {
    return "aarch64";
  }
  throw new Error(`${source} uses unsupported ELF machine ${name}`);
}

function hostArchitecture(value) {
  switch (value.trim().toLowerCase()) {
    case "amd64":
    case "x86_64":
      return "x86_64";
    case "arm64":
    case "aarch64":
      return "aarch64";
    default:
      throw new Error(`unsupported host architecture ${value}`);
  }
}

function compareVersions(a, b, pad = false) {
  const left = a.split("."),
    right = b.split(".");
  for (let i = 0; i < Math.max(left.length, right.length); i++) {
    if (!pad && (left[i] === undefined || right[i] === undefined)) {
      return left.length - right.length;
    }
    const delta = BigInt(left[i] ?? 0) - BigInt(right[i] ?? 0);
    if (delta) {
      return delta < 0n ? -1 : 1;
    }
  }
  return 0;
}

function requirementOrder(a, b) {
  const first = numeric.test(a),
    second = numeric.test(b);
  if (first !== second) {
    return first ? -1 : 1;
  }
  return first ? compareVersions(a, b) : lexical(a, b);
}

export function parseVersionNeeds(output, source, architecture) {
  const required = Object.fromEntries(families.map((name) => [name, new Set()]));
  let needs = false;
  for (const raw of output.split("\n")) {
    const line = raw.trim();
    if (line.startsWith("Version ") && line.includes(" section ")) {
      needs = line.startsWith("Version needs section ");
      continue;
    }
    if (!needs) {
      continue;
    }
    const match = /\bName:\s*(\S+)/u.exec(line);
    if (!match) {
      continue;
    }
    const name = match[1];
    const family = name.split("_", 1)[0];
    if (!Object.hasOwn(required, family) || !name.startsWith(family + "_")) {
      continue;
    }
    const version = name.slice(family.length + 1);
    if (
      !numeric.test(version) &&
      !(architecture === "x86_64" && family === "CXXABI" && ["FLOAT128", "TM_1"].includes(version))
    ) {
      throw new Error(`${source} requires unknown ${family} version ${name}`);
    }
    required[family].add(version);
  }
  return Object.fromEntries(
    families.map((family) => [family, [...required[family]].toSorted(requirementOrder)]),
  );
}

function isElf(file) {
  if (!pathInfo(file)?.isFile()) {
    return false;
  }
  const header = Buffer.alloc(4);
  return withFile(file, "r", (fd) => readSync(fd, header) === 4 && header.equals(elf));
}

function digestFile(fd, buffer, output) {
  const hash = createHash("sha256");
  let size;
  while ((size = readSync(fd, buffer)) > 0) {
    const bytes = buffer.subarray(0, size);
    hash.update(bytes);
    if (output !== undefined) {
      writeFileSync(output, bytes);
    }
  }
  return hash.digest("hex");
}

function decode(file, source, expected, decoded, buffer) {
  return withFile(file, "r", (fd) => {
    const prefix = buffer.subarray(0, envelope.length);
    if (readSync(fd, prefix) !== prefix.length || !prefix.equals(envelope)) {
      throw new Error(`${source} has an invalid runtime envelope`);
    }
    const header = buffer.subarray(0, 4);
    const binary = readSync(fd, header, 0, 4, envelope.length) === 4 && header.equals(elf);
    const hash = binary
      ? withFile(decoded, "w", (out) => digestFile(fd, buffer, out))
      : digestFile(fd, buffer);
    if (hash !== expected) {
      throw new Error(`${source} runtime checksum mismatch`);
    }
    return binary;
  });
}

function runtimeManifest(dir) {
  try {
    const path = join(dir, "manifest.json");
    if (pathInfo(dir)?.isDirectory() && pathInfo(path)?.isFile()) {
      const manifest = JSON.parse(text(path));
      const runtime = Object.hasOwn(manifest, "runtime")
        ? manifest.runtime
        : { flavor: "jit", executable: "bin/bun" };
      const files = manifest.files;
      if (
        manifest.platform === "linux" &&
        ["jit", "aot"].includes(runtime?.flavor) &&
        typeof runtime.executable === "string" &&
        files &&
        typeof files === "object" &&
        !Array.isArray(files) &&
        Object.hasOwn(files, runtime.executable)
      ) {
        return { files, flavor: runtime.flavor, executable: runtime.executable };
      }
    }
  } catch (error) {
    throw new Error("Bundled runtime has an invalid runtime manifest", { cause: error });
  }
  throw new Error("Bundled runtime has an invalid runtime manifest");
}

async function inspectRuntime(dir, architecture, readelf, record, signal) {
  const { files, flavor, executable } = runtimeManifest(dir);
  const foreign = [];
  const temp = mkdtempSync(resolve(tmpdir(), "openclaw-runtime-abi-"));
  try {
    const decoded = join(temp, "resource");
    const buffer = Buffer.allocUnsafe(1024 * 1024);
    for (const [name, expected] of Object.entries(files).toSorted(([a], [b]) => lexical(a, b))) {
      const parts = name.split("/");
      if (
        /[\\:\0]/u.test(name) ||
        parts.some((s) => !s || s === "." || s === "..") ||
        typeof expected !== "string" ||
        !/^[a-f0-9]{64}$/u.test(expected)
      ) {
        throw new Error("Bundled runtime has an invalid resource identity");
      }
      let file = dir;
      const source = runtimePath + "/" + name;
      for (const part of parts) {
        file = join(file, part);
        if (pathInfo(file)?.isSymbolicLink()) {
          throw new Error(`${source} has a redirected runtime resource`);
        }
      }
      if (!isFile(file)) {
        throw new Error(`${source} runtime resource is missing`);
      }
      if (!decode(file, source, expected, decoded, buffer)) {
        if (name === executable) {
          throw new Error("Bundled runtime executable does not contain an ELF runtime");
        }
        continue;
      }
      const target = await elfArchitecture(decoded, source, readelf, signal);
      if (target === architecture) {
        await record(decoded, source, "appdir");
      } else if (name === executable) {
        throw new Error(`${source} architecture does not match the AppImage`);
      } else {
        foreign.push({ path: source, architecture: target });
      }
    }
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
  return { flavor, executable, ...(foreign.length ? { nonTargetResources: foreign } : {}) };
}

export async function collectAbiReport(
  appimage,
  appdir,
  { readelf = "readelf", host = machine(), allowLegacyRuntime = false, signal } = {},
) {
  if (!isElf(appimage)) {
    throw new Error(`${basename(appimage)} is not a regular ELF AppImage runtime`);
  }
  const architecture = await elfArchitecture(appimage, "appimage-runtime", readelf, signal);
  const expected = hostArchitecture(host);
  if (architecture !== expected) {
    throw new Error(
      `AppImage architecture mismatch: artifact is ${architecture}, host is ${expected}`,
    );
  }
  const files = [];
  const maximumRequired = Object.fromEntries(families.map((k) => [k, null]));
  async function record(file, path, source) {
    const requires = parseVersionNeeds(
      await inspect(file, path, readelf, "--version-info", signal),
      path,
      architecture,
    );
    for (const family of families) {
      const value = requires[family].findLast((v) => numeric.test(v));
      if (
        value &&
        (!maximumRequired[family] || compareVersions(value, maximumRequired[family]) > 0)
      ) {
        maximumRequired[family] = value;
      }
    }
    files.push({ path, source, requires });
  }
  const dir = join(appdir, runtimePath);
  if (!pathInfo(dir) && !allowLegacyRuntime) {
    throw new Error(`Missing required bundled runtime: ${runtimePath}`);
  }
  const runtime = pathInfo(dir)
    ? await inspectRuntime(dir, architecture, readelf, record, signal)
    : null;
  await record(appimage, basename(appimage), "appimage-runtime");
  for (const path of walk(appdir, dir)) {
    if (isElf(path)) {
      await record(path, relative(appdir, path), "appdir");
    }
  }
  files.sort((a, b) => lexical(a.path, b.path) || lexical(a.source, b.source));
  return { architecture, runtime, files, limits, maximumRequired };
}

export function checkAbi(output, report) {
  const sorted = (_, value) =>
    value && typeof value === "object" && !Array.isArray(value)
      ? Object.fromEntries(
          Object.keys(value)
            .toSorted()
            .map((k) => [k, value[k]]),
        )
      : value;
  writeFileSync(join(output, "abi.json"), JSON.stringify(report, sorted, 2) + "\n");
  const violations = [];
  for (const file of report.files) {
    for (const [family, limit] of Object.entries(limits)) {
      for (const version of file.requires[family]) {
        if (numeric.test(version) && compareVersions(version, limit, true) > 0) {
          violations.push(`${file.path} requires ${family}_${version} (limit ${limit})`);
        }
      }
    }
  }
  if (violations.length) {
    throw new Error("AppImage ABI floor exceeded: " + violations.join("; "));
  }
}

export async function run(output, filename, command, options = {}) {
  const path = join(output, filename);
  try {
    return await supervise(command, path, options);
  } catch (error) {
    if (error.code !== "ENOENT") {
      throw error;
    }
    writeFileSync(path, command[0] + ": not installed\n");
    return 127;
  }
}

async function result(output, file, command, options) {
  const exitCode = await run(output, file, command, options);
  return { exitCode, output: text(join(output, file)).trim() };
}

export function isolatedEnvironment(home) {
  const env = { HOME: home, PATH: "/usr/bin:/bin" };
  for (const key of [
    "DBUS_SESSION_BUS_ADDRESS",
    "DISPLAY",
    "LANG",
    "LC_ALL",
    "XAUTHORITY",
    "XDG_RUNTIME_DIR",
    "XDG_SESSION_TYPE",
  ]) {
    if (process.env[key] !== undefined) {
      env[key] = process.env[key];
    }
  }
  for (const [key, name] of Object.entries({
    XDG_CONFIG_HOME: ".config",
    XDG_CACHE_HOME: ".cache",
    XDG_DATA_HOME: ".local/share",
    XDG_STATE_HOME: ".local/state",
    TMPDIR: "tmp",
  })) {
    env[key] = join(home, name);
    mkdirSync(env[key], { recursive: true, mode: 0o700 });
  }
  return env;
}

export async function withUiEnvironment(env, runUi) {
  const dir = mkdtempSync("/tmp/openclaw-ui-");
  try {
    return await runUi({ ...env, TMPDIR: dir });
  } finally {
    rmSync(dir, { force: true, recursive: true });
  }
}

function processTable(columns) {
  const list = spawnSync("ps", ["-e", "-o", columns], { encoding: "utf8" });
  if (exitStatus(list)) {
    throw new Error("Failed to enumerate AppImage processes");
  }
  return list.stdout
    .trim()
    .split("\n")
    .map((line) => line.trim().split(/\s+/u));
}

function childPids(pid) {
  const children = new Map();
  for (const row of processTable("pid=,ppid=")) {
    const [child, parent] = row.map(Number);
    if (!children.has(parent)) {
      children.set(parent, []);
    }
    children.get(parent).push(child);
  }
  const pids = new Set([pid]);
  for (const parent of pids) {
    for (const child of children.get(parent) ?? []) {
      pids.add(child);
    }
  }
  return [...pids].toSorted((a, b) => a - b);
}

function groupSignal(pid, signal) {
  try {
    process.kill(-pid, signal);
    return true;
  } catch (error) {
    if (error.code === "ESRCH") {
      return false;
    }
    throw error;
  }
}

function onlyZombies(pid) {
  if (process.platform !== "linux") {
    return false;
  }
  const members = processTable("pgid=,stat=").filter(([group]) => Number(group) === pid);
  return members.length > 0 && members.every(([, state]) => state.startsWith("Z"));
}

async function stopGroup(pid) {
  for (const signal of ["SIGTERM", "SIGKILL"]) {
    if (!groupSignal(pid, signal)) {
      return;
    }
    const end = performance.now() + 5000;
    for (let wait = 30; performance.now() < end; wait = Math.min(250, wait * 2)) {
      await delay(wait);
      if (!groupSignal(pid, 0) || onlyZombies(pid)) {
        return;
      }
    }
  }
  throw new Error("AppImage process group did not terminate");
}

async function captureProbe(leader, output, label, signal) {
  const pids = childPids(leader);
  await run(
    output,
    label + ".processes.txt",
    ["ps", "-ww", "-o", "pid,ppid,stat,comm,args", "-p", pids.join(",")],
    { signal },
  );
  await run(output, label + ".tree.txt", ["pstree", "-ap", String(leader)], { signal });
  await run(output, label + ".windows.txt", ["wmctrl", "-lpGx"], { signal });
  withFile(join(output, label + ".maps.txt"), "w", (fd) => {
    for (const pid of pids) {
      try {
        const maps = text(`/proc/${pid}/maps`);
        writeFileSync(fd, `== pid ${pid} ==\n${maps}`);
      } catch (error) {
        if (!["ENOENT", "ESRCH"].includes(error.code)) {
          throw error;
        }
      }
    }
  });
  return { alive: true, exitCode: null, pids };
}

export async function launchProbe(command, output, label, options) {
  const outcome = await supervise(command, join(output, label + ".log"), options, (pid) =>
    captureProbe(pid, output, label, options.signal),
  );
  return typeof outcome === "number" ? { alive: false, exitCode: outcome, pids: [] } : outcome;
}

async function supervise(command, log, { cwd, env, duration = 5000, signal }, capture) {
  signal?.throwIfAborted();
  const app = withFile(log, "w", (fd) =>
    spawn(command[0], command.slice(1), {
      cwd,
      env,
      detached: true,
      stdio: ["ignore", fd, fd],
    }),
  );
  const { promise, resolve: finish, reject } = Promise.withResolvers();
  app.once("error", reject);
  app.once("exit", (code, cause) => finish(cause ? -osConstants.signals[cause] : code));
  const timer = capture ? setTimeout(() => finish(null), duration) : undefined;
  const interrupt = () => reject(signal.reason);
  signal?.addEventListener("abort", interrupt, { once: true });
  let status;
  try {
    const exitCode = await promise;
    status = exitCode === null ? await capture(app.pid) : exitCode;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", interrupt);
    if (app.pid && (capture || signal?.aborted)) {
      await stopGroup(app.pid);
    }
  }
  // A signal can arrive after the sample resolves, while the launcher group is stopping.
  signal?.throwIfAborted();
  return status;
}

async function probeShells(output, appdir, env, signal, image) {
  const results = {};
  const failed = [];
  for (const shell of ["sh", "bash"]) {
    const bin = "/bin/" + shell;
    if (!image && !isFile(bin)) {
      continue;
    }
    const command = image
      ? [
          "docker",
          "run",
          "--rm",
          "--entrypoint",
          bin,
          "--env",
          "LD_LIBRARY_PATH=/openclaw-libs",
          "--volume",
          join(appdir, "usr/lib") + ":/openclaw-libs:ro",
          image,
        ]
      : [bin];
    command.push("-lc", `printf '${shell}-ok\\n'`);
    const name = image ? "container-" + shell + ".txt" : shell + "-probe.txt";
    const probe = await result(
      output,
      name,
      command,
      image ? { signal } : { cwd: appdir, env, signal },
    );
    results[image ? shell : bin] = probe;
    if (probe.exitCode) {
      failed.push(shell);
    }
  }
  if (failed.length) {
    if (image) {
      throw new Error(`${image} packaged-library shell probe failed: ${failed.join(", ")}`);
    }
    throw new Error(`/bin/${failed[0]} failed under the packaged library path`);
  }
  return results;
}

async function generateMedia(root, output, signal) {
  const media = join(root, "media");
  mkdirSync(media);
  const sound = ["-f", "lavfi", "-i", "sine=frequency=440:duration=0.25"];
  const video = ["-f", "lavfi", "-i", "testsrc2=size=160x90:rate=10:duration=0.25", ...sound];
  const samples = {
    wav: sound,
    mp3: [...sound, "-c:a", "libmp3lame"],
    ogg: [...sound, "-c:a", "libvorbis"],
    webm: [...video, "-c:v", "libvpx-vp9", "-c:a", "libopus", "-shortest"],
    mp4: [...video, "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest"],
  };
  const paths = [];
  for (const [extension, args] of Object.entries(samples)) {
    const path = join(media, "sample." + extension);
    if (
      await run(
        output,
        "generate-" + extension + ".txt",
        ["ffmpeg", "-hide_banner", "-loglevel", "error", "-y", ...args, path],
        { signal },
      )
    ) {
      throw new Error(`Failed to generate ${extension} media sample`);
    }
    paths.push(path);
  }
  return paths;
}

export function resolveGStreamerTools(directory) {
  return ["gst-inspect-1.0", "gst-launch-1.0"].map((name) => {
    const paths = directory ? [directory] : ["/usr/bin", "/bin"];
    for (const dir of paths) {
      const file = join(dir, name);
      if (!isFile(file)) {
        if (directory) {
          throw new Error(`GStreamer tool ${name} is missing: ${file}`);
        }
        continue;
      }
      try {
        accessSync(file, constants.X_OK);
      } catch (error) {
        if (directory) {
          throw new Error(`GStreamer tool ${name} is not executable: ${file}`, { cause: error });
        }
        continue;
      }
      return realpathSync(file);
    }
    throw new Error(`GStreamer tool ${name} not found in /usr/bin:/bin`);
  });
}

export async function probeGStreamer(
  appdir,
  output,
  env,
  samples,
  [inspectTool, launchTool],
  signal,
) {
  const hook = "apprun-hooks/linuxdeploy-plugin-gstreamer.sh";
  if (!isFile(join(appdir, hook))) {
    throw new Error("Missing packaged GStreamer AppRun hook");
  }
  const common = `set -euo pipefail
export APPDIR=$1
source "$APPDIR/${hook}"
export GST_PLUGIN_PATH_1_0=
export GST_PLUGIN_SYSTEM_PATH_1_0="$APPDIR/usr/lib/gstreamer-1.0"
`;
  const options = { cwd: appdir, env, signal };
  const listing = await result(
    output,
    "bundled-gstreamer-elements.txt",
    [
      "/bin/bash",
      "-c",
      common +
        `gst_inspect=$2
shift 2
for element; do
  "$gst_inspect" "$element" >/dev/null
  printf '%s\\tok\\n' "$element"
done`,
      "bundled-gstreamer-probe",
      appdir,
      inspectTool,
      ...elements,
    ],
    options,
  );
  if (listing.exitCode) {
    throw new Error("Packaged GStreamer element probe failed");
  }
  const playback = {};
  for (const path of samples) {
    const extension = extname(path).slice(1);
    playback[extension] = await result(
      output,
      "playback-" + extension + ".txt",
      [
        "/bin/bash",
        "-c",
        common +
          `export GST_REGISTRY_1_0=$2
exec timeout 30s "$4" -q playbin "uri=file://$3" audio-sink=fakesink video-sink=fakesink`,
        "bundled-gstreamer-playback",
        appdir,
        join(output, "gstreamer-registry.bin"),
        path,
        launchTool,
      ],
      options,
    );
    if (playback[extension].exitCode) {
      throw new Error(`Packaged playback failed for ${basename(path)}`);
    }
  }
  return { elements: listing.output.split(/\r?\n/u), playback };
}

async function collectHost(output, appimage, signal) {
  await run(output, "uname.txt", ["uname", "-a"], { signal });
  if (isFile("/etc/os-release")) {
    copyFileSync("/etc/os-release", join(output, "os-release.txt"));
  }
  const variables = ["DISPLAY", "XDG_SESSION_TYPE", "XDG_CURRENT_DESKTOP", "GDK_BACKEND"];
  writeFileSync(
    join(output, "display-environment.txt"),
    variables.map((k) => `${k}=${process.env[k] ?? ""}\n`).join(""),
  );
  for (const [name, ...command] of [
    ["artifact-file", "file", appimage],
    ["display", "xdpyinfo"],
    ["glx", "glxinfo", "-B"],
    ["egl", "eglinfo", "-B"],
    ["pci", "lspci", "-nnk"],
    ["gstreamer", "gst-inspect-1.0", "--version"],
  ]) {
    await run(output, name + ".txt", command, { signal });
  }
}

async function inspectLibraries(output, appdir, apprun, binary, signal) {
  const dir = join(appdir, "usr/lib");
  const libraries = [];
  const forbidden = [];
  for (const path of walk(dir)) {
    const name = relative(appdir, path);
    if (/^libwayland-(?:client|cursor|egl|server)\.so/u.test(basename(path))) {
      forbidden.push(name);
    }
    if (isFile(path)) {
      libraries.push(name);
    }
  }
  if (forbidden.length) {
    throw new Error("AppImage bundles host Wayland libraries: " + forbidden.toSorted().join(", "));
  }
  copyFileSync(apprun, join(output, "AppRun.txt"));
  const hooks = join(appdir, "apprun-hooks");
  if (pathInfo(hooks)?.isDirectory()) {
    for (const name of readdirSync(hooks)) {
      const file = join(hooks, name);
      if (isFile(file)) {
        copyFileSync(file, join(output, name));
      }
    }
  }
  await run(output, "binary-dynamic.txt", ["readelf", "-dW", binary], { signal });
  const ldd = await result(output, "binary-ldd.txt", ["ldd", binary], { signal });
  if (ldd.exitCode || ldd.output.includes("not found")) {
    throw new Error("Packaged desktop binary has unresolved dynamic libraries");
  }
  writeFileSync(join(output, "libraries.txt"), libraries.toSorted().join("\n") + "\n");
  return [dir, join(dir, "x86_64-linux-gnu"), join(dir, "aarch64-linux-gnu")]
    .filter((p) => statSync(p, { throwIfNoEntry: false })?.isDirectory())
    .join(":");
}

export async function withSmokeWorkspace(probe) {
  const controller = new AbortController();
  const signals = ["SIGTERM", "SIGINT", "SIGHUP"];
  const interrupt = (name) => controller.abort(new Error("AppImage smoke interrupted by " + name));
  for (const name of signals) {
    process.on(name, interrupt);
  }
  try {
    const root = mkdtempSync(resolve(tmpdir(), "openclaw-packaged-smoke-"));
    let report;
    try {
      report = await probe(root, controller.signal);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
    await setImmediate();
    controller.signal.throwIfAborted();
    return report;
  } finally {
    for (const name of signals) {
      process.off(name, interrupt);
    }
  }
}

async function qualify(appimage, output, root, options, signal) {
  await collectHost(output, appimage, signal);
  const env = isolatedEnvironment(join(root, "home"));
  const fuse = await launchProbe([appimage], output, "fuse-launch", { cwd: root, env, signal });
  if (options["require-fuse"] && !fuse.alive) {
    throw new Error(`FUSE launch exited with ${fuse.exitCode}`);
  }
  const extraction = await run(output, "extract.log", [appimage, "--appimage-extract"], {
    cwd: root,
    signal,
  });
  if (extraction) {
    throw new Error(`AppImage extraction exited with ${extraction}`);
  }
  const appdir = join(root, "squashfs-root");
  const apprun = join(appdir, "AppRun");
  const binary = join(appdir, "usr/bin/openclaw-desktop");
  for (const path of [apprun, binary]) {
    if (!isFile(path)) {
      throw new Error("Missing packaged runtime file: " + relative(appdir, path));
    }
  }
  const legacyRuntimeAllowed = Boolean(options["allow-legacy-runtime"]);
  const abi = await collectAbiReport(appimage, appdir, {
    allowLegacyRuntime: legacyRuntimeAllowed,
    signal,
  });
  checkAbi(output, abi);
  const shell = {
    ...env,
    LD_LIBRARY_PATH: await inspectLibraries(output, appdir, apprun, binary, signal),
  };
  const tools = resolveGStreamerTools(options["gstreamer-tools-dir"]);
  if (
    await run(output, "gstreamer-selected-tool.txt", [tools[0], "--version"], {
      cwd: appdir,
      env: shell,
      signal,
    })
  ) {
    throw new Error("Selected gst-inspect-1.0 failed under the packaged library path");
  }
  const shells = await probeShells(output, appdir, shell, signal);
  const image = options["shell-container"];
  const containerShells = image ? await probeShells(output, appdir, shell, signal, image) : null;
  const samples = await generateMedia(root, output, signal);
  const gstreamer = await probeGStreamer(appdir, output, shell, samples, tools, signal);
  const extracted = await launchProbe([apprun], output, "extract-launch", {
    cwd: appdir,
    env,
    signal,
  });
  if (!extracted.alive) {
    throw new Error(`Extracted AppRun exited with ${extracted.exitCode}`);
  }
  let uiExitCode = null;
  if (!options["skip-ui"]) {
    uiExitCode = await withUiEnvironment(env, (uiEnv) =>
      run(
        output,
        "atspi-first-run.txt",
        ["/usr/bin/python3", join(import.meta.dirname, "first_run.py"), "--remote-only", apprun],
        { cwd: appdir, env: uiEnv, signal },
      ),
    );
    if (uiExitCode) {
      throw new Error("Packaged first-run AT-SPI smoke failed");
    }
  }
  return { runtime: abi.runtime, fuse, extracted, shells, containerShells, gstreamer, uiExitCode };
}

async function main() {
  const { positionals, values } = parseArgs({
    allowPositionals: true,
    options: {
      output: { type: "string" },
      "expected-sha256": { type: "string" },
      "gstreamer-tools-dir": { type: "string" },
      "require-fuse": { type: "boolean" },
      "shell-container": { type: "string" },
      "skip-ui": { type: "boolean" },
      "allow-legacy-runtime": { type: "boolean" },
      help: { type: "boolean", short: "h" },
    },
  });
  const usage =
    "Usage: node packaged-runtime-smoke.mjs APPIMAGE --output DIR [--expected-sha256 HASH] [--gstreamer-tools-dir DIR] [--require-fuse] [--shell-container IMAGE] [--skip-ui] [--allow-legacy-runtime]";
  if (values.help) {
    console.log(usage);
    return;
  }
  if (positionals.length !== 1 || !values.output) {
    throw new Error(usage);
  }
  if (process.platform !== "linux" || process.geteuid() === 0) {
    throw new Error("Run on Linux as a non-root user");
  }
  if (!process.env.DISPLAY || !process.env.DBUS_SESSION_BUS_ADDRESS) {
    throw new Error("Run inside xvfb-run and dbus-run-session");
  }
  const appimage = realpathSync(positionals[0]);
  const output = resolve(values.output);
  mkdirSync(output, { recursive: true });
  const artifact = basename(appimage);
  const sha256 = withFile(appimage, "r", (fd) => digestFile(fd, Buffer.allocUnsafe(1024 * 1024)));
  writeFileSync(join(output, "sha256.txt"), `${sha256}  ${artifact}\n`);
  if (values["expected-sha256"] && sha256 !== values["expected-sha256"].toLowerCase()) {
    throw new Error(`SHA-256 mismatch: got ${sha256}`);
  }
  const report = await withSmokeWorkspace((root, signal) =>
    qualify(appimage, output, root, values, signal),
  );
  writeFileSync(
    join(output, "summary.json"),
    JSON.stringify(
      {
        artifact,
        legacyRuntimeAllowed: Boolean(values["allow-legacy-runtime"]),
        sha256,
        ...report,
      },
      null,
      2,
    ) + "\n",
  );
  console.log(`PASS: packaged Linux runtime smoke (${artifact})`);
}

if (import.meta.main) {
  try {
    await main();
  } catch (error) {
    console.error("FAIL:", error.message);
    process.exitCode = 1;
  }
}
