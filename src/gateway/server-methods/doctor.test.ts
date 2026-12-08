import { beforeEach, describe, expect, it, vi } from "vitest";
import { ErrorCodes, errorShape } from "../../../packages/gateway-protocol/src/index.js";
import { AgentSelectionRequiredError } from "../../agents/agent-scope-config.js";
import {
  expectObjectFields as expectRecordFields,
  mockFirstObjectArg as mockCallArg,
} from "../../test-utils/mock-call-assertions.js";
import {
  getRuntimeConfig,
  listAgentIds,
  resolveDefaultAgentId,
  resolveAgentWorkspaceDir,
  resolveMemorySearchConfig,
  getMemorySearchManager,
  previewGroundedRemMarkdown,
  dedupeDreamDiaryEntries,
  writeBackfillDiaryEntries,
  removeBackfillDiaryEntries,
  removeGroundedShortTermCandidates,
  repairDreamingArtifacts,
  loadShortTermPromotionDreamingStats,
  DOCTOR_MEMORY_TARGET_METHODS,
  invokeDoctorMemory,
  respondPayload,
  makeDreamingStats,
  useMemoryManagerFixture,
} from "./doctor.test-support.js";

async function memoryPayload(
  method: Parameters<typeof invokeDoctorMemory>[0],
  options: Parameters<typeof invokeDoctorMemory>[2] = {},
) {
  const respond = vi.fn();
  await invokeDoctorMemory(method, respond, options);
  return respondPayload(respond);
}

const memoryStatus = (options: Parameters<typeof invokeDoctorMemory>[2] = {}) =>
  memoryPayload("doctor.memory.status", options);

describe("doctor.memory agent targeting", () => {
  beforeEach(() => {
    getRuntimeConfig.mockReset().mockReturnValue({});
    listAgentIds.mockClear();
    resolveDefaultAgentId.mockReset().mockReturnValue("main");
    resolveAgentWorkspaceDir.mockReset().mockReturnValue("/tmp/openclaw");
    getMemorySearchManager.mockReset().mockResolvedValue({
      manager: null,
      error: "memory search unavailable",
    });
  });

  it.each([
    ["doctor.memory.status", {}, expect.stringContaining("agent"), true],
    ["doctor.memory.status", { agentId: 42 }, "agentId must be a string", false],
    ...DOCTOR_MEMORY_TARGET_METHODS.map(
      (method) => [method, { agentId: "invented" }, 'unknown agent id "invented"', false] as const,
    ),
  ] as const)(
    "rejects invalid agent selection for %s: %j",
    async (method, params, message, selectionRequired) => {
      if (selectionRequired) {
        getRuntimeConfig.mockReturnValue({
          agents: { ownership: "explicit", entries: { ops: {}, research: {} } },
        });
        resolveDefaultAgentId.mockImplementationOnce(() => {
          throw new AgentSelectionRequiredError(["ops", "research"], {
            surface: "doctor memory",
            hint: "Pass agentId to select a configured agent.",
          });
        });
      }
      const respond = vi.fn();
      await invokeDoctorMemory(method, respond, { params, includeCron: true });
      expect(respond).toHaveBeenCalledWith(
        false,
        undefined,
        selectionRequired
          ? expect.objectContaining({ code: ErrorCodes.INVALID_REQUEST, message })
          : errorShape(ErrorCodes.INVALID_REQUEST, message),
      );
      expect(getMemorySearchManager).not.toHaveBeenCalled();
      expect(resolveAgentWorkspaceDir).not.toHaveBeenCalled();
    },
  );
});

describe("doctor.memory.status", () => {
  beforeEach(() => {
    getRuntimeConfig.mockReset().mockReturnValue({});
    resolveDefaultAgentId.mockClear();
    resolveAgentWorkspaceDir.mockReset().mockReturnValue("/tmp/openclaw");
    resolveMemorySearchConfig.mockReset().mockReturnValue({ enabled: true });
    getMemorySearchManager.mockReset();
    previewGroundedRemMarkdown.mockReset();
    dedupeDreamDiaryEntries.mockReset();
    writeBackfillDiaryEntries.mockReset();
    removeBackfillDiaryEntries.mockReset();
    removeGroundedShortTermCandidates.mockReset();
    repairDreamingArtifacts.mockReset();
    loadShortTermPromotionDreamingStats
      .mockReset()
      .mockImplementation(async () => makeDreamingStats());
  });

  it.each(["cached", "selected-plugin"] as const)(
    "returns %s embedding readiness and dreaming configuration",
    async (mode) => {
      if (mode === "selected-plugin") {
        getRuntimeConfig.mockReturnValue({
          plugins: {
            slots: { memory: "memos-local-openclaw-plugin" },
            entries: {
              "memos-local-openclaw-plugin": {
                config: {},
              },
              "memory-core": { config: {} },
            },
          },
        });
      }
      const { close, probeEmbeddingAvailability } = useMemoryManagerFixture({
        status: () => ({ provider: "gemini" }),
        ...(mode === "cached"
          ? {
              probeEmbeddingAvailability: vi.fn().mockResolvedValue({ ok: false }),
              getCachedEmbeddingAvailability: vi.fn(() => ({
                ok: true,
                checked: true,
                cached: true,
                checkedAtMs: 123,
                cacheExpiresAtMs: 456,
              })),
            }
          : {}),
      });
      const payload = await memoryStatus();
      const managerInput = mockCallArg(getMemorySearchManager);
      expect(managerInput.cfg).toBeDefined();
      expectRecordFields(managerInput, { agentId: "main", purpose: "status" });
      expectRecordFields(payload, { agentId: "main", provider: "gemini" });
      expect(probeEmbeddingAvailability).not.toHaveBeenCalled();
      expectRecordFields(
        payload.embedding,
        mode === "cached"
          ? { ok: true, checked: true, cached: true }
          : { ok: false, checked: false },
      );
      expect(close).toHaveBeenCalled();
    },
  );

  it("returns llama.cpp runtime facts created by the deep embedding probe", async () => {
    let probed = false;
    const runtime = {
      engine: "llama.cpp",
      state: "ready",
      backend: "cpu",
      buildInfo: "b10357 (689e227db)",
      model: { id: "embedding-model", path: "/models/embedding.gguf" },
      capabilities: { vision: false, draft: false },
      endpoints: { health: "ready", models: "ready", props: "ready", metrics: "ready" },
    };
    const { close } = useMemoryManagerFixture({
      status: () => ({
        provider: "local",
        ...(probed ? { custom: { llamaCppRuntime: runtime } } : {}),
      }),
      probeEmbeddingAvailability: vi.fn(async () => {
        probed = true;
        return { ok: true };
      }),
    });
    expect((await memoryStatus({ params: { probe: true } })).embeddingRuntime).toEqual(runtime);
    expect(close).toHaveBeenCalled();
  });

  it.each(["missing", "probe failure"] as const)(
    "reports %s memory manager errors",
    async (mode) => {
      const close =
        mode === "missing"
          ? undefined
          : useMemoryManagerFixture({
              status: () => ({ provider: "openai" }),
              probeEmbeddingAvailability: vi.fn().mockRejectedValue(new Error("timeout")),
            }).close;
      if (mode === "missing") {
        getMemorySearchManager.mockResolvedValue({
          manager: null,
          error: "memory search unavailable",
        });
      }
      expectRecordFields(await memoryStatus({ params: { probe: true } }), {
        agentId: "main",
        embedding: {
          ok: false,
          error:
            mode === "missing"
              ? "memory search unavailable"
              : "gateway memory check failed: timeout",
        },
      });
      if (close) {
        expect(close).toHaveBeenCalled();
      }
    },
  );
});
