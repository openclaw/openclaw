import { expect, it, vi } from "vitest";
import { replaceSessionEntrySync } from "../config/sessions/session-accessor.js";
import { createDeferredCore } from "../shared/deferred.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { createSessionRowProjection } from "./session-row-projection.js";
import { sessionTitleRequests } from "./session-title-state.js";

it.each([false, true])(
  "only hides the first title, including across reads (fallback ready: %s)",
  async (fallbackReady) => {
    await withOpenClawTestState({ scenario: "minimal" }, async () => {
      const cfg = { agents: { entries: { main: {} } } };
      const key = "agent:main:dashboard:title";
      replaceSessionEntrySync(
        { agentId: "main", sessionKey: key },
        {
          sessionId: "title",
          updatedAt: 1,
          ...(fallbackReady ? { titleFallbackReady: true as const } : {}),
        },
      );
      const projection = await createSessionRowProjection({ cfg });
      await projection.ensureMaterialized();
      const record = projection.capture({ agentId: "main", key })!;
      const target = {
        storePath: record.storeTarget.storePath,
        sessionKey: key,
        sessionId: "title",
        lifecycleRevision: record.entry?.lifecycleRevision,
      };
      const generation = createDeferredCore<boolean>();
      const snapshot = () => projection.snapshot({ agentId: "main", key }).row;
      await vi.waitFor(() => expect(snapshot()?.titlePending).toBe(false));
      const before = projection.materializedCount;
      const started = createDeferredCore();
      const request = sessionTitleRequests.run(target, (markStarted) => {
        markStarted();
        started.resolve();
        return generation.promise;
      });
      try {
        await started.promise;
        expect(snapshot()?.titlePending).toBe(!fallbackReady);
        expect(record.entry).not.toHaveProperty("titlePending");
        expect(projection.materializedCount).toBe(before);
      } finally {
        generation.resolve(false);
        await request;
        expect(snapshot()?.titlePending).toBe(false);
        projection.dispose();
      }
    });
  },
);
