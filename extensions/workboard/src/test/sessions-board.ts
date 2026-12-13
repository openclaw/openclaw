import type { WorkboardSessionFacts } from "@openclaw/workboard-contract";
import { afterEach, vi } from "vitest";
import type { SessionReferenceGateway } from "../sessions-board-references.js";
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

export function referenceGateway(readable: () => WorkboardSessionFacts[]): SessionReferenceGateway {
  return {
    withSessionFacts: async (selection, run) =>
      run({
        scope: "test",
        revision: "test",
        sessions: selection.activeMinutes
          ? []
          : readable().filter(({ key }) => selection.sessionKeys?.includes(key)),
      }),
  };
}

/** Adapter tests use real board persistence with an empty roster by default. */
export async function startEmptySessionsBoardService(
  store: WorkboardStore,
  gateway: Partial<Parameters<typeof createWorkboardSessionsBoardService>[0]["gateway"]> = {},
) {
  const service = createWorkboardSessionsBoardService({
    store,
    gateway: {
      readSessionFacts: vi.fn().mockResolvedValue({ sessions: [] }),
      withSessionFacts: async (_selection, run) =>
        run({ scope: "empty", revision: "empty", sessions: [] }),
      subscribeSessionChanges: () => () => {},
      ...gateway,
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
