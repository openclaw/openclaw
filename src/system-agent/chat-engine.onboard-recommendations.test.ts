import { describe, expect, it, vi } from "vitest";
import {
  createOnboardingRecommendationsStore,
  type OnboardingRecommendationsRecord,
} from "../state/onboarding-recommendations.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { SystemAgentChatEngine } from "./chat-engine.js";
import { parseSystemAgentOperation } from "./operations-parse.js";

vi.mock("../config/config.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../config/config.js")>();
  const loadConfigMock = vi.fn(actual.loadConfig);
  return {
    ...actual,
    loadConfig: loadConfigMock,
    captureRuntimeConfigAsyncReader: () => async () => loadConfigMock(),
  };
});

function match(
  id: string,
  tier: "recommended" | "optional",
): OnboardingRecommendationsRecord["matches"][number] {
  return {
    appLabel: id,
    candidateId: id,
    tier,
    reason: `You use ${id}.`,
    candidate: { id, displayName: id, summary: id, source: "official-plugin" },
  };
}

async function withDelegatedEngine(
  run: (params: {
    engine: SystemAgentChatEngine;
    store: ReturnType<typeof createOnboardingRecommendationsStore>;
    prepareInference: ReturnType<typeof vi.fn>;
  }) => Promise<void>,
): Promise<void> {
  await withOpenClawTestState({ label: "delegated-onboard-recommendations" }, async (state) => {
    await state.writeConfig({
      agents: { entries: { main: { workspace: state.workspaceDir } } },
    });
    const store = createOnboardingRecommendationsStore({ workspaceDir: state.workspaceDir });
    await store.writeOffer({
      inventory: [{ label: "Diffs" }, { label: "Brave" }],
      matches: [match("diffs", "recommended"), match("brave", "optional")],
      answered: false,
      nowMs: 1,
    });
    const prepareInference = vi.fn(async () => {
      throw new Error("helper inference is unavailable");
    });
    const engine = new SystemAgentChatEngine({
      surface: "gateway",
      prepareInference,
      operatorApprovalOnly: true,
      requesterAgentId: "main",
    });
    try {
      await run({ engine, store, prepareInference });
    } finally {
      await engine.dispose();
    }
  });
}

describe("delegated onboarding recommendations", () => {
  it("parses the documented commands", () => {
    expect(parseSystemAgentOperation("openclaw onboard recommendations --json")).toEqual({
      kind: "onboard-recommendations",
      json: true,
    });
    expect(
      parseSystemAgentOperation('onboard recommendations acknowledge --retry "diffs" brave'),
    ).toEqual({ kind: "onboard-recommendations-acknowledge", retry: ["diffs", "brave"] });
    expect(parseSystemAgentOperation("onboard recommendations acknowledge --retry")).toMatchObject({
      kind: "none",
    });
  });

  it("reads the stored offer and records the acknowledgement without the helper model", async () => {
    await withDelegatedEngine(async ({ engine, store, prepareInference }) => {
      const listed = await engine.handle("onboard recommendations --json");
      expect(JSON.parse(listed.text)).toEqual([
        { id: "diffs", source: "official-plugin", tier: "recommended" },
        { id: "brave", source: "official-plugin", tier: "optional" },
      ]);

      const acknowledged = await engine.handle("openclaw onboard recommendations acknowledge");
      expect(acknowledged.text).toBe("Onboarding recommendations acknowledged.");
      expect((await store.read())?.acceptedAt).toEqual(expect.any(Number));
      expect(prepareInference).not.toHaveBeenCalled();
    });
  });

  it("keeps failed installs pending with --retry", async () => {
    await withDelegatedEngine(async ({ engine, store }) => {
      const reply = await engine.handle('onboard recommendations acknowledge --retry "diffs"');
      expect(reply.text).toBe("Onboarding recommendations updated; 1 left pending for retry.");
      const record = await store.read();
      expect(record?.acceptedAt).toBeNull();
      expect(record?.matches.map((entry) => entry.candidate.id)).toEqual(["diffs"]);
    });
  });

  it("reports a refused acknowledgement instead of success", async () => {
    await withDelegatedEngine(async ({ engine, store, prepareInference }) => {
      const before = await store.read();
      const unknown = await engine.handle("onboard recommendations acknowledge --retry slack");
      expect(unknown.text).toContain("Unknown pending recommendation id: slack");
      expect(unknown.text).toContain("did not go through");
      expect(unknown.text).not.toContain("acknowledged.");

      const otherAgent = await engine.handle("onboard recommendations acknowledge --agent writer");
      expect(otherAgent.text).toContain("Not run");
      expect(await store.read()).toEqual(before);
      expect(prepareInference).not.toHaveBeenCalled();
    });
  });
});
