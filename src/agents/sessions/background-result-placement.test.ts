import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { assert, expect, it, vi } from "vitest";
import * as transcriptSnapshot from "../../config/sessions/transcript-snapshot.js";
import { resolveGlobalSet } from "../../shared/global-singleton.js";
import { expectCollected } from "../../test-utils/retention.js";
import { createTestSession } from "./agent-session-loop-correctness.test-support.js";
import { createResourceLoader } from "./agent-session-loop-resource-loader.test-support.js";
import { createBackgroundResultPlacement } from "./background-result-placement.js";
import { withTranscriptState } from "./session-manager-fixtures.test-support.js";
import { SessionManager } from "./session-manager.js";
import { toolResult } from "./session-message-fixtures.test-support.js";

const listeners = resolveGlobalSet(
  Symbol.for("openclaw.internalSessionTranscriptListeners"),
  "close-and-restart",
);

it("reads hydrated tool history without detaching it for background result placement", async () => {
  await withTranscriptState("placement-read", async ({ scope }) => {
    const seed = await SessionManager.openAsync(scope);
    const message = { ...toolResult("ordinary tool result"), details: { files: [["one"]] } };
    const id = await seed.appendMessageAsync(message);
    assert(id);
    const clone = vi.spyOn(transcriptSnapshot, "cloneTranscriptView");
    try {
      for (let turn = 0; turn < 3; turn++) {
        const manager = await SessionManager.openAsync(scope);
        const placement = createBackgroundResultPlacement(manager);
        try {
          expect(await placement.beforeRequest()).toBeUndefined();
        } finally {
          placement.dispose();
        }
      }
      const copies = () => clone.mock.calls.filter(([value]) => asOptionalRecord(value)?.id === id);
      expect(copies()).toHaveLength(0);

      const manager = await SessionManager.openAsync(scope);
      const writable = manager.getEntry(id);
      assert(writable?.type === "message" && writable.message.role === "toolResult");
      expect(writable.message).toEqual(message);
      expect(manager.getEntry(id)).toBe(writable);
      expect(manager.getEntry(id)).toBe(writable);
      expect(copies()).toHaveLength(1);
      writable.message.content.push({ type: "text", text: "SDK edit" });
      const reopened = await SessionManager.openAsync(scope);
      expect(reopened.getEntry(id)).toMatchObject({ message });
    } finally {
      clone.mockRestore();
    }
  });
});

it("does not register a transcript listener when session construction fails", async () => {
  const baseline = new Set(listeners);
  const resourceLoader = await createResourceLoader();
  vi.spyOn(resourceLoader, "getExtensions").mockImplementation(() => {
    throw new Error("extension runtime unavailable");
  });
  try {
    await expect(createTestSession({ resourceLoader })).rejects.toThrow(
      "extension runtime unavailable",
    );
    expect(listeners.size).toBe(baseline.size);
  } finally {
    for (const listener of listeners) {
      if (!baseline.has(listener)) {
        listeners.delete(listener);
      }
    }
  }
});

it("does not retain a transcript manager through an abandoned placement listener", async () => {
  const managers: WeakRef<SessionManager>[] = [];
  const disposers = Array.from({ length: 8 }, () => {
    const manager = SessionManager.inMemory();
    managers.push(new WeakRef(manager));
    return createBackgroundResultPlacement(manager).dispose;
  });
  try {
    await expectCollected(...managers);
  } finally {
    disposers.forEach((dispose) => dispose());
  }
});
