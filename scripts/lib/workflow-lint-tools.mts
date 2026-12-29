import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import JSZip from "jszip";

// PyPI's published zizmor 1.31.1 wheels contain a native executable, including on Windows.
export const ZIZMOR_VERSION = "1.31.1";
const wheels = {
  macosx_10_12_x86_64: "9696d3c10919a3a2eb086c102f1bc10717f53ef3700a0d6c55a709c274995476",
  macosx_11_0_arm64: "4a70ee3c2721122aff04d5bbad5e448d15384f45de2ecb3c9493fe9dac2bc95f",
  manylinux_2_24_aarch64: "d9b36840c560a8abe39d9ef3d077239aabf6d572c5c2b629c970592a617dbf6f",
  manylinux_2_28_armv7l: "d8a5f86fbf93e65e9d42de9eb4c1855d195c5e9cdeef4f228093ad6711bd8ee4",
  manylinux_2_28_x86_64: "58e878eb2dbd2c6183c105e1ac28c14f7dd1eca44a783f1fe2a69647d012c410",
  musllinux_1_2_aarch64: "c5ccb17fd820bb1ddc63cc9a715e97c063025487e585f640389a86d9dfc97cda",
  musllinux_1_2_armv7l: "385732e55ca152a013b0863213b67be32f94157775354b8ad23cc9c5d70cdc82",
  musllinux_1_2_x86_64: "e7fdf82d31cc67eb1d5030bf2372b25ee2a1c3ad05017e18da70ed138c4accd6",
  win32: "d1d2cdc23e7b11f2d6cbda0df3bee62ee7993a60647650f51c316ccd33365469",
  win_amd64: "3b35b393e8d437e275c7e399047c9892ccc290f3fc5e6aeb9f65a5d3b2a470e0",
} as const;

type WheelPlatform = keyof typeof wheels;

export function zizmorWheel(
  platform = process.platform,
  arch = process.arch,
  report = () =>
    process.report.getReport() as {
      header: { glibcVersionRuntime?: string };
      sharedObjects?: string[];
    },
): WheelPlatform | undefined {
  if (platform === "darwin") {
    if (arch === "arm64") return "macosx_11_0_arm64";
    if (arch === "x64") return "macosx_10_12_x86_64";
  }
  if (platform === "win32") {
    if (arch === "x64") return "win_amd64";
    if (arch === "ia32") return "win32";
  }
  if (platform !== "linux" || !["x64", "arm64", "arm"].includes(arch)) {
    return undefined;
  }
  const runtime = report();
  const glibc = runtime.header.glibcVersionRuntime;
  if (glibc) {
    // A locally built Node can run on older glibc than the published wheel supports.
    const [major = 0, minor = 0] = glibc.split(".").map(Number);
    const minimumMinor = arch === "arm64" ? 24 : 28;
    if (!(major > 2 || (major === 2 && minor >= minimumMinor))) return undefined;
    if (arch === "arm64") return "manylinux_2_24_aarch64";
    if (arch === "arm") return "manylinux_2_28_armv7l";
    return "manylinux_2_28_x86_64";
  }
  if (runtime.sharedObjects?.some((file) => file.includes("musl"))) {
    if (arch === "arm64") return "musllinux_1_2_aarch64";
    if (arch === "arm") return "musllinux_1_2_armv7l";
    return "musllinux_1_2_x86_64";
  }
}

function cacheHome() {
  return process.env.XDG_CACHE_HOME || join(homedir(), ".cache");
}

export function cachedHookExecutable(
  repo: string,
  revision: string,
  tool: "actionlint" | "zizmor",
  usable: (file: string) => boolean,
  home = process.env.PRE_COMMIT_HOME || join(cacheHome(), "pre-commit"),
) {
  const index = join(home, "db.db");
  if (!existsSync(index)) {
    return;
  }
  // pre-commit keys the checkout by URL, revision and dependencies. The unadorned URL
  // is its no-additional-dependencies key. Never choose an executable by a cache-wide search.
  const db = new DatabaseSync(index, { readOnly: true });
  let checkout: string;
  try {
    const row = db.prepare("SELECT path FROM repos WHERE repo = ? AND ref = ?").get(repo, revision);
    if (typeof row?.path !== "string" || !existsSync(row.path)) {
      return;
    }
    checkout = realpathSync(row.path);
  } finally {
    db.close();
  }
  if (dirname(checkout) !== realpathSync(home)) {
    return;
  }
  const head = spawnSync("git", ["-C", checkout, "rev-parse", "--verify", "HEAD"], {
    encoding: "utf8",
    env: { ...process.env, GIT_NO_LAZY_FETCH: "1" },
  });
  if (head.status !== 0 || head.stdout.trim() !== revision) {
    return;
  }
  const envPrefix = tool === "actionlint" ? "golangenv-" : "py_env-";
  const bin = process.platform === "win32" && tool === "zizmor" ? "Scripts" : "bin";
  for (const entry of readdirSync(checkout, { withFileTypes: true })) {
    if (!entry.isDirectory() || !entry.name.startsWith(envPrefix)) {
      continue;
    }
    const dir = join(checkout, entry.name);
    const exe = join(dir, bin, process.platform === "win32" ? tool + ".exe" : tool);
    // Only reuse completed hook installs; a failed/retried install can leave a partial env.
    const stateV1 = join(dir, ".install_state_v1");
    const installed =
      existsSync(join(dir, ".install_state_v2")) ||
      (existsSync(stateV1) &&
        JSON.stringify(JSON.parse(readFileSync(stateV1, "utf8"))) ===
          '{"additional_dependencies":[]}');
    if (
      installed &&
      statSync(exe, { throwIfNoEntry: false })?.isFile() &&
      realpathSync(exe) === exe &&
      usable(exe)
    ) {
      return exe;
    }
  }
}

export async function stageZizmor(platform: WheelPlatform, tempDir: string) {
  const filename = `zizmor-${ZIZMOR_VERSION}-py3-none-${platform}.whl`;
  const cache = join(cacheHome(), "openclaw", "check-workflows");
  const cached = join(cache, filename);
  const cachedWheel = existsSync(cached);
  let bytes: Buffer;
  if (cachedWheel) {
    bytes = readFileSync(cached);
  } else {
    const url = `https://files.pythonhosted.org/packages/py3/z/zizmor/${filename}`;
    const response = await fetch(url, { signal: AbortSignal.timeout(120_000) });
    if (!response.ok) {
      throw new Error(`Could not download ${filename}: HTTP ${response.status}`);
    }
    bytes = Buffer.from(await response.arrayBuffer());
  }
  if (createHash("sha256").update(bytes).digest("hex") !== wheels[platform]) {
    throw new Error(`SHA-256 mismatch for ${filename}`);
  }
  if (!cachedWheel) {
    mkdirSync(cache, { recursive: true, mode: 0o700 });
    const staging = mkdtempSync(join(cache, ".install-"));
    try {
      writeFileSync(join(staging, filename), bytes, { mode: 0o600 });
      renameSync(join(staging, filename), cached);
    } finally {
      rmSync(staging, { recursive: true, force: true });
    }
  }
  const name = process.platform === "win32" ? "zizmor.exe" : "zizmor";
  const archive = await JSZip.loadAsync(bytes);
  const entry = archive.file(`zizmor-${ZIZMOR_VERSION}.data/scripts/${name}`);
  if (!entry) {
    throw new Error(`Missing native executable in ${filename}`);
  }
  const exe = join(tempDir, name);
  writeFileSync(exe, await entry.async("nodebuffer"), { mode: 0o700 });
  return exe;
}
