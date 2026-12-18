import {
  AgentProfilesError,
  type AgentProfileV2Resource,
  parseAgentProfileV2Yaml,
} from "agentprofiles";
import { describe, expect, expectTypeOf, it } from "vitest";
import { isRecordedModelFallbackStop } from "./model-fallback-stop.js";
import { prepareOpenClawModelProfiles } from "./model-profile.js";
import type { PreparedModelProfile, PreparedTaskModelProfile } from "./model-profile.types.js";
import { BASE_MODEL_PROFILE_YAML } from "./model-profiles/base.generated.js";
import { resolveBuiltInModelProfile } from "./model-profiles/built-in.js";

const route = { providerId: "fixture", canonicalModelId: "shared", runtime: "embedded" } as const;
const baseId = "openclaw/base";
const leafId = "fixture/tasks";

function prepareTasks(requiredOwners: AgentProfileV2Resource["requiredOwners"] = []) {
  const base = parseAgentProfileV2Yaml(BASE_MODEL_PROFILE_YAML);
  const profiles: AgentProfileV2Resource[] = [
    {
      ...base,
      requiredOwners,
      spec: {
        ...base.spec,
        common: {
          behavior: {
            chat: {
              requirements: { capabilities: ["tool-calls"] },
              prompt: { instructions: { text: "Chat only." } },
            },
            synthesis: { voice: "inherited" },
          },
        },
      },
    },
    {
      apiVersion: "agentprofiles.io/v2",
      kind: "AgentProfile",
      metadata: { namespace: "fixture", name: "tasks" },
      extends: baseId,
      appliesTo: { tasks: ["decision", "speech-synthesis", "transcription", "realtime"] },
      spec: {
        common: {
          behavior: {
            decision: { reasoning: "off", requirements: { capabilities: ["rank"] } },
            synthesis: { speed: 1.2, requirements: { route: { protocols: ["speech"] } } },
            transcription: { mode: "streaming", segmentation: { mode: "manual" } },
            realtime: {
              mode: "conversation",
              turnDetection: { mode: "server-vad", threshold: 0, createResponse: false },
            },
          },
        },
      },
    },
  ];
  return prepareOpenClawModelProfiles(
    {
      schemaVersion: 2,
      profiles,
      bindings: [{ selector: { canonicalModelId: "shared" }, profileId: leafId }],
    },
    { fallbackProfileId: baseId, packIdentities: { [baseId]: "fixture-pack" } },
  );
}

function expectFallbackStop(resolve: () => unknown) {
  try {
    resolve();
  } catch (error) {
    expect(isRecordedModelFallbackStop(error)).toBe(true);
    return error;
  }
  throw new Error("Expected profile resolution to stop model fallback");
}

describe("task-aware model profiles", () => {
  const resolve = prepareTasks();

  it("preserves concrete chat signatures for fixtures and embedded Tool Search", () => {
    type BuiltInChat = (
      ...args: Parameters<typeof resolveBuiltInModelProfile>
    ) => ReturnType<typeof resolveBuiltInModelProfile>;
    const fixture: BuiltInChat = resolve;
    expectTypeOf<ReturnType<typeof resolve>>().toEqualTypeOf<PreparedModelProfile>();
    expectTypeOf<ReturnType<BuiltInChat>>().toEqualTypeOf<PreparedModelProfile>();
    const native = fixture(
      { ...route, runtime: "native", task: "chat" },
      { supportsRequirements: () => true },
    );
    expect(native.toolSearch).toBeUndefined();
    const embedded = resolveBuiltInModelProfile({ ...route, task: "chat" });
    expect(embedded.toolSearch.defaults.enabled).toBe(true);
  });

  it("applies built-in chat classes only to chat in a mixed task selection", () => {
    for (const task of ["chat", "decision"] as const) {
      const profile = resolveBuiltInModelProfile({ ...route, canonicalModelId: "gpt-5.4", task });
      expectTypeOf(profile).toEqualTypeOf<PreparedTaskModelProfile<"chat" | "decision">>();
      if ("resolved" in profile) {
        expect(task).toBe("chat");
        expect(profile.resolved.context.classes).toContain("openclaw:gpt-5-prompt");
      } else {
        expect(task).toBe("decision");
        expect(profile.context.classes).toBeUndefined();
        expect(profile.profileId).toBe(baseId);
      }
    }
  });

  it("keeps a matching chat model out of the built-in decision route", () => {
    const context = {
      ...route,
      providerId: "qwen",
      canonicalModelId: "qwen4-max",
      task: "decision",
    } as const;
    const decision = resolveBuiltInModelProfile(context);
    expectTypeOf(decision).toEqualTypeOf<PreparedTaskModelProfile<"decision">>();
    expect(decision.profileId).toBe(baseId);
    expect(decision.context).toEqual(context);
    expect(decision.behavior).toBeUndefined();
    expect(decision.diagnostics).toContainEqual({
      profileId: "openclaw/qwen-4-max",
      reason: "openclaw/qwen-4-max:mismatch:task",
    });
    expect(decision).not.toHaveProperty("toolSearch");
    expectFallbackStop(() => resolveBuiltInModelProfile(context, { agent: "openclaw/qwen-4-max" }));
  });

  it("checks only the selected task's requirements on a shared model", () => {
    const chat = resolve(
      { ...route, task: "chat" },
      { supportsRequirements: ({ capabilities }) => capabilities?.[0] === "tool-calls" },
    );
    expect(chat.resolved.profileId).toBe(baseId);
    expect(chat.resolved.common?.behavior?.chat?.prompt?.instructions).toEqual({
      text: "Chat only.",
    });
    expect(chat.resolved.origins).toMatchObject({
      "/behavior/chat/prompt/instructions": { profileId: baseId },
      "/behavior/synthesis/voice": { profileId: baseId },
    });
    expect(chat.toolSearch.defaults.enabled).toBe(true);

    const context = { ...route, task: "decision" } as const;
    const error = expectFallbackStop(() => resolve(context));
    expect(error).toMatchObject({
      message: "The selected route does not satisfy model profile fixture/tasks requirements.",
    });
    const decision = resolve(context, {
      agent: "auto",
      defaults: baseId,
      supportsRequirements: ({ capabilities }) => capabilities?.[0] === "rank",
    });
    expect(decision.selection.source).toBe("model");
    expect(decision.task).toBe("decision");
    expectTypeOf(decision).not.toExtend<PreparedModelProfile>();
    expectTypeOf(decision).not.toExtend<PreparedTaskModelProfile<"speech-synthesis">>();
    expect(decision.behavior?.reasoning).toBe("off");
    expect(Object.keys(decision.origins).toSorted()).toEqual([
      "/behavior/decision/reasoning",
      "/behavior/decision/requirements/capabilities",
    ]);
    expect(decision.origins["/behavior/decision/reasoning"]).toMatchObject({
      profileId: leafId,
      inherited: false,
    });
    expect(decision).not.toHaveProperty("resolved");
    expect(decision).not.toHaveProperty("common");
    expect(decision).not.toHaveProperty("ownerSections");
    expect(decision).not.toHaveProperty("toolSearch");
    expectTypeOf(decision).not.toHaveProperty("toolSearch");
    expectTypeOf<NonNullable<typeof decision.behavior>>().not.toHaveProperty("prompt");
  });

  it("preserves a thrown requirement error across the fallback boundary", () => {
    const failure = new Error("Route requirements unavailable");
    const error = expectFallbackStop(() =>
      resolve(
        { ...route, task: "decision" },
        {
          supportsRequirements: () => {
            throw failure;
          },
        },
      ),
    );
    expect(error).toBe(failure);
  });

  it("stops the fallback loop when a requirement check throws a rate-limit object", async () => {
    const { runWithModelFallback } = await import("./model-fallback-runner.js");
    const refusal = { status: 429 };
    const attempted: string[] = [];
    const result = runWithModelFallback({
      cfg: undefined,
      provider: route.providerId,
      model: route.canonicalModelId,
      manifestPlugins: [],
      fallbacksOverride: ["fixture/other"],
      run: async (providerId, canonicalModelId) => {
        attempted.push(`${providerId}/${canonicalModelId}`);
        return resolve(
          { providerId, canonicalModelId, runtime: route.runtime, task: "decision" },
          {
            supportsRequirements() {
              // oxlint-disable-next-line typescript/only-throw-error -- A route check can throw a plain provider response.
              throw refusal;
            },
          },
        );
      },
    });
    await expect(result).rejects.toSatisfy(isRecordedModelFallbackStop);
    await expect(result).rejects.toMatchObject({ cause: refusal, status: 429 });
    expect(attempted).toEqual(["fixture/shared"]);
  });

  it("maps speech-synthesis to the inherited synthesis block with immutable origins", () => {
    const context = { ...route, task: "speech-synthesis" } as const;
    expectFallbackStop(() => resolve(context, { supportsRequirements: () => false }));
    const speech = resolve(context, {
      supportsRequirements: (requirements) => requirements.route?.protocols?.[0] === "speech",
    });
    expect(speech.task).toBe("speech-synthesis");
    expect(speech.behavior?.voice).toBe("inherited");
    expect(speech.behavior?.speed).toBe(1.2);
    expect(speech.context).toEqual(context);
    const origin = speech.origins["/behavior/synthesis/voice"];
    expect(origin).toEqual({
      kind: "base",
      profileId: baseId,
      packIdentity: "fixture-pack",
      inherited: true,
    });
    expect(Object.isFrozen(origin)).toBe(true);
    expect(Object.isFrozen(speech.origins)).toBe(true);
    expect(Object.isFrozen(speech.behavior)).toBe(true);
    expect(Object.isFrozen(speech)).toBe(true);
  });

  it("keeps recognition and interactive audio distinct without chat requirements or tools", () => {
    const transcription = resolve({ ...route, task: "transcription" });
    expect(transcription.behavior).toEqual({ mode: "streaming", segmentation: { mode: "manual" } });
    expect(transcription).not.toHaveProperty("toolSearch");
    const realtime = resolve({ ...route, runtime: "relay", task: "realtime" });
    expect(realtime.behavior).toEqual({
      mode: "conversation",
      turnDetection: { mode: "server-vad", threshold: 0, createResponse: false },
    });
    expect(realtime).not.toHaveProperty("toolSearch");
  });

  it("leaves missing task behavior absent when a named default only defines siblings", () => {
    const missing = resolve({ ...route, task: "decision" }, { defaults: baseId });
    expect(missing.selection.source).toBe("defaults-explicit");
    expect(missing.behavior).toBeUndefined();
    expect(missing.origins).toEqual({});
    expect(missing).not.toHaveProperty("toolSearch");
  });

  it("refuses an inherited embedded chat owner requirement for an embedded media task", () => {
    const required = prepareTasks([{ namespace: "openclaw.ai", schemaVersion: 1 }]);
    const error = expectFallbackStop(() => required({ ...route, task: "transcription" }));
    expect(error).toMatchObject({
      message:
        "Model profile fixture/tasks requires unsupported owner openclaw.ai schema version 1.",
    });
  });

  it.each([
    { task: "chat", agent: leafId, message: "Explicit profile does not apply" },
    { task: "decision", agent: "fixture/missing", message: "Unknown profile: fixture/missing" },
  ] as const)("stops fallback on a canonical $task selection error", ({ task, agent, message }) => {
    const error = expectFallbackStop(() => resolve({ ...route, task }, { agent }));
    expect(error).toBeInstanceOf(AgentProfilesError);
    expect(error).toMatchObject({ message });
  });
});
