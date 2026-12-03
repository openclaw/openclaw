import { createDeferred } from "openclaw/plugin-sdk/extension-shared";
import { describe, expect, it } from "vitest";
import {
  createCopilotIsolatedCompletionParams,
  createCopilotIsolatedHarnessFixture as isolated,
} from "./isolated-completion.test-support.js";

const ISOLATED = createCopilotIsolatedCompletionParams({ thinkLevel: "high" });

describe("Copilot isolated completion lifecycle", () => {
  it.each(["standard", "high", "max"])(
    "uses the Fusion %s tier for isolated completions",
    async (fusionTier) => {
      const f = isolated({ content: "Four.", messageId: "fusion-answer" });
      const result = await f.complete({
        modelId: "fusion",
        authorization: {
          ...ISOLATED.authorization,
          model: { ...ISOLATED.authorization.model, id: "fusion" },
        },
        config: {
          agents: {
            defaults: { models: { "github-copilot/fusion": { params: { fusionTier } } } },
          },
        },
      });
      expect(result?.assistant.content).toEqual([{ type: "text", text: "Four." }]);
      expect(f.createSession).toHaveBeenCalledWith(
        expect.objectContaining({ model: "fusion", capi: { fusionTier } }),
      );
    },
  );

  it("waits for remote export to be disabled before isolated inference", async () => {
    const f = isolated();
    const entered = createDeferred<void>();
    const disabled = createDeferred<void>();
    f.session.rpc.remote.disable.mockImplementation(() => {
      entered.resolve();
      return disabled.promise;
    });
    const pending = f.complete();
    await entered.promise;
    expect(f.session.sendAndWait).not.toHaveBeenCalled();
    disabled.resolve();
    await pending;
    expect(f.session.sendAndWait).toHaveBeenCalledOnce();
  });

  it("does not send isolated prompts when disabling remote export fails", async () => {
    const f = isolated();
    f.session.rpc.remote.disable.mockRejectedValue(new Error("remote export remains active"));
    await expect(f.complete()).rejects.toThrow("remote export remains active");
    expect(f.session.sendAndWait).not.toHaveBeenCalled();
    expect(f.session.disconnect).toHaveBeenCalledOnce();
  });
});
