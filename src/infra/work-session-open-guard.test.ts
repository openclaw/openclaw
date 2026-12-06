import { beforeEach, describe, expect, test } from "vitest";
import { resetAgentEventsForTest } from "./agent-events.js";
import { claimAgentRunDelegatedAuthority, registerAgentRunContext } from "./agent-run-registry.js";
import {
  beginWorkSessionCreate,
  recordWorkSessionMessageReceipt,
  resolveWorkSessionOpeningState,
} from "./work-session-open-guard.js";

beforeEach(() => resetAgentEventsForTest());

function prepareRun(instanceId = "instance-1") {
  const operationalRunInstance = { instanceId, runId: "run-1" } as const;
  claimAgentRunDelegatedAuthority(operationalRunInstance);
  registerAgentRunContext("run-1", {
    workSessionOpening: resolveWorkSessionOpeningState({
      provider: "slack",
      inputProvenanceKind: "external_user",
      body: "업무 세션 새로 열어줘",
      sourceTarget: "channel:C123",
      sourceThreadId: "111.222",
    }),
  });
  return operationalRunInstance;
}

function recordRoot(operationalRunInstance = prepareRun()) {
  recordWorkSessionMessageReceipt({
    operationalRunInstance,
    receipt: {
      channel: "slack",
      target: "C123",
      text: "간결한 제목",
      messageId: "200.001",
      threadIds: [],
      topLevel: true,
    },
  });
  return operationalRunInstance;
}

function recordReply(operationalRunInstance = recordRoot()) {
  recordWorkSessionMessageReceipt({
    operationalRunInstance,
    receipt: {
      channel: "slack",
      target: "C123",
      text: "맥락과 다음 행동",
      messageId: "200.002",
      threadIds: ["200.001"],
      threadId: "200.001",
    },
  });
  return operationalRunInstance;
}

describe("resolveWorkSessionOpeningState", () => {
  test("arms only the exact trusted Slack work-session intent", () => {
    expect(
      resolveWorkSessionOpeningState({
        provider: "slack",
        inputProvenanceKind: "external_user",
        body: "업무 세션 새로 열어줘",
      }),
    ).toMatchObject({ intent: "slack-work-session" });
    for (const body of [
      "세션만 새로 열어줘",
      "새 Slack 스레드로 열어줘",
      "업무 세션 새로 열어줘 라는 문구",
    ]) {
      expect(
        resolveWorkSessionOpeningState({
          provider: "slack",
          inputProvenanceKind: "external_user",
          body,
        }),
      ).toBeUndefined();
    }
    expect(
      resolveWorkSessionOpeningState({
        provider: "discord",
        inputProvenanceKind: "external_user",
        body: "업무 세션 새로 열어줘",
      }),
    ).toBeUndefined();
    expect(
      resolveWorkSessionOpeningState({
        provider: "slack",
        inputProvenanceKind: "inter_session",
        body: "업무 세션 새로 열어줘",
      }),
    ).toBeUndefined();
  });
});

describe("work-session receipt guard", () => {
  test("accepts root, first reply, and exact session label once", () => {
    const operationalRunInstance = recordReply();
    const settle = beginWorkSessionCreate({
      operationalRunInstance,
      label: "간결한 제목",
      hasMessage: true,
    });
    expect(settle).toBeTypeOf("function");
    settle?.();
    expect(() =>
      beginWorkSessionCreate({
        operationalRunInstance,
        label: "간결한 제목",
        hasMessage: true,
      }),
    ).toThrow("이미 시작되었거나 완료");
  });

  test("fails closed when root or first reply receipt is missing", () => {
    const missingRoot = prepareRun();
    expect(() =>
      beginWorkSessionCreate({
        operationalRunInstance: missingRoot,
        label: "간결한 제목",
        hasMessage: true,
      }),
    ).toThrow("top-level root receipt");

    resetAgentEventsForTest();
    const missingReply = recordRoot();
    expect(() =>
      beginWorkSessionCreate({
        operationalRunInstance: missingReply,
        label: "간결한 제목",
        hasMessage: true,
      }),
    ).toThrow("first reply receipt");
  });

  test("rejects inherited roots and reversed ordering", () => {
    const inherited = prepareRun();
    recordWorkSessionMessageReceipt({
      operationalRunInstance: inherited,
      receipt: {
        channel: "slack",
        target: "C123",
        text: "간결한 제목",
        messageId: "200.001",
        threadIds: ["111.222"],
        topLevel: true,
      },
    });
    expect(() =>
      beginWorkSessionCreate({
        operationalRunInstance: inherited,
        label: "간결한 제목",
        hasMessage: true,
      }),
    ).toThrow("기존 thread 상속");

    resetAgentEventsForTest();
    const reversed = prepareRun();
    recordWorkSessionMessageReceipt({
      operationalRunInstance: reversed,
      receipt: {
        channel: "slack",
        target: "C123",
        text: "reply",
        messageId: "200.002",
        threadIds: ["200.001"],
        threadId: "200.001",
      },
    });
    expect(() =>
      beginWorkSessionCreate({
        operationalRunInstance: reversed,
        label: "간결한 제목",
        hasMessage: true,
      }),
    ).toThrow("root보다 먼저");
  });

  test("requires exact title and a started session message", () => {
    const operationalRunInstance = recordReply();
    expect(() =>
      beginWorkSessionCreate({
        operationalRunInstance,
        label: "다른 제목",
        hasMessage: true,
      }),
    ).toThrow("exact 제목");
    expect(() =>
      beginWorkSessionCreate({
        operationalRunInstance,
        label: "간결한 제목",
        hasMessage: false,
      }),
    ).toThrow("sessions_create.message");
  });
});
