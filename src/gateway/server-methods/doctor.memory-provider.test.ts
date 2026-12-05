import { expect, test, vi } from "vitest";
import {
  getActiveMemoryProviderCore,
  getMemorySearchManager,
  invokeDoctorMemory,
  loadShortTermPromotionDreamingStats,
  makeDreamingEntry,
  makeDreamingStats,
  resolveActiveMemoryBackendConfig,
  respondPayload,
} from "./doctor.test-support.js";

test("doctor.memory.status reports native provider health without probing legacy embeddings", async () => {
  const close = vi.fn().mockResolvedValue(undefined);
  const health = vi.fn().mockResolvedValue({ status: "degraded", message: "warming" });
  resolveActiveMemoryBackendConfig.mockReturnValue({
    backend: "provider-runtime",
    providerId: "records",
  });
  getActiveMemoryProviderCore.mockResolvedValue({
    providerId: "records",
    provider: { health, close },
  });
  const respond = vi.fn();

  await invokeDoctorMemory("doctor.memory.status", respond);

  expect(getMemorySearchManager).not.toHaveBeenCalled();
  expect(health).toHaveBeenCalledOnce();
  expect(close).toHaveBeenCalledOnce();
  expect(respondPayload(respond)).toMatchObject({
    agentId: "main",
    provider: "records",
    health: { status: "degraded", message: "warming" },
    embedding: { checked: false },
  });
});

// Regression: the provider-runtime branch returned early with health only, so the
// short-term "waiting to promote" panel stayed empty for slots such as memory-lancedb.
test("doctor.memory.status reports the short-term dreaming section for provider-runtime slots", async () => {
  const close = vi.fn().mockResolvedValue(undefined);
  const health = vi.fn().mockResolvedValue({ status: "ready" });
  resolveActiveMemoryBackendConfig.mockReturnValue({
    backend: "provider-runtime",
    providerId: "records",
  });
  getActiveMemoryProviderCore.mockResolvedValue({
    providerId: "records",
    provider: { health, close },
  });
  loadShortTermPromotionDreamingStats.mockResolvedValue(
    makeDreamingStats({
      shortTermCount: 1,
      recallSignalCount: 3,
      totalSignalCount: 3,
      shortTermEntries: [
        makeDreamingEntry("memory/2026-12-04.md", {
          recallCount: 3,
          totalSignalCount: 3,
          lastRecalledAt: "2026-12-04T23:45:00.000Z",
        }),
      ],
    }),
  );
  const respond = vi.fn();

  await invokeDoctorMemory("doctor.memory.status", respond);

  expect(respondPayload(respond)).toMatchObject({
    agentId: "main",
    provider: "records",
    health: { status: "ready" },
    dreaming: {
      shortTermCount: 1,
      totalSignalCount: 3,
      shortTermEntries: [
        expect.objectContaining({
          path: "memory/2026-12-04.md",
          recallCount: 3,
          totalSignalCount: 3,
        }),
      ],
    },
  });
});

test("doctor.memory.status reports provider health when the dreaming store is unreadable", async () => {
  const close = vi.fn().mockResolvedValue(undefined);
  const health = vi.fn().mockResolvedValue({ status: "ready" });
  resolveActiveMemoryBackendConfig.mockReturnValue({
    backend: "provider-runtime",
    providerId: "records",
  });
  getActiveMemoryProviderCore.mockResolvedValue({
    providerId: "records",
    provider: { health, close },
  });
  loadShortTermPromotionDreamingStats.mockResolvedValue(makeDreamingStats());
  const respond = vi.fn();

  await invokeDoctorMemory("doctor.memory.status", respond);

  expect(respondPayload(respond)).toMatchObject({
    agentId: "main",
    provider: "records",
    dreaming: { shortTermCount: 0 },
  });
});
