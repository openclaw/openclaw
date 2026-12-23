import { expect, it } from "vitest";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { createTestPreparedRunAdmission } from "../admitted-run-context.test-support.js";
import { prepareCandidateModelProfile } from "../model-profile-selection.js";
import { makeRunAgentAttemptParams } from "./attempt-execution.cli.test-support.js";
import type { AgentAttemptParams } from "./attempt-execution.types.js";
import { buildCommonCommandRunParams } from "./attempt-run-params.js";

it("selects the target session profile for identified senders and internal command deliveries only", () => {
  const params: AgentAttemptParams = {
    preparedRunAdmission: createTestPreparedRunAdmission("profile-continuation"),
    providerOverride: "openai",
    originalProvider: "openai",
    modelOverride: "gpt-5.4",
    modelRoutingProvenance: {
      requestedProvider: "openai",
      requestedModel: "gpt-5.4",
      stage: "initial",
    },
    cfg: {},
    sessionEntry: {
      sessionId: "conversation",
      updatedAt: 1,
      owner: { actor: { type: "human", id: "selected-human" } },
    },
    sessionId: "conversation",
    sessionKey: "agent:main:conversation",
    sessionAgentId: "main",
    sessionFile: "/synthetic/session.jsonl",
    workspaceDir: "/synthetic/workspace",
    agentDir: "/synthetic/agent",
    body: "Continue",
    resolvedThinkLevel: "off",
    timeoutMs: 1000,
    runId: "profile-continuation",
    lifecycleGeneration: "fixture",
    opts: { message: "Continue" },
    runContext: {},
    spawnedBy: undefined,
    messageChannel: undefined,
    skillsSnapshot: undefined,
    resolvedVerboseLevel: undefined,
    onAgentEvent: () => {},
    authProfileProvider: "openai",
    pluginGeneration: undefined,
    isFallbackRetry: false,
  };
  const run = () =>
    buildCommonCommandRunParams(params, {
      disableTools: false,
      bootstrapPromptWarningSignaturesSeen: [],
    });
  expect(run()).not.toHaveProperty("preparedModelProfile");
  expect(run()).toMatchObject({
    bootstrapUserProfileId: undefined,
    sessionUserProfileId: undefined,
  });
  params.opts.inputParticipant = { type: "profile", id: "sending-human" };
  expect(run()).toMatchObject({
    bootstrapUserProfileId: "selected-human",
    sessionUserProfileId: "selected-human",
  });
  params.sessionKey = "agent:main:cron:nightly";
  expect(run()).toMatchObject({
    bootstrapUserProfileId: undefined,
    sessionUserProfileId: undefined,
  });
  params.sessionKey = "agent:main:conversation";
  params.opts.inputParticipant = undefined;
  params.sessionEntry = { ...params.sessionEntry!, spawnedBy: "agent:main:parent" };
  expect(run()).toMatchObject({
    bootstrapUserProfileId: undefined,
    sessionUserProfileId: "selected-human",
  });
  params.sessionEntry = { ...params.sessionEntry, spawnedBy: undefined };
  for (const sourceTool of ["subagent_settle", "subagent_announce", "sessions_send"]) {
    params.opts.inputProvenance = { kind: "inter_session", sourceTool };
    expect(run()).toMatchObject({
      bootstrapUserProfileId: "selected-human",
      sessionUserProfileId: "selected-human",
    });
  }
  params.opts.inputProvenance = { kind: "internal_system", sourceTool: "goal_continue" };
  expect(run().bootstrapUserProfileId).toBe("selected-human");
  params.sessionKey = "agent:main:cron:nightly";
  expect(run()).toMatchObject({
    bootstrapUserProfileId: undefined,
    sessionUserProfileId: undefined,
  });
  params.sessionKey = "agent:main:conversation";
  params.sessionEntry = {
    sessionId: "delegated-session",
    updatedAt: 1,
    createdActor: {
      type: "agent",
      id: "main",
      delegatedBy: { type: "human", source: "profile", id: "delegating-human" },
    },
  };
  expect(run().bootstrapUserProfileId).toBe("delegating-human");
  params.sessionEntry = { sessionId: "separate-internal-session", updatedAt: 1 };
  expect(run()).toMatchObject({
    bootstrapUserProfileId: undefined,
    sessionUserProfileId: undefined,
  });
});

it.each([false, true])(
  "carries the selected common prompt into CLI command parameters (main auto=%s)",
  (automatic) => {
    const cfg: OpenClawConfig = {
      agents: {
        defaults: { modelProfile: "openclaw/gpt-5" },
        entries: { main: { modelProfile: automatic ? "auto" : undefined } },
      },
    };
    const params = makeRunAgentAttemptParams({
      cfg,
      providerOverride: "anthropic",
      modelOverride: "claude-sonnet-4-6",
      agentDir: "/synthetic/agent",
      sessionEntry: { sessionId: "profile-command", updatedAt: 1 },
      sessionKey: "agent:main:profile-command",
      workspaceDir: "/synthetic/workspace",
      opts: { message: "Current user turn.", extraSystemPrompt: "Caller instructions stay." },
    });
    const selected = prepareCandidateModelProfile({
      config: cfg,
      agentId: params.sessionAgentId,
      provider: params.providerOverride,
      modelId: params.modelOverride,
      wireModelId: params.modelOverride,
      runtime: "claude-cli",
    });
    params.preparedModelProfile = selected;
    expect(selected.modelProfile.resolved.profileId).toBe(
      automatic ? "openclaw/base" : "openclaw/gpt-5",
    );
    const common = buildCommonCommandRunParams(params, {
      disableTools: false,
      bootstrapPromptWarningSignaturesSeen: [],
    });
    expect(common).toMatchObject({ agentId: "main", model: "claude-sonnet-4-6" });
    expect(common).toHaveProperty("preparedModelProfile", selected);
    expect(common.extraSystemPrompt).toBe("Caller instructions stay.");
    expect(params.opts.extraSystemPrompt).toBe("Caller instructions stay.");
    expect(params.preparedModelProfile).toBe(selected);
    params.preparedModelProfile = undefined;
    expect(
      buildCommonCommandRunParams(params, {
        disableTools: false,
        bootstrapPromptWarningSignaturesSeen: [],
      }),
    ).toHaveProperty("preparedModelProfile", undefined);
  },
);
