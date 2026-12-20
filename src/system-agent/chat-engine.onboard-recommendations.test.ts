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

  it("reads the stored offer without approval or the helper model", async () => {
    await withDelegatedEngine(async ({ engine, store, prepareInference }) => {
      const before = await store.read();
      const listed = await engine.handle("onboard recommendations --json");
      expect(JSON.parse(listed.text)).toEqual([
        { id: "diffs", source: "official-plugin", tier: "recommended" },
        { id: "brave", source: "official-plugin", tier: "optional" },
      ]);
      expect(await store.read()).toEqual(before);
      expect(engine.getPendingOperatorProposal()).toBeNull();
      expect(prepareInference).not.toHaveBeenCalled();
    });
  });

  it.each([
    ["onboard recommendations --json", "[]"],
    ["onboard recommendations", "No stored onboarding recommendations."],
  ])("hides but preserves a mixed legacy offer on %s", async (command, expected) => {
    await withDelegatedEngine(async ({ engine, store, prepareInference }) => {
      const legacy = match("notes", "optional");
      legacy.candidate.source = "clawhub-skill";
      const before = await store.writeOffer({
        inventory: [{ label: "Diffs" }, { label: "Notes" }],
        matches: [match("diffs", "recommended"), legacy],
        answered: false,
        nowMs: 2,
      });

      const listed = await engine.handle(command);
      expect(listed.text).toBe(expected);
      expect(await store.read()).toEqual(before);
      expect(engine.getPendingOperatorProposal()).toBeNull();
      expect(prepareInference).not.toHaveBeenCalled();
    });
  });

  it("stages the acknowledgement for approval and writes only after approval", async () => {
    await withDelegatedEngine(async ({ engine, store, prepareInference }) => {
      const before = await store.read();
      await engine.handle("openclaw onboard recommendations acknowledge");
      const proposal = engine.getPendingOperatorProposal();
      expect(proposal?.operation).toEqual({
        kind: "onboard-recommendations-acknowledge",
        agentId: "main",
      });
      expect(await store.read()).toEqual(before);

      const applied = await engine.resolveOperatorApproval("allow-once", proposal?.hash ?? "");
      expect(applied?.text).toContain("Onboarding recommendations acknowledged.");
      expect((await store.read())?.acceptedAt).toEqual(expect.any(Number));
      expect(prepareInference).not.toHaveBeenCalled();
    });
  });

  it("leaves the offer unchanged when the acknowledgement is denied", async () => {
    await withDelegatedEngine(async ({ engine, store }) => {
      const before = await store.read();
      await engine.handle("onboard recommendations acknowledge");
      const proposal = engine.getPendingOperatorProposal();
      const denied = await engine.resolveOperatorApproval("deny", proposal?.hash ?? "");
      expect(denied?.text).toBe("Denied. No change.");
      expect(await store.read()).toEqual(before);
    });
  });

  it("keeps failed installs pending with an approved --retry", async () => {
    await withDelegatedEngine(async ({ engine, store }) => {
      await engine.handle('onboard recommendations acknowledge --retry "diffs"');
      const proposal = engine.getPendingOperatorProposal();
      expect(proposal?.operation).toMatchObject({ retry: ["diffs"], agentId: "main" });
      const reply = await engine.resolveOperatorApproval("allow-once", proposal?.hash ?? "");
      expect(reply?.text).toContain(
        "Onboarding recommendations updated; 1 left pending for retry.",
      );
      const record = await store.read();
      expect(record?.acceptedAt).toBeNull();
      expect(record?.matches.map((entry) => entry.candidate.id)).toEqual(["diffs"]);
    });
  });

  it("reports a refused acknowledgement instead of success", async () => {
    await withDelegatedEngine(async ({ engine, store, prepareInference }) => {
      const before = await store.read();
      await engine.handle("onboard recommendations acknowledge --retry slack");
      const proposal = engine.getPendingOperatorProposal();
      const unknown = await engine.resolveOperatorApproval("allow-once", proposal?.hash ?? "");
      expect(unknown?.text).toContain("Unknown pending recommendation id: slack");
      expect(unknown?.text).toContain("did not go through");
      expect(unknown?.text).not.toContain("acknowledged.");

      const otherAgent = await engine.handle("onboard recommendations acknowledge --agent writer");
      expect(otherAgent.text).toContain("Not run");
      expect(engine.getPendingOperatorProposal()).toBeNull();
      expect(await store.read()).toEqual(before);
      expect(prepareInference).not.toHaveBeenCalled();
    });
  });
});
