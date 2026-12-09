import { describe, expect, it } from "vitest";
import { registerCronRunExecSource } from "../../infra/cron-run-exec-source.js";
import { createUserTurnTranscriptRecorder } from "../../sessions/user-turn-transcript.js";
import { buildHarnessHostRequester, captureHarnessApprovalOrigin } from "./host-requester.js";

describe("buildHarnessHostRequester", () => {
  it("carries the verified requester device beside the sender facts", () => {
    expect(
      buildHarnessHostRequester({
        messageChannel: "webchat",
        senderId: "openclaw-ios",
        senderIsOwner: false,
        approvalReviewerDeviceId: "device-1",
      }),
    ).toEqual({
      channel: "webchat",
      senderId: "openclaw-ios",
      senderIsOwner: false,
      deviceId: "device-1",
    });
    expect(buildHarnessHostRequester({ senderId: "openclaw-ios" })).toEqual({
      senderId: "openclaw-ios",
    });
  });
});

describe("captureHarnessApprovalOrigin", () => {
  it("projects only the category from a captured private channel requester", () => {
    expect(
      captureHarnessApprovalOrigin({
        trigger: "user",
        requesterOrigin: {
          sessionKey: "private-source-session",
          messageProvider: "discord",
          conversationId: "private-conversation",
          senderId: "private-sender",
          senderName: "Private Person",
        },
      }),
    ).toEqual({ kind: "channel" });
    expect(
      captureHarnessApprovalOrigin({
        trigger: "user",
        messageChannel: "discord",
        requesterOrigin: { sessionKey: "unattributed-source" },
      }),
    ).toEqual({ kind: "unknown" });
  });

  it("uses the active cron owner, never a cron-shaped run id or provenance claim", () => {
    const turn = { runId: "cron:job:run", trigger: "user" as const, messageChannel: "webchat" };
    expect(captureHarnessApprovalOrigin(turn)).toEqual({ kind: "channel" });
    const unregister = registerCronRunExecSource(turn.runId, {
      agentId: "main",
      jobId: "private-job",
      jobName: "Private task",
      jobConfigRevision: "1",
    });
    try {
      expect(captureHarnessApprovalOrigin(turn)).toEqual({ kind: "cron" });
    } finally {
      unregister();
    }
    expect(
      captureHarnessApprovalOrigin({
        ...turn,
        inputProvenance: {
          kind: "internal_system",
          sourceTool: "cron_execution",
          jobId: "private-job",
        },
      }),
    ).toEqual({ kind: "unknown" });
  });

  it("uses the current producer's recorded parent relation without disclosing its session", () => {
    const recorder = createUserTurnTranscriptRecorder({
      target: () => undefined,
      input: {
        text: "task",
        provenance: {
          kind: "inter_session",
          sourceRelation: "parent",
          sourceTool: "sessions_spawn",
          sourceSessionKey: "private-parent",
          sourceSummary: "private task details",
        },
      },
    });
    const turn = {
      trigger: "user" as const,
      messageChannel: "webchat",
      userTurnTranscriptRecorder: recorder,
    };
    if (recorder.message) {
      recorder.message.provenance = { kind: "external_user" };
    }
    expect(captureHarnessApprovalOrigin(turn)).toEqual({ kind: "parent" });
    expect(captureHarnessApprovalOrigin({ ...turn, skipPreparedUserTurnMessage: true })).toEqual({
      kind: "unknown",
    });
    expect(captureHarnessApprovalOrigin({ ...turn, trigger: "event" })).toEqual({
      kind: "unknown",
    });
  });

  it("does not infer a parent from a tool name or source session key", () => {
    expect(
      captureHarnessApprovalOrigin({
        trigger: "user",
        messageChannel: "webchat",
        inputProvenance: {
          kind: "inter_session",
          sourceTool: "sessions_spawn",
          sourceSessionKey: "agent:main:parent",
        },
      }),
    ).toEqual({ kind: "unknown" });
  });
});
