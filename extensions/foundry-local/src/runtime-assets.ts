/** Exact foundry-local-sdk version whose prebuilds and runtime pins are recorded below. */
export const FOUNDRY_LOCAL_SDK_VERSION = "2.5.0";

export type RuntimeArch = "x64" | "arm64";

export type PinnedPackage = {
  id: string;
  url: string;
  size: number;
  /** NuGet catalog `packageHash` (SHA-512, base64). */
  sha512: string;
  entries: Record<RuntimeArch, Array<{ path: string; size: number }>>;
};

/** ORT and GenAI DLLs that foundry-local-sdk's skipped install script would fetch. */
export const PINNED_PACKAGES: readonly PinnedPackage[] = [
  {
    id: "Microsoft.ML.OnnxRuntime 1.32.0",
    url: "https://api.nuget.org/v3-flatcontainer/microsoft.ml.onnxruntime/1.32.0/microsoft.ml.onnxruntime.1.32.0.nupkg",
    size: 184_391_411,
    sha512:
      "fj2P9s5o2s5MvwwdDiCF4frwXUJed1gLh1wb0igCUnonbrvfoHMmAFtaj9atgYbBflcQtE3FQ6zGv/s75FQEsQ==",
    entries: {
      arm64: [
        { path: "runtimes/win-arm64/native/onnxruntime.dll", size: 19_053_920 },
        { path: "runtimes/win-arm64/native/onnxruntime_providers_shared.dll", size: 21_344 },
      ],
      x64: [
        { path: "runtimes/win-x64/native/onnxruntime.dll", size: 20_602_168 },
        { path: "runtimes/win-x64/native/onnxruntime_providers_shared.dll", size: 21_816 },
      ],
    },
  },
  {
    id: "Microsoft.ML.OnnxRuntimeGenAI.Foundry 0.20.0",
    url: "https://api.nuget.org/v3-flatcontainer/microsoft.ml.onnxruntimegenai.foundry/0.20.0/microsoft.ml.onnxruntimegenai.foundry.0.20.0.nupkg",
    size: 26_406_795,
    sha512:
      "c+VYrj7VNk03ZjdzlN2obwmECgo5lLhGdVE79Apg1GRXTtxnQoawRKkt4AOX1fSKO6R2fwQpYrASJwiH4OhpVA==",
    entries: {
      arm64: [{ path: "runtimes/win-arm64/native/onnxruntime-genai.dll", size: 10_128_224 }],
      x64: [{ path: "runtimes/win-x64/native/onnxruntime-genai.dll", size: 10_316_088 }],
    },
  },
];

/** Native files shipped inside foundry-local-sdk 2.5.0 `prebuilds/win32-<arch>/` (SHA-256 hex). */
export const SDK_PREBUILDS: Record<
  RuntimeArch,
  Array<{ name: string; size: number; sha256: string }>
> = {
  arm64: [
    {
      name: "foundry_local.dll",
      size: 20_439_864,
      sha256: "dc8c95670a704ee055a12dde94e5fdfa8e8b7762fb208bdf9d09e209416f8f6d",
    },
    {
      name: "foundry-local-host.exe",
      size: 697_656,
      sha256: "1f3d94aa79c9779dfece1b8472f77317f8d55b11b0d7a667da9161b4a5ce21f1",
    },
    {
      name: "Microsoft.Windows.AI.MachineLearning.dll",
      size: 1_099_072,
      sha256: "2d7399d2c214cab1fdd2a3dc01b32880127734de489fb53cc65a8d0193962a5f",
    },
  ],
  x64: [
    {
      name: "foundry_local.dll",
      size: 15_773_496,
      sha256: "1209b36b956d2211a142256cf6c2277f9c787227475c23917950fd98463783e6",
    },
    {
      name: "foundry-local-host.exe",
      size: 702_776,
      sha256: "40aaf9ddbfc3abe9d6b03692e07bc2fae7834b7b21766a5796ce756addb2e8ce",
    },
    {
      name: "Microsoft.Windows.AI.MachineLearning.dll",
      size: 979_792,
      sha256: "8205a572b36423860a7a584e67d6c4f2dd2ece497ab8a3c82129c114fb6d7be0",
    },
  ],
};

export const RUNTIME_DOWNLOAD_BYTES = PINNED_PACKAGES.reduce((sum, item) => sum + item.size, 0);

export function resolveRuntimeArch(
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
): RuntimeArch | undefined {
  return platform === "win32" && (arch === "x64" || arch === "arm64") ? arch : undefined;
}
