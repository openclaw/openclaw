import { beforeEach, expect, it, vi } from "vitest";
import { runEmbeddedAttempt } from "./attempt.js";
import type { EmbeddedRunAttemptParams } from "./types.js";

const hooks = vi.hoisted(() => ({ hold: vi.fn(), release: vi.fn(), work: vi.fn() }));
vi.mock("./attempt-local-model-hold.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./attempt-local-model-hold.js")>()),
  holdEmbeddedAttemptLocalModel: hooks.hold,
}));
// The attempt's own work: everything between taking and releasing the hold.
vi.mock("../../../shared/async-work-resources.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../shared/async-work-resources.js")>()),
  runWithAsyncWorkResources: hooks.work,
}));

beforeEach(() => {
  vi.clearAllMocks();
  hooks.hold.mockReturnValue(hooks.release);
});

it.each(["finishes", "fails"] as const)(
  "holds the local model from the start of the attempt until it %s",
  async (outcome) => {
    const input = {
      runId: "run-local-model",
      sessionId: "session-local",
      sessionKey: "agent:main:local",
      provider: "local",
      modelId: "local-model",
      model: { provider: "local", baseUrl: "http://127.0.0.1:8080/v1" },
    } as EmbeddedRunAttemptParams;
    const work = Promise.withResolvers<unknown>();
    hooks.work.mockImplementation(() => work.promise);
    const attempt = runEmbeddedAttempt(input);
    expect(hooks.hold).toHaveBeenCalledExactlyOnceWith(input);
    expect(hooks.work).toHaveBeenCalledOnce();
    expect(hooks.release).not.toHaveBeenCalled();
    if (outcome === "finishes") {
      work.resolve({});
      await attempt;
    } else {
      work.reject(new Error("attempt failed"));
      await expect(attempt).rejects.toThrow("attempt failed");
    }
    expect(hooks.release).toHaveBeenCalledOnce();
  },
);
