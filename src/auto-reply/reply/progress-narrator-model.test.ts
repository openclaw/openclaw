import { beforeEach, expect, it, vi } from "vitest";
import { createTestOperatorAuthority } from "../../agents/admitted-run-context.test-support.js";
import { FailoverError } from "../../agents/failover-error.js";
import { prepareOperatorModelPolicy } from "../../agents/operator-model-policy.js";
import { mockPublishedUtilityModel } from "../../agents/test-helpers/published-utility-model.js";
import {
  generateNarrationWithUtilityModel,
  prepareNarrationModel,
} from "./progress-narrator-model.js";
import { attachProgressNarratorToReplyOptions } from "./progress-narrator.js";

const complete = vi.hoisted(() => vi.fn());
// mock-isolation: Narration fixtures control completion without loading live auth/provider state.
vi.mock("../../agents/isolated-completion.js", () => ({ runIsolatedCompletion: complete }));
const prepared: Parameters<typeof generateNarrationWithUtilityModel>[0]["prepared"] = {
  config: {},
  provider: "openai",
  model: "gpt-test",
  authProfileId: undefined,
  outputTextPolicy: "strict-visible",
  thinkLevel: "off",
  agentId: "main",
  agentDir: "/unused-narration-test",
};
const utilityConfig = {
  agents: {
    defaults: {
      model: { primary: "utility-test/main", fallbacks: ["utility-test/main-backup"] },
      utilityModel: { primary: "utility-test/primary", fallbacks: ["utility-test/backup"] },
    },
  },
  plugins: { enabled: false },
};
beforeEach(() => {
  complete.mockReset();
});

it("sends the progress request and tool notes to the pinned session account in Auto", async () => {
  mockPublishedUtilityModel("local", "chat", "local:session");

  complete.mockResolvedValue({ text: "Checking the invoice." });
  const onNarrationUpdate = vi.fn();
  const opts = attachProgressNarratorToReplyOptions({
    cfg: { agents: { defaults: { model: "primary/chat" } } },
    agentId: "main",
    model: { provider: "local", model: "chat" },
    authProfileId: "local:session",
    userMessage: "Check the invoice",
    opts: { onNarrationUpdate, onToolStart: vi.fn() },
  });
  await opts?.onToolStart?.({ name: "read", phase: "start" });
  await vi.waitFor(() => expect(onNarrationUpdate).toHaveBeenCalled());
  expect(complete).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({
      provider: "local",
      model: "chat",
      authProfileId: "local:session",
      prompt: expect.stringContaining("Check the invoice"),
    }),
  );
});

it("prepares the current narration route and skips a denied fallback after a retryable failure", async () => {
  const cfg = {
    agents: {
      defaults: {
        model: "primary/chat",
        utilityModel: {
          fallbacks: ["forbidden/small", "local/first", "local/denied", "local/backup"],
        },
      },
    },
  };
  const operatorAuthority = createTestOperatorAuthority({
    profileId: "owner",
    scopes: ["operator.write"],
    modelPolicy: prepareOperatorModelPolicy({
      cfg,
      policy: { sourceAgent: "main", allow: ["local/first", "local/backup"] },
      manifestPlugins: [],
    }),
  });
  mockPublishedUtilityModel("local", "backup", "local:session");
  const onNarrationUpdate = vi.fn();
  const opts = attachProgressNarratorToReplyOptions({
    cfg,
    agentId: "main",
    model: { provider: "local", model: "chat" },
    authProfileId: "local:session",
    userMessage: "Check the invoice",
    opts: { operatorAuthority, onNarrationUpdate, onToolStart: vi.fn() },
  });
  mockPublishedUtilityModel("local", "first", "local:session");
  complete.mockImplementation(async ({ model }) => {
    if (model === "first") {
      throw new FailoverError("Fixture server unavailable", { reason: "server_error" });
    }
    return { text: "Checking the invoice." };
  });
  await opts?.onToolStart?.({ name: "read", phase: "start" });
  await vi.waitFor(() =>
    expect(onNarrationUpdate).toHaveBeenCalledWith({ text: "Checking the invoice." }),
  );
  expect(
    complete.mock.calls.map(([{ provider, model, authProfileId }]) => [
      provider,
      model,
      authProfileId,
    ]),
  ).toEqual([
    ["local", "first", "local:session"],
    ["local", "backup", "local:session"],
  ]);
});

it.each(["fallback", "exhausted", "direct", "aborted"] as const)(
  "narration completion: %s",
  async (mode) => {
    const utility = mode === "fallback" || mode === "exhausted";
    const cfg = utility ? utilityConfig : {};
    const selected = utility ? await prepareNarrationModel({ cfg, agentId: "main" }) : prepared;
    if (!selected) {
      throw new Error("Utility model preparation failed");
    }
    const text = utility ? "Checking the requested fix." : "Working on the request.";
    complete.mockImplementation(async ({ model }) => {
      if (utility && (model !== "backup" || mode === "exhausted")) {
        throw new FailoverError("Fixture server unavailable", { reason: "server_error" });
      }
      return { text };
    });
    const result = await generateNarrationWithUtilityModel({
      cfg,
      prepared: selected,
      timeoutMs: 6_000,
      input: utility
        ? { userMessage: "Check the fix", activityNotes: [], previousText: "" }
        : { userMessage: "Inspect the fixture", activityNotes: ["Tool read"], previousText: "" },
      abortSignal: mode === "aborted" ? AbortSignal.abort() : new AbortController().signal,
    });
    expect(result.text).toBe(mode === "exhausted" || mode === "aborted" ? null : text);
    expect(complete.mock.calls.map(([call]) => call.model)).toEqual(
      mode === "aborted" ? [] : utility ? ["primary", "backup"] : ["gpt-test"],
    );
    if (utility) {
      expect(result.error).toEqual(mode === "exhausted" ? expect.any(String) : undefined);
    }
    if (mode === "direct") {
      expect(complete).toHaveBeenCalledWith(
        expect.objectContaining({ purpose: "progress-narration", timeoutMs: 6_000 }),
      );
    }
  },
);
