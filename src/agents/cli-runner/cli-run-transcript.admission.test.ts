import { beforeEach, expect, it, vi } from "vitest";
import type { SessionTranscriptRuntimeTarget } from "../../config/sessions/session-accessor.types.js";
import { createDeferredCore } from "../../shared/deferred.js";
import { SessionManager } from "../sessions/session-manager.js";
import { persistCliRunBlock } from "./cli-run-transcript.js";

const mocks = vi.hoisted(() => ({
  append: vi.fn(),
  getTarget: vi.fn<() => SessionTranscriptRuntimeTarget | undefined>(),
  admit: vi.fn<(write: () => void | Promise<void>) => Promise<void>>(),
  owned: vi.fn(),
}));

vi.mock(import("../../config/sessions/transcript-write-context.js"), async (importOriginal) => ({
  ...(await importOriginal()),
  captureOwnedTranscriptWriteAssertion: () => mocks.owned,
}));
// mock-isolation: A supplied manager only records its target and append; storage stays out.
vi.mock("../sessions/session-manager.js", () => ({
  SessionManager: {
    inMemory: () => ({
      getSessionTarget: mocks.getTarget,
      appendMessageAsync: mocks.append,
    }),
  },
}));
vi.mock("../sessions/session-manager-write-admission.js", () => ({
  withSessionManagerWrite: (
    manager: Pick<SessionManager, "getSessionTarget">,
    write: () => void | Promise<void>,
  ) => (manager.getSessionTarget() ? mocks.admit(write) : Promise.resolve(write())),
}));

const target = {
  agentId: "logical",
  sessionKey: "agent:logical:block",
  sessionId: "original-session",
  storePath: "/synthetic/logical-store",
};

beforeEach(() => {
  vi.resetAllMocks();
  mocks.getTarget.mockReturnValue(target);
});

const block = () =>
  persistCliRunBlock(
    {
      ...target,
      sessionTarget: { ...target },
      sessionManager: SessionManager.inMemory(),
      sessionFile: "synthetic",
      workspaceDir: "/synthetic/workspace",
      prompt: "Private text",
      provider: "test-cli",
      timeoutMs: 1_000,
      runId: "blocked-run",
    },
    { message: "Policy block", pluginId: "fixture" },
  );

it.each(["current", "retired"] as const)(
  "waits for admission and rechecks a %s source before appending",
  async (source) => {
    const queued = createDeferredCore();
    const released = createDeferredCore();
    mocks.admit.mockImplementation(async (write) => {
      queued.resolve();
      await released.promise;
      await write();
    });
    const result = block();
    await queued.promise;
    expect(mocks.append).not.toHaveBeenCalled();
    if (source === "retired") {
      mocks.owned.mockImplementation(() => {
        throw new Error("Retired source");
      });
    }
    released.resolve();
    await result;
    if (source === "retired") {
      expect(mocks.append).not.toHaveBeenCalled();
    } else {
      expect(mocks.append).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          role: "user",
          content: [{ type: "text", text: "Policy block" }],
        }),
      );
    }
  },
);

it("keeps a supplied detached manager targetless", async () => {
  mocks.getTarget.mockReturnValue(undefined);
  await block();
  expect(mocks.admit).not.toHaveBeenCalled();
  expect(mocks.owned).not.toHaveBeenCalled();
  expect(mocks.append).toHaveBeenCalledOnce();
});
