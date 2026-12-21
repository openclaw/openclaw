import { expect, it, vi } from "vitest";
import { attachToolAllowlistIntersection } from "../../agents/tool-policy-shared.js";
import {
  markReplyOperationUserReplyAccepted,
  readReplyOperationAcceptedUserReply,
} from "../../sessions/reply-operation-accepted-reply.js";
import {
  markReplyPayloadForSourceSuppressionDelivery,
  setReplyPayloadMetadata,
} from "../reply-payload.js";
import { completeFollowupRunLifecycle, markFollowupRunEnqueued } from "./queue/lifecycle.js";
import type { ReplyOperationRunState } from "./reply-operation-run-state.js";
import { resolveStrandedReplyRecovery } from "./stranded-reply-recovery.js";
import { createMockFollowupRun, createMockReplyOperation } from "./test-helpers.js";

function recover(overrides: Partial<Parameters<typeof resolveStrandedReplyRecovery>[0]> = {}) {
  return resolveStrandedReplyRecovery({
    replyExpectation: "required",
    base: createMockFollowupRun({ prompt: "question" }),
    payloads: [],
    finalText: "The answer is ready.",
    terminalReply: { disposition: "visible", text: "The answer is ready." },
    sourceReplyDeliveryMode: "message_tool_only",
    sendPolicyDenied: false,
    successfulSourceReplyDelivery: false,
    isRoomEvent: false,
    ...overrides,
  });
}

function retry(base: Parameters<typeof resolveStrandedReplyRecovery>[0]["base"]) {
  const recovery = recover({ base });
  if (recovery.kind !== "retry") {
    throw new Error(`expected retry recovery, received ${recovery.kind}`);
  }
  return recovery.run;
}

it.each([
  {
    name: "text",
    payload: { text: "The earlier answer is complete." },
    expected: "The earlier answer is complete.",
  },
  {
    name: "media",
    payload: { mediaUrl: "https://example.com/report.pdf" },
    expected: "https://example.com/report.pdf",
  },
  {
    name: "location",
    payload: { location: { latitude: 51.5, longitude: -0.1 } },
    expected: "51.5",
  },
])("carries retained $name into the private retry", ({ payload, expected }) => {
  const recovery = recover({
    payloads: [setReplyPayloadMetadata(payload, { precedingInputAnswer: true })],
    intentionalEmptyReply: true,
    finalText: "",
    terminalReply: { disposition: "empty" },
  });
  expect(recovery.kind).toBe("retry");
  if (recovery.kind === "retry") {
    expect(recovery.run.prompt).toContain(expected);
  }
});

it("reports retained speech without an audio artifact instead of exposing it as text", () => {
  const recovery = recover({
    payloads: [
      setReplyPayloadMetadata(
        {},
        { precedingInputAnswer: true, tts: { tagged: true, text: "Spoken earlier answer." } },
      ),
    ],
    intentionalEmptyReply: true,
    finalText: "",
    terminalReply: { disposition: "empty" },
  });
  expect(recovery.kind).toBe("diagnostic");
  if (recovery.kind === "diagnostic") {
    expect(recovery.payload.text).not.toContain("Spoken earlier answer.");
  }
});

it.each([
  {
    name: "referenced",
    media: {
      mediaUrl: "https://example.com/voice.ogg",
      attachments: [{ mediaUrl: "https://example.com/voice.ogg", type: "audio" as const }],
    },
  },
  {
    name: "staged",
    media: {
      mediaUrls: ["https://example.com/voice.ogg"],
      attachments: [{ mimeType: "audio/ogg" }],
    },
  },
])("keeps $name materialized speech as audio", ({ name, media }) => {
  const recovery = recover({
    payloads: [
      setReplyPayloadMetadata(
        {
          ...media,
          audioAsVoice: true,
        },
        { precedingInputAnswer: true, tts: { tagged: true, text: "Spoken earlier answer." } },
      ),
    ],
    intentionalEmptyReply: true,
    finalText: "",
    terminalReply: { disposition: "empty" },
  });
  expect(recovery.kind).toBe("retry");
  if (recovery.kind === "retry") {
    expect(recovery.run.prompt).toContain("https://example.com/voice.ogg");
    expect(recovery.run.prompt).toContain('"asVoice":true');
    if (name === "staged") {
      expect(recovery.run.prompt).toContain('"mimeType":"audio/ogg"');
    }
    expect(recovery.run.prompt).not.toContain("Spoken earlier answer.");
  }
});

it.each([true, false])(
  "does not silently drop speech from a mixed retained answer (separate=%s)",
  (separate) => {
    const text = { text: "The earlier answer is complete." };
    const speech = { tagged: true as const, text: "Spoken earlier answer." };
    const recovery = recover({
      payloads: separate
        ? [
            setReplyPayloadMetadata(text, { precedingInputAnswer: true }),
            setReplyPayloadMetadata({}, { precedingInputAnswer: true, tts: speech }),
          ]
        : [setReplyPayloadMetadata(text, { precedingInputAnswer: true, tts: speech })],
      intentionalEmptyReply: true,
      finalText: "",
      terminalReply: { disposition: "empty" },
    });
    expect(recovery.kind).toBe("diagnostic");
  },
);

it("does not treat an image as already synthesized speech", () => {
  const recovery = recover({
    payloads: [
      setReplyPayloadMetadata(
        {
          mediaUrl: "https://example.com/image.png",
          spokenText: "Spoken earlier answer.",
          audioAsVoice: true,
        },
        { precedingInputAnswer: true, tts: { tagged: true, text: "Spoken earlier answer." } },
      ),
    ],
    intentionalEmptyReply: true,
    finalText: "",
    terminalReply: { disposition: "empty" },
  });
  expect(recovery.kind).toBe("diagnostic");
});

it("keeps a multi-send retry open until all retained answers are sent", () => {
  const recovery = recover({
    payloads: [
      setReplyPayloadMetadata(
        { text: "The earlier answer is complete." },
        { precedingInputAnswer: true },
      ),
      setReplyPayloadMetadata(
        { location: { latitude: 51.5, longitude: -0.1 } },
        { precedingInputAnswer: true },
      ),
    ],
    intentionalEmptyReply: true,
    finalText: "",
    terminalReply: { disposition: "empty" },
  });
  expect(recovery.kind).toBe("retry");
  if (recovery.kind === "retry") {
    expect(recovery.run.prompt).toContain("The earlier answer is complete.");
    expect(recovery.run.prompt).toContain("51.5");
    expect(recovery.run.prompt).toContain("sequentially");
    expect(recovery.run.prompt).toContain("final: false");
    expect(recovery.run.prompt).toContain("final: true");
  }
});

it("reports an undelivered channel-only action without sending its capability to the model", () => {
  const recovery = recover({
    payloads: [
      setReplyPayloadMetadata(
        {
          presentation: {
            blocks: [
              {
                type: "buttons",
                buttons: [
                  {
                    label: "Open app",
                    action: {
                      type: "web-app",
                      url: "https://example.com/app?ticket=synthetic-channel-ticket",
                    },
                  },
                ],
              },
            ],
          },
        },
        { precedingInputAnswer: true },
      ),
    ],
    intentionalEmptyReply: true,
    finalText: "",
    terminalReply: { disposition: "empty" },
  });
  expect(recovery.kind).toBe("diagnostic");
});

it("does not share the client turn's turnAdoptionLifecycle with the system retry", () => {
  const receipts: ReplyOperationRunState[] = [{}];
  const onComplete = vi.fn();
  const onEnqueued = vi.fn(() => true);
  const parent = createMockFollowupRun({
    prompt: "user question",
    turnAdoptionLifecycle: {
      onAdopted: async () => {},
      onSettled: onComplete,
      onDeferred: onEnqueued,
    },
    admissionSessionId: "sess-rotated",
    replyOperationRunStates: receipts,
  });

  const run = retry(parent);

  expect(run).toMatchObject({
    turnAdoptionLifecycle: undefined,
    replyOperationRunStates: undefined,
    admissionSessionId: "sess-rotated",
    run: { sessionKey: parent.run.sessionKey },
  });
  expect(parent.replyOperationRunStates).toBe(receipts);

  expect(markFollowupRunEnqueued(run)).toBe(true);
  expect(onEnqueued).not.toHaveBeenCalled();
  completeFollowupRunLifecycle(run);
  expect(onComplete).not.toHaveBeenCalled();

  expect(markFollowupRunEnqueued(parent)).toBe(true);
  expect(onEnqueued).toHaveBeenCalledTimes(1);
  completeFollowupRunLifecycle(parent);
  expect(onComplete).toHaveBeenCalledTimes(1);
  completeFollowupRunLifecycle(parent);
  expect(onComplete).toHaveBeenCalledTimes(1);
});

it("expires the client turn's skill authoring grant instead of rebinding it", async () => {
  const parent = createMockFollowupRun({ prompt: "user question" });
  parent.run.skillLibraryAuthoring = {
    target: "personal",
    defaultTarget: "workspace",
    multipleProfiles: true,
    bind: () => {
      throw new Error("Personal authoring cannot move to a replacement run.");
    },
    invoke: vi.fn(),
  };

  const authoring = retry(parent).run.skillLibraryAuthoring;
  expect(authoring?.defaultTarget).toBe("personal");
  expect(() => authoring?.bind({} as never)).not.toThrow();
  await expect(authoring?.invoke({ action: "list" })).rejects.toMatchObject({
    code: "AUTHORITY_EXPIRED",
  });
});
it("does not mistake a pending fallback notice for a terminal answer", () => {
  const notice = { text: "The fallback model is active.", isFallbackNotice: true };
  const payloads = [markReplyPayloadForSourceSuppressionDelivery(notice)];
  expect(recover({ payloads }).kind).toBe("retry");
});

it.each([
  [undefined, ["message"]],
  [["*"], ["message"]],
  [["group:messaging", "exec"], ["message"]],
  [[], []],
  [["exec"], []],
  [attachToolAllowlistIntersection(["message"], [["*"], ["exec"]]), []],
])("restricts the priority retry to authorized messaging: %j", (toolsAllow, expected) => {
  const base = createMockFollowupRun({ prompt: "question", toolsAllow });

  expect(retry(base).toolsAllow).toEqual(expected);
});

it.each(["isRoomEvent", "sendPolicyDenied", "successfulSourceReplyDelivery"] as const)(
  "does not recover when %s",
  (key) => {
    expect(recover({ [key]: true })).toEqual({ kind: "none" });
  },
);

it("carries a steered person's reply obligation into the retry's own operation", () => {
  const { replyOperation } = createMockReplyOperation();
  markReplyOperationUserReplyAccepted(replyOperation, "result-required");
  const recovery = recover({ replyOperation });
  if (recovery.kind !== "retry") {
    throw new Error(`expected retry recovery, received ${recovery.kind}`);
  }
  const { replyOperation: retryOperation } = createMockReplyOperation();
  recovery.run.run.onOperationAdmitted?.(retryOperation);
  expect(readReplyOperationAcceptedUserReply(retryOperation)).toBe("result-required");
  expect(recover({ base: recovery.run, replyOperation: retryOperation }).kind).toBe("diagnostic");
});
