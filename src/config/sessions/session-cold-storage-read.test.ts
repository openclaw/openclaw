import { beforeEach, describe, expect, it, vi } from "vitest";
import { readRestoredSessionTranscript } from "./session-cold-storage-read.js";
import { restoreSessionColdTranscript } from "./session-cold-storage.js";
import { SessionTranscriptColdError } from "./session-transcript-cold-error.js";

vi.mock("./session-cold-storage.js", () => ({
  restoreSessionColdTranscript: vi.fn(async () => {}),
}));

const scope = { agentId: "main", sessionId: "retained-transcript" };
beforeEach(() => vi.clearAllMocks());

describe("readRestoredSessionTranscript", () => {
  it.each([false, true])("reads a transcript with restoration needed: %s", async (cold) => {
    const coldRead = {
      target: scope,
      readMetadata: vi.fn(async () => ({ kind: "cold-metadata" as const, archive: undefined })),
    };
    const text = cold ? "retained text" : "hot text";
    const read = vi.fn<() => string | Promise<string>>(() => (cold ? Promise.resolve(text) : text));
    if (cold) {
      read.mockRejectedValueOnce(new SessionTranscriptColdError(scope.sessionId));
    }
    const signal = new AbortController().signal;
    await expect(readRestoredSessionTranscript(scope, read, { coldRead }, signal)).resolves.toBe(
      text,
    );
    expect(read).toHaveBeenCalledTimes(cold ? 2 : 1);
    expect(coldRead.readMetadata).not.toHaveBeenCalled();
    if (cold) {
      expect(restoreSessionColdTranscript).toHaveBeenCalledExactlyOnceWith(
        scope,
        undefined,
        coldRead,
        undefined,
        signal,
      );
    } else {
      expect(restoreSessionColdTranscript).not.toHaveBeenCalled();
    }
  });

  it.each(["access loss", "cancellation"] as const)(
    "stops after restoration on %s",
    async (change) => {
      const revoked = new Error(change);
      const controller = new AbortController();
      let current = true;
      const assertCurrent = () => {
        if (!current) {
          throw revoked;
        }
      };
      vi.mocked(restoreSessionColdTranscript).mockImplementationOnce(async () => {
        if (change === "cancellation") {
          controller.abort(revoked);
        } else {
          current = false;
        }
      });
      const read = vi.fn(() => {
        throw new SessionTranscriptColdError(scope.sessionId);
      });
      await expect(
        readRestoredSessionTranscript(scope, read, { assertCurrent }, controller.signal),
      ).rejects.toBe(revoked);
      expect(read).toHaveBeenCalledOnce();
    },
  );

  it.each([
    [new Error("read unavailable"), false, 1, 0],
    [new SessionTranscriptColdError("another-transcript"), false, 1, 0],
    [new SessionTranscriptColdError(scope.sessionId), true, 1, 0],
    [new SessionTranscriptColdError(scope.sessionId), false, 2, 1],
  ] as const)(
    "propagates %s (readOnly=%s, reads=%i, restorations=%i)",
    async (failure, readOnly, reads, restorations) => {
      const read = vi.fn(() => {
        if (readOnly) {
          throw failure;
        }
        return Promise.reject(failure);
      });
      await expect(
        readRestoredSessionTranscript(scope, read, readOnly ? { readOnly } : undefined),
      ).rejects.toBe(failure);
      expect(read).toHaveBeenCalledTimes(reads);
      expect(restoreSessionColdTranscript).toHaveBeenCalledTimes(restorations);
    },
  );
});
