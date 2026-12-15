import { expect, it, vi } from "vitest";
import { setRuntimeConfigSnapshot } from "../config/config.js";
import { deleteSessionEntryLifecycle } from "../config/sessions/session-accessor.js";
import {
  areDiagnosticsEnabledForProcess,
  emitInternalDiagnosticEvent,
  onInternalDiagnosticEvent,
  setDiagnosticsEnabledForProcess,
  waitForDiagnosticEventsDrained,
  type DiagnosticEventPayload,
} from "../infra/diagnostic-events.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { expectCollected } from "../test-utils/retention.js";
import { prepareSessionRowPublication } from "./session-row-presentation.js";
import {
  createTestProjection,
  holdForeground,
  seedRow,
} from "./session-row-projection.read-fixture.test-support.js";
import { prepareSessionRowPublicationView } from "./session-row-publication.js";
import { sessionRowEncodingBytes } from "./session-row-serialization.js";

it("samples the actual resident inventory and releases diagnostics with each projection", async () => {
  const enabled = areDiagnosticsEnabledForProcess();
  const clock = vi.spyOn(performance, "now").mockReturnValue(1);
  setDiagnosticsEnabledForProcess(true);
  let observed:
    | Extract<DiagnosticEventPayload, { type: "sessions.projection.retention" }>
    | undefined;
  const stop = onInternalDiagnosticEvent(
    (event, metadata) => {
      if (metadata.trusted && event.type === "sessions.projection.retention") {
        observed = event;
      }
    },
    { include: ["sessions.projection.retention"] },
  );
  async function sample() {
    emitInternalDiagnosticEvent({
      type: "diagnostic.memory.sample",
      uptimeMs: 1,
      memory: {
        rssBytes: 0,
        heapTotalBytes: 0,
        heapUsedBytes: 0,
        externalBytes: 0,
        arrayBuffersBytes: 0,
      },
    });
    await waitForDiagnosticEventsDrained();
    await waitForDiagnosticEventsDrained();
    return observed;
  }
  try {
    await withOpenClawTestState({ scenario: "minimal" }, async () => {
      const cfg = { agents: { entries: { main: {} } } };
      setRuntimeConfigSnapshot(cfg);
      const key = "agent:main:retention-diagnostic";
      seedRow(key, { sessionId: "retention-diagnostic", updatedAt: 1 });
      using _ = holdForeground();
      using first = await createTestProjection({ cfg, modelCatalog: [] });
      using second = await createTestProjection({ cfg, modelCatalog: [] });
      const presentation = prepareSessionRowPublication(first, Date.now())().getPresentation();
      const compactRow = presentation.snapshot(
        { agentId: "main", key },
        { rowMode: "compact" },
      ).row!;
      presentation.list([compactRow], { rowMode: "compact" });
      const encodingBytes = sessionRowEncodingBytes(compactRow);
      expect(encodingBytes).toBeGreaterThan(0);
      expect(await sample()).toMatchObject({ projections: 2, entries: 2 });
      expect(observed!.estimatedBytes).toBeGreaterThan(0);
      const initialBytes = observed!.estimatedBytes;
      prepareSessionRowPublicationView(first)().lists.clear();
      clock.mockReturnValue(300_001);
      expect((await sample())?.estimatedBytes).toBe(initialBytes + encodingBytes);
      const retired = first.selectEntries().map((row) => new WeakRef(row));
      const storePath = first.selectEntries()[0]!.storeTarget.storePath;
      await deleteSessionEntryLifecycle({
        agentId: "main",
        storePath,
        archiveTranscript: false,
        target: { canonicalKey: key, storeKeys: [key] },
      });
      await Promise.all([first.ensureMaterialized(), second.ensureMaterialized()]);
      expect(await sample()).toMatchObject({ projections: 2, entries: 0 });
      expect(observed!.estimatedBytes).toBe(initialBytes + encodingBytes);
      clock.mockReturnValue(600_001);
      await sample();
      expect(observed!.estimatedBytes).toBeLessThan(initialBytes);
      await expectCollected(...retired);
      first.dispose();
      expect(await sample()).toMatchObject({ projections: 1, entries: 0 });
      second.dispose();
      await waitForDiagnosticEventsDrained();
      expect(observed).toMatchObject({
        projections: 0,
        entries: 0,
        estimatedBytes: 0,
        truncatedProjections: 0,
      });
      observed = undefined;
      expect(await sample()).toBeUndefined();
    });
  } finally {
    clock.mockRestore();
    stop();
    setDiagnosticsEnabledForProcess(enabled);
  }
});
