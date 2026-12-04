import path from "node:path";
import type { ArchiveExtractLimits } from "openclaw/plugin-sdk/archive";
import { resolveLlamaCppDataDir } from "./defaults.js";

export const LLAMA_SERVER_RELEASE = "b10809";
export const LLAMA_SERVER_BUILD = 10_809;
export const LLAMA_SERVER_COMMIT = "5266f24da75dc449bd56cbed7addb9c8e4a6a73e";

export const DEFAULT_LLAMA_SERVER_VERSION = {
  release: LLAMA_SERVER_RELEASE,
  build: LLAMA_SERVER_BUILD,
  commit: LLAMA_SERVER_COMMIT,
};
const LINUX_ARM64_CUDA_VERSION = {
  release: "b12977",
  build: 12_977,
  commit: "1579b02545274244eb159d204218d8dfab37baf0",
};
const LINUX_ARM64_CUDA_ARCHIVE = `llama-${LINUX_ARM64_CUDA_VERSION.release}-bin-ubuntu-cuda-13.5-arm64`;

type RegularFileAliases = ReadonlyArray<readonly [source: string, aliases: readonly string[]]>;

export type LlamaServerArchive = {
  archive: "tar.gz" | "zip";
  archiveRoot: string;
  name: string;
  sha256: string;
  sizeBytes?: number;
  url?: string;
  regularFileAliases: RegularFileAliases;
  limits?: ArchiveExtractLimits;
};

export type LlamaServerAsset = LlamaServerArchive & {
  platform: NodeJS.Platform;
  arch: string;
  backend: "metal" | "cpu" | "cuda";
  executable: string;
  dependencies?: readonly LlamaServerDependency[];
  version?: typeof DEFAULT_LLAMA_SERVER_VERSION;
};

type WindowsVcRuntimeDependency = {
  archive: "vc-redist";
  containerOffset: number;
  containerSize: number;
  files: ReadonlyArray<{ source: string; target: string }>;
  name: string;
  nestedCabinet: string;
  sha256: string;
  size: number;
  url: string;
};

export type LlamaServerDependency =
  | (LlamaServerArchive & { files: readonly string[] })
  | WindowsVcRuntimeDependency;

const MEBIBYTE = 1024 * 1024;
const CUDA_ARCHIVE_LIMITS = {
  maxArchiveBytes: 400 * MEBIBYTE,
  maxExtractedBytes: 600 * MEBIBYTE,
  maxEntryBytes: 521 * MEBIBYTE,
};

// llama.cpp's Windows release binaries dynamically link the Visual C++ runtime.
// Keep the current supported runtime app-local because managed llama-server runs
// outside any MSIX package graph, including Store-installed OpenClaw. The pinned
// Burn container metadata selects only the imported runtime DLLs from Microsoft's
// signed 14.51.36247 redistributable bundles.
const WINDOWS_X64_VC_RUNTIME = {
  archive: "vc-redist",
  name: "VC_redist.x64.exe",
  url: "https://download.visualstudio.microsoft.com/download/pr/ebdab8e5-1d7b-4d9f-a11b-cbb1720c3b12/843068991DAAA1F73AD9F6239BCE4D0F6A07A51F18C37EA2A867E9BECA71295C/VC_redist.x64.exe",
  sha256: "843068991daaa1f73ad9f6239bce4d0f6a07a51f18c37ea2a867e9beca71295c",
  size: 18_731_856,
  containerOffset: 630_000,
  containerSize: 18_091_661,
  nestedCabinet: "a4",
  files: [
    { source: "msvcp140.dll_amd64", target: "msvcp140.dll" },
    { source: "vcruntime140.dll_amd64", target: "vcruntime140.dll" },
    { source: "vcruntime140_1.dll_amd64", target: "vcruntime140_1.dll" },
  ],
} as const satisfies WindowsVcRuntimeDependency;

const WINDOWS_ARM64_VC_RUNTIME = {
  archive: "vc-redist",
  name: "VC_redist.arm64.exe",
  url: "https://download.visualstudio.microsoft.com/download/pr/ece44298-3977-4f73-ab91-c13fe79cfea8/B70EF586669A620A0A30A1156969C05C6A3831DC8F8BC992DA75779D2A92F944/VC_redist.arm64.exe",
  sha256: "b70ef586669a620a0a30a1156969c05c6a3831dc8f8bc992da75779d2a92f944",
  size: 11_870_816,
  containerOffset: 684_112,
  containerSize: 11_176_508,
  nestedCabinet: "a1",
  files: [
    { source: "msvcp140.dll_arm64", target: "msvcp140.dll" },
    { source: "vcruntime140.dll_arm64", target: "vcruntime140.dll" },
  ],
} as const satisfies WindowsVcRuntimeDependency;

// These basenames are authenticated by the adjacent release checksum. Archive-provided
// links are ignored; update this manifest together with each pinned llama.cpp release.
const MACOS_ALIASES = [
  ["libggml-rpc.0.23.0.dylib", ["libggml-rpc.0.dylib", "libggml-rpc.dylib"]],
  ["libllama.0.4.0.dylib", ["libllama.0.dylib", "libllama.dylib"]],
  ["libmtmd.0.4.0.dylib", ["libmtmd.0.dylib", "libmtmd.dylib"]],
  ["libggml.0.23.0.dylib", ["libggml.0.dylib", "libggml.dylib"]],
  ["libggml-base.0.23.0.dylib", ["libggml-base.0.dylib", "libggml-base.dylib"]],
  ["libggml-blas.0.23.0.dylib", ["libggml-blas.0.dylib", "libggml-blas.dylib"]],
  ["libllama-common.0.4.0.dylib", ["libllama-common.0.dylib", "libllama-common.dylib"]],
  ["libggml-cpu.0.23.0.dylib", ["libggml-cpu.0.dylib", "libggml-cpu.dylib"]],
] as const satisfies RegularFileAliases;

const MACOS_METAL_ALIASES = [
  ...MACOS_ALIASES,
  ["libggml-metal.0.23.0.dylib", ["libggml-metal.0.dylib", "libggml-metal.dylib"]],
] as const satisfies RegularFileAliases;

const LINUX_ALIASES = [
  ["libllama.so.0.4.0", ["libllama.so.0", "libllama.so"]],
  ["libggml.so.0.23.0", ["libggml.so.0", "libggml.so"]],
  ["libmtmd.so.0.4.0", ["libmtmd.so.0", "libmtmd.so"]],
  ["libggml-base.so.0.23.0", ["libggml-base.so.0", "libggml-base.so"]],
  ["libllama-common.so.0.4.0", ["libllama-common.so.0", "libllama-common.so"]],
] as const satisfies RegularFileAliases;

const LINUX_ARM64_CUDA_ALIASES = [
  ["libllama.so.1.1.1", ["libllama.so.1", "libllama.so"]],
  ["libggml.so.1.2.0", ["libggml.so.1", "libggml.so"]],
  ["libmtmd.so.1.1.1", ["libmtmd.so.1", "libmtmd.so"]],
  ["libggml-base.so.1.2.0", ["libggml-base.so.1", "libggml-base.so"]],
  ["libllama-common.so.1.1.1", ["libllama-common.so.1", "libllama-common.so"]],
] as const satisfies RegularFileAliases;

const LLAMA_SERVER_ASSETS: LlamaServerAsset[] = [
  {
    platform: "darwin",
    arch: "arm64",
    backend: "metal",
    archive: "tar.gz",
    archiveRoot: `llama-${LLAMA_SERVER_RELEASE}`,
    name: `llama-${LLAMA_SERVER_RELEASE}-bin-macos-arm64.tar.gz`,
    sha256: "7d692df9e1e386e62f1c12b843903218041e6cd74c9415aa39a7ed3176f9eaa2",
    sizeBytes: 11_123_196,
    executable: "llama-server",
    regularFileAliases: MACOS_METAL_ALIASES,
  },
  {
    platform: "darwin",
    arch: "x64",
    backend: "cpu",
    archive: "tar.gz",
    archiveRoot: `llama-${LLAMA_SERVER_RELEASE}`,
    name: `llama-${LLAMA_SERVER_RELEASE}-bin-macos-x64.tar.gz`,
    sha256: "13b34aa8a5d87341a21065a83f54a8167e1aaa6fe0d66065de01632a1ed64be6",
    sizeBytes: 11_175_330,
    executable: "llama-server",
    regularFileAliases: MACOS_ALIASES,
  },
  {
    platform: "linux",
    arch: "arm64",
    backend: "cuda",
    version: LINUX_ARM64_CUDA_VERSION,
    archive: "tar.gz",
    archiveRoot: `llama-${LINUX_ARM64_CUDA_VERSION.release}`,
    name: `${LINUX_ARM64_CUDA_ARCHIVE}.tar.gz`,
    sha256: "add44c88a3ba71f6738f7d8532786d1281a93606410e6e1cd53dd219828e0ca1",
    sizeBytes: 228_562_021,
    executable: "llama-server",
    regularFileAliases: LINUX_ARM64_CUDA_ALIASES,
    limits: CUDA_ARCHIVE_LIMITS,
    dependencies: [
      {
        archive: "tar.gz",
        archiveRoot: `cudart-${LINUX_ARM64_CUDA_ARCHIVE}`,
        name: `cudart-${LINUX_ARM64_CUDA_ARCHIVE}.tar.gz`,
        sha256: "30ce779518936d77631f76c507dfe944074b3b1e3018e900c4252377e1378853",
        sizeBytes: 559_873_948,
        regularFileAliases: [],
        files: ["libcublas.so.13", "libcublasLt.so.13", "libcudart.so.13"],
        limits: {
          maxArchiveBytes: 540 * MEBIBYTE,
          maxExtractedBytes: 700 * MEBIBYTE,
          maxEntryBytes: 625 * MEBIBYTE,
          maxEntries: 4,
        },
      },
    ],
  },
  {
    platform: "linux",
    arch: "arm64",
    backend: "cpu",
    archive: "tar.gz",
    archiveRoot: `llama-${LLAMA_SERVER_RELEASE}`,
    name: `llama-${LLAMA_SERVER_RELEASE}-bin-ubuntu-arm64.tar.gz`,
    sha256: "f2b7333971e1b7b42e9268bfdbfa30f5f56e2897156084d2251385df94aec358",
    sizeBytes: 13_380_118,
    executable: "llama-server",
    regularFileAliases: LINUX_ALIASES,
  },
  {
    platform: "linux",
    arch: "x64",
    backend: "cpu",
    archive: "tar.gz",
    archiveRoot: `llama-${LLAMA_SERVER_RELEASE}`,
    name: `llama-${LLAMA_SERVER_RELEASE}-bin-ubuntu-x64.tar.gz`,
    sha256: "5e34434ddc6d03cd1584f403201aff0d4bd1a5793a72ff7e286532dfd1e4b941",
    sizeBytes: 16_734_586,
    executable: "llama-server",
    regularFileAliases: LINUX_ALIASES,
  },
  {
    platform: "win32",
    arch: "x64",
    backend: "cuda",
    archive: "zip",
    archiveRoot: ".",
    name: `llama-${LLAMA_SERVER_RELEASE}-bin-win-cuda-12.4-x64.zip`,
    sha256: "c77bfcd9ed8d91e8721a2d6a290b907fddd4fa5412a47b21c6fa1709116b85f9",
    sizeBytes: 253_938_543,
    executable: "llama-server.exe",
    regularFileAliases: [],
    limits: CUDA_ARCHIVE_LIMITS,
    dependencies: [
      {
        archive: "zip",
        archiveRoot: ".",
        name: "cudart-llama-bin-win-cuda-12.4-x64.zip",
        sha256: "8c79a9b226de4b3cacfd1f83d24f962d0773be79f1e7b75c6af4ded7e32ae1d6",
        sizeBytes: 391_443_627,
        regularFileAliases: [],
        files: ["cublas64_12.dll", "cublasLt64_12.dll", "cudart64_12.dll"],
        limits: { ...CUDA_ARCHIVE_LIMITS, maxEntries: 3 },
      },
      WINDOWS_X64_VC_RUNTIME,
    ],
  },
  {
    platform: "win32",
    arch: "arm64",
    backend: "cpu",
    archive: "zip",
    archiveRoot: ".",
    name: `llama-${LLAMA_SERVER_RELEASE}-bin-win-cpu-arm64.zip`,
    sha256: "c1058fe5764a687275c8d20d6bbc1454e787cdbb8ebb8c37a2f959f2b144dc77",
    sizeBytes: 11_974_499,
    executable: "llama-server.exe",
    regularFileAliases: [],
    dependencies: [WINDOWS_ARM64_VC_RUNTIME],
  },
  {
    platform: "win32",
    arch: "x64",
    backend: "cpu",
    archive: "zip",
    archiveRoot: ".",
    name: `llama-${LLAMA_SERVER_RELEASE}-bin-win-cpu-x64.zip`,
    sha256: "9df3158ed228a641a4b127942d7f459f24c9e13f04682659d05c00c80099b6b5",
    sizeBytes: 18_407_457,
    executable: "llama-server.exe",
    regularFileAliases: [],
    dependencies: [WINDOWS_X64_VC_RUNTIME],
  },
];

export function selectLlamaServerAsset(
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
  acceleration?:
    | { kind: "cpu" | "metal" }
    | { kind: "cuda"; devices: readonly { driverVersion: string; computeCapability?: number }[] },
): LlamaServerAsset {
  const backend =
    acceleration?.kind ?? (platform === "darwin" && arch === "arm64" ? "metal" : "cpu");
  if (backend === "cuda" && acceleration?.kind === "cuda") {
    const linuxArm64 = platform === "linux" && arch === "arm64";
    if (!linuxArm64 && (platform !== "win32" || arch !== "x64")) {
      throw new Error(
        `No verified CUDA llama-server ${LLAMA_SERVER_RELEASE} build is available for ${platform}/${arch}. Install a CUDA-enabled llama-server manually and configure its absolute path, or explicitly choose CPU setup.`,
      );
    }
    // Require the matching driver branch. CUDA minor-version compatibility does
    // not guarantee PTX JIT support.
    const [minimumMajor, minimumMinor] = linuxArm64 ? ([620, 0] as const) : ([551, 78] as const);
    const minimumCompute = linuxArm64 ? 7.5 : 5;
    const compatible =
      acceleration.devices.length > 0 &&
      acceleration.devices.every((device) => {
        const version = /^(\d+)\.(\d+)(?:\.\d+)?$/u.exec(device.driverVersion);
        const driver =
          version &&
          (Number(version[1]) > minimumMajor ||
            (Number(version[1]) === minimumMajor && Number(version[2]) >= minimumMinor));
        return (
          driver &&
          (device.computeCapability === undefined || device.computeCapability >= minimumCompute)
        );
      });
    if (!compatible) {
      throw new Error(
        `The verified CUDA ${linuxArm64 ? "13.5" : "12.4"} build requires NVIDIA driver ${linuxArm64 ? "620.0" : "551.78"} or newer and compute capability ${minimumCompute.toFixed(1)} or newer. Update the NVIDIA driver, configure a compatible llama-server manually, or explicitly choose CPU setup.`,
      );
    }
  }
  const asset = LLAMA_SERVER_ASSETS.find(
    (candidate) =>
      candidate.platform === platform && candidate.arch === arch && candidate.backend === backend,
  );
  if (!asset) {
    throw new Error(
      `No verified llama-server ${LLAMA_SERVER_RELEASE} build is available for ${platform}/${arch}. Install a compatible llama-server manually, then rerun llama.cpp setup with its absolute path.`,
    );
  }
  return asset;
}

export function resolveManagedLlamaServerPaths(asset = selectLlamaServerAsset()): {
  installDir: string;
  command: string;
  presetPath: string;
} {
  const installDir = path.join(
    resolveLlamaCppDataDir(),
    asset.version?.release ?? LLAMA_SERVER_RELEASE,
    `${asset.platform}-${asset.arch}${asset.backend === "cuda" ? (asset.platform === "linux" ? "-cuda-13.5" : "-cuda-12.4") : ""}`,
  );
  return {
    installDir,
    command: path.join(installDir, asset.executable),
    presetPath: path.join(resolveLlamaCppDataDir(), "models.ini"),
  };
}

export function findManagedLlamaServerAsset(
  command: string,
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
): LlamaServerAsset | undefined {
  // Recover only this host's pinned installation, including its selected backend.
  return LLAMA_SERVER_ASSETS.find(
    (asset) =>
      asset.platform === platform &&
      asset.arch === arch &&
      resolveManagedLlamaServerPaths(asset).command === command,
  );
}
