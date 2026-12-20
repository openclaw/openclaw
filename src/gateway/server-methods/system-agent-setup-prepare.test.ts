import { expectDefined } from "@openclaw/normalization-core";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { resetCommandQueueStateForTest } from "../../process/command-queue.test-support.js";
import { whenAdmittedWizardSessionSettled } from "./setup-admission.js";
import { invoke, makeContext } from "./system-agent-setup.test-support.js";

const mocks = vi.hoisted(() => ({
  activate: vi.fn(),
  snapshot: vi.fn(),
}));

// mock-isolation: The activation owner verifies and commits; these tests only check what prepare asks of it.
vi.mock("../../setup-inference/setup-inference.js", () => ({
  activateSetupInference: mocks.activate,
}));
// mock-isolation: Controlled snapshots, never the operator's configuration.
vi.mock("../../wizard/setup.shared.js", () => ({
  readSetupConfigFileSnapshot: mocks.snapshot,
}));

const cloud: OpenClawConfig = { agents: { defaults: { model: "openai/gpt-5.6-luna" } } };
const installed: OpenClawConfig = {
  ...cloud,
  models: { providers: { "llama-cpp": { baseUrl: "http://127.0.0.1:8080/v1", models: [] } } },
};

describe("openclaw.setup provider preparation", () => {
  afterEach(() => {
    vi.resetAllMocks();
    resetCommandQueueStateForTest();
  });

  it.each([
    ["a new provider", cloud, "llama-cpp/muse"],
    ["a provider with no default model", { models: installed.models }, "llama-cpp/muse"],
    ["an installed provider whose model file went missing", installed, undefined],
  ])(
    "verifies before saving and names a model to select only for %s",
    async (_label, sourceConfig, preparedModelRef) => {
      mocks.snapshot.mockResolvedValue({ exists: true, valid: true, sourceConfig });
      mocks.activate.mockResolvedValue({
        ok: true,
        latencyMs: 1,
        modelRef: "llama-cpp/muse",
        lines: [],
      });
      const { wizardSessions, context } = makeContext();

      await invoke("openclaw.setup.prepare.start", context, {
        sessionId: "prepare",
        authChoice: "llama-cpp",
        agentId: "main",
      });
      const session = expectDefined(wizardSessions.get("prepare"), "prepare wizard session");
      const done = await session.next();
      await whenAdmittedWizardSessionSettled(session);

      expect(mocks.activate).toHaveBeenCalledWith(
        expect.objectContaining({
          kind: "provider-auth",
          authChoice: "llama-cpp",
          agentId: "main",
          selectModel: false,
        }),
      );
      expect(done).toMatchObject({ done: true, status: "done" });
      expect(done.preparedModelRef).toBe(preparedModelRef);
    },
  );
});
