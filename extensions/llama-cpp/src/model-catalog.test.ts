import { describe, expect, it } from "vitest";
import type { LlamaCppHardware } from "./hardware.js";
import { recommendLlamaCppModel, resolveLlamaCppCatalogArtifact } from "./model-catalog.js";

const GIB = 1024 ** 3;
const SMALL_MODEL = "qwen3.5-4b-q4_k_m";
const MEDIUM_MODEL = "qwen3.5-9b-q4_k_m";

function hardware(memoryGiB: number): LlamaCppHardware {
  const memoryBytes = Math.round(memoryGiB * GIB);
  return {
    platform: "darwin",
    arch: "arm64",
    totalMemoryBytes: memoryBytes,
    availableMemoryBytes: memoryBytes,
    availableDiskBytes: 100 * GIB,
    availableRuntimeDiskBytes: 100 * GIB,
    sharedDisk: true,
    accelerator: { kind: "metal" },
  };
}

describe("local model recommendation", () => {
  it.each([
    { ram: 64, backend: "cpu" as const, modelId: MEDIUM_MODEL },
    { ram: 64, backend: "vulkan" as const, modelId: MEDIUM_MODEL },
  ])("recommends a resident 64K model for $ram GiB on $backend", ({ ram, backend, modelId }) => {
    const result = recommendLlamaCppModel(hardware(ram), backend);

    expect(result).toMatchObject({
      kind: "recommended",
      recipe: { model: { id: modelId, contextWindow: 65536 } },
    });
  });

  it("uses the smaller cache budget on a 24 GiB NVIDIA card", () => {
    const host = hardware(64);
    host.accelerator = {
      kind: "cuda",
      devices: [
        {
          name: "NVIDIA Device",
          totalMemoryBytes: 24 * GIB,
          availableMemoryBytes: 24 * GIB,
          driverVersion: "580.65.06",
          computeCapability: 8.9,
        },
      ],
    };

    expect(recommendLlamaCppModel(host, "cuda")).toMatchObject({
      kind: "recommended",
      recipe: { model: { id: "muse-glimmer-30b-q4_k_m" } },
    });
  });

  it("charges only missing artifacts when retrying a cached model", () => {
    const host = { ...hardware(8), availableDiskBytes: 128 * 1024 ** 2 };
    expect(recommendLlamaCppModel(host, "metal")).toEqual({
      kind: "unavailable",
      reason:
        "There is not enough free disk space for a recommended model, embeddings, and the runtime. Free space in the model cache and retry setup.",
    });
    expect(
      recommendLlamaCppModel(host, "metal", {
        modelIds: new Set([SMALL_MODEL]),
        embedding: true,
        runtime: true,
      }),
    ).toMatchObject({
      kind: "recommended",
      recipe: { model: { id: SMALL_MODEL } },
    });
    expect(
      recommendLlamaCppModel(host, "metal", {
        modelIds: new Set([SMALL_MODEL]),
        embedding: true,
      }),
    ).toMatchObject({ kind: "unavailable" });
  });

  it.each([
    { cacheGiB: 0.125, runtimeGiB: 10, cached: true, kind: "recommended" },
    { cacheGiB: 100, runtimeGiB: 1, cached: false, kind: "unavailable" },
  ])(
    "checks separate cache/runtime volumes ($cacheGiB/$runtimeGiB GiB)",
    ({ cacheGiB, runtimeGiB, cached, kind }) => {
      const host = {
        ...hardware(8),
        availableDiskBytes: cacheGiB * GIB,
        availableRuntimeDiskBytes: runtimeGiB * GIB,
        sharedDisk: false,
      };
      const result = recommendLlamaCppModel(
        host,
        "metal",
        cached
          ? {
              modelIds: new Set([SMALL_MODEL]),
              embedding: true,
            }
          : {},
      );

      expect(result.kind).toBe(kind);
      if (result.kind === "unavailable") {
        expect(result.reason).toMatch(/runtime/u);
      }
    },
  );

  it("explains when disk space cannot be measured", () => {
    expect(
      recommendLlamaCppModel({ ...hardware(32), availableDiskBytes: undefined }, "metal"),
    ).toMatchObject({
      kind: "unavailable",
      reason: expect.stringMatching(/permissions/u),
    });
  });

  it.each(["cpu", "metal"] as const)(
    "explains the available-memory shortfall on an eligible 8 GiB %s host",
    (backend) => {
      const result = recommendLlamaCppModel(
        { ...hardware(8), availableMemoryBytes: 3 * GIB },
        backend,
      );

      expect(result.kind).toBe("unavailable");
      expect(result.reason).toContain("8 GiB total");
      expect(result.reason).toContain("3 GiB available now");
      expect(result.reason).toContain("3 GiB memory budget");
      expect(result.reason).toContain("Qwen3.5 4B (Q4_K_M)");
      expect(result.reason).toContain("needs a 6 GiB memory budget");
      expect(result.reason).toContain("needs about 6 GiB available");
      expect(result.reason).toContain("3 GiB more");
      expect(result.reason).toContain("Close other applications and retry");
    },
  );

  it("explains that freeing memory cannot help a 4 GiB host below every recipe floor", () => {
    const result = recommendLlamaCppModel(hardware(4), "metal");

    expect(result.kind).toBe("unavailable");
    expect(result.reason).toContain("4 GiB total");
    expect(result.reason).toContain("4 GiB available now");
    expect(result.reason).toContain("2 GiB memory budget");
    expect(result.reason).toContain("below every recommended recipe");
    expect(result.reason).toContain("at least 8 GiB total");
    expect(result.reason).toContain("Freeing memory cannot");
    expect(result.reason).not.toContain("Close other applications");
    expect(result.reason).toContain("existing GGUF or external server");
    expect(result.reason).toMatch(
      /embedding-only.*0\.3 GB.*memory\.search\.provider.*local.*models auth login --provider llama-cpp --method local/su,
    );
  });

  it.each([
    [7.7, "7.7 GiB"],
    [7.96, "7.96 GiB"],
    [8 - 1 / GIB, "just under 8 GiB"],
  ] as const)(
    "shows usable and available RAM below the floor without rounding up (%s GiB)",
    (ram, shown) => {
      const result = recommendLlamaCppModel(hardware(ram), "cpu");

      expect(result.kind).toBe("unavailable");
      expect(result.reason).toContain(`Usable host memory: ${shown} total, ${shown} available now`);
      expect(result.reason).toContain("at least 8 GiB total required");
      expect(result.reason).toContain(
        "The operating system reports usable memory, which can be less than the installed RAM.",
      );
      expect(result.reason).toContain("Freeing memory cannot");
      expect(result.reason).not.toContain("Close other applications");
    },
  );

  it("does not round a nearly sufficient budget up or the remaining shortfall to zero", () => {
    const result = recommendLlamaCppModel(
      { ...hardware(8), availableMemoryBytes: 6 * GIB - 1 },
      "cpu",
    );
    expect(result.kind).toBe("unavailable");
    expect(result.reason).toContain("just under 6 GiB memory budget");
    expect(result.reason).toContain("just under 6 GiB available now");
    expect(result.reason).toContain("less than 0.01 GiB more");
  });

  it("does not suggest freeing host memory alone will fix a CUDA budget shortfall", () => {
    const host = hardware(64);
    host.accelerator = {
      kind: "cuda",
      devices: [
        {
          name: "NVIDIA Device",
          totalMemoryBytes: 4 * GIB,
          availableMemoryBytes: 4 * GIB,
          driverVersion: "580.65.06",
        },
      ],
    };

    const result = recommendLlamaCppModel(host, "cuda");

    expect(result.kind).toBe("unavailable");
    expect(result.reason).toContain("64 GiB total");
    expect(result.reason).toContain("64 GiB available now");
    expect(result.reason).toContain("3 GiB memory budget");
    expect(result.reason).toContain("needs a 6 GiB memory budget");
    expect(result.reason).toContain("single GPU");
    expect(result.reason).not.toContain("Close other applications");
  });

  it("resolves the selected immutable download and rejects arbitrary sources", () => {
    const result = recommendLlamaCppModel(hardware(8), "metal");
    if (result.kind !== "recommended") {
      throw new Error(result.reason);
    }
    const source = result.recipe.model.params?.modelPath;
    expect(typeof source).toBe("string");
    const artifact = resolveLlamaCppCatalogArtifact(String(source));

    expect(artifact).toMatchObject({
      url: expect.stringContaining("/resolve/e87f176479d0855a907a41277aca2f8ee7a09523/"),
      expectedSize: 2_740_937_888,
      expectedSha256: "00fe7986ff5f6b463e62455821146049db6f9313603938a70800d1fb69ef11a4",
    });
    expect(resolveLlamaCppCatalogArtifact("hf:example/arbitrary/model.gguf")).toBeUndefined();
  });
});
