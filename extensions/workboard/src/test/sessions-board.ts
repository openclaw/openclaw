import { afterEach, vi } from "vitest";
import { createWorkboardSessionsBoardService } from "../sessions-board.js";
import type { WorkboardStore } from "../store.js";

const services: Array<ReturnType<typeof createWorkboardSessionsBoardService>> = [];

afterEach(async () => {
  try {
    for (const service of services.splice(0)) {
      await service.stop();
    }
  } finally {
    vi.useRealTimers();
  }
});

/** Adapter tests use real board persistence and fixture session facts. */
export async function startEmptySessionsBoardService(
  store: WorkboardStore,
  facts?: Pick<
    Parameters<typeof createWorkboardSessionsBoardService>[0]["gateway"],
    "readSessionFacts" | "withSessionFacts"
  >,
) {
  const service = createWorkboardSessionsBoardService({
    store,
    gateway: {
      readSessionFacts: vi.fn().mockResolvedValue({ sessions: [] }),
      withSessionFacts: async (_selection, run) =>
        run({ scope: "empty", revision: "empty", sessions: [] }),
      subscribeSessionChanges: () => () => {},
      ...facts,
    },
  });
  services.push(service);
  await service.start({
    config: {},
    stateDir: "unused",
    logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  });
  return service;
}
