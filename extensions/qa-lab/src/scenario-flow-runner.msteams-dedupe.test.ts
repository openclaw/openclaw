import { describe, expect, it } from "vitest";
import { createQaBusState } from "./bus-state.js";
import { createQaTransportStateMethods } from "./qa-transport.js";
import { runLoadedScenarioFlow } from "./scenario-flow-runner.test-support.js";
import { runQaSuiteScenarioSteps } from "./suite-runtime-flow.js";
import { projectQaToolActivity } from "./tool-activity.js";

const markers = {
  same: "QA-MSTEAMS-SAME-OK",
  otherThread: "QA-MSTEAMS-OTHER-THREAD-OK",
  otherConversation: "QA-MSTEAMS-OTHER-CONVERSATION-OK",
  dm: "QA-MSTEAMS-DM-OK",
  group: "QA-MSTEAMS-GROUP-OK",
} as const;
type Route = keyof typeof markers;
type Fault =
  | "missing"
  | "partial"
  | "failed"
  | "unlinked"
  | "wrong-id"
  | "wrong-channel"
  | "wrong-route";
type Bus = ReturnType<typeof createQaBusState>;
type Inbound = Parameters<Bus["addInboundMessage"]>[0];
type Message = ReturnType<Bus["addInboundMessage"]>;

async function runTeamsFlow(
  options: {
    fault?: { route: Route; kind: Fault };
    duplicateSame?: boolean;
    delayFirstReceipt?: boolean;
  } = {},
) {
  const state = createQaBusState();
  const nativeIds = new Map<string, string>();
  const roots = new Map<string, Message>();
  const transcript: unknown[] = [];
  const completedTurns: Route[] = [];
  let serial = 0;
  let threadTarget: string | undefined;
  let delayedResult: unknown;
  let activityReads = 0;
  let delayedReceiptPublished = false;
  const nativeMessageId = (id: string) => {
    const nativeId = nativeIds.get(id);
    if (!nativeId) {
      throw new Error(`fixture has no native message ID for ${id}`);
    }
    return nativeId;
  };
  const root = (marker: string) => {
    const message = roots.get(marker);
    if (!message) {
      throw new Error(`fixture root missing: ${marker}`);
    }
    return message;
  };
  const publish = (conversation: Inbound["conversation"], text: string, threadId?: string) => {
    const message = state.addOutboundMessage({
      accountId: "default",
      to: `${conversation.kind === "direct" ? "dm" : conversation.kind}:${conversation.id}`,
      text,
      ...(threadId ? { threadId } : {}),
    });
    nativeIds.set(message.id, `native-outbound-${++serial}`);
    return message;
  };
  const sendInbound = async (input: Inbound) => {
    const inbound = state.addInboundMessage({ ...input, accountId: "default" });
    nativeIds.set(inbound.id, `native-inbound-${++serial}`);
    const marker = input.text.match(/QA-MSTEAMS-[A-Z-]+/u)?.[0];
    if (!marker) {
      throw new Error("fixture received no Teams marker");
    }
    if (marker.endsWith("-ROOT")) {
      roots.set(marker, inbound);
      publish(input.conversation, marker, inbound.id);
      return inbound;
    }
    const route = (Object.keys(markers) as Route[]).find((key) => markers[key] === marker);
    if (!route) {
      throw new Error(`unexpected fixture marker: ${marker}`);
    }
    const fault = options.fault?.route === route ? options.fault.kind : undefined;
    let conversation = input.conversation;
    let threadId = input.threadId;
    if (route === "otherThread") {
      threadId = root("QA-MSTEAMS-THREAD-B-ROOT").id;
      threadTarget = /messageid=([^`\\\s]+)/u.exec(input.text)?.[1];
    } else if (route === "otherConversation") {
      const target = root("QA-MSTEAMS-TARGET-CONVERSATION-ROOT");
      conversation = target.conversation;
      threadId = target.id;
    }
    const visibleMarker = publish(
      fault === "wrong-route" ? { id: "unrelated-room", kind: "channel" } : conversation,
      marker,
      threadId,
    );
    if (route === "otherThread" || route === "otherConversation" || fault === "wrong-route") {
      publish(input.conversation, marker, input.threadId);
    }
    if (options.duplicateSame && route === "same") {
      publish(input.conversation, marker, input.threadId);
    }
    if (fault === "partial" || fault === "failed") {
      publish(input.conversation, "BUG-SEND-NOT-SETTLED", input.threadId);
    }
    if (fault !== "missing") {
      const callId = `message-send-${serial}`;
      transcript.push({
        role: "assistant",
        content: [
          {
            type: "toolCall",
            id: callId,
            name: "message",
            arguments: { action: "send", message: marker },
          },
        ],
      });
      // These are persisted protocol fixtures, not receipts from a running Gateway.
      const result = {
        role: "toolResult",
        toolName: "message",
        toolCallId: fault === "unlinked" ? `unrelated-${callId}` : callId,
        isError: fault === "failed",
        content: [],
        details: {
          channel: fault === "wrong-channel" ? "discord" : "msteams",
          messageDelivery: {
            status: fault === "failed" ? "failed" : "settled",
            partialDelivery: fault === "partial",
            ...(fault === "failed"
              ? {}
              : {
                  primaryPlatformMessageId:
                    fault === "wrong-id"
                      ? "unrelated-native-id"
                      : nativeMessageId(visibleMarker.id),
                }),
            createdThreadIds: [],
          },
        },
      };
      if (options.delayFirstReceipt && route === "same") {
        delayedResult = result;
      } else {
        transcript.push(result);
      }
    }
    completedTurns.push(route);
    return inbound;
  };
  const transport = {
    accountId: "default",
    ...createQaTransportStateMethods({ state, accountId: "default" }),
    sendInbound,
  };
  const result = await runLoadedScenarioFlow("msteams-thread-message-tool-final-dedupe", {
    state,
    api: {
      transport,
      reset: () => transport.reset(),
      waitForCondition: transport.waitForCondition,
      runScenario: runQaSuiteScenarioSteps,
      liveTurnTimeoutMs: () => (options.delayFirstReceipt ? 800 : 60),
      msteamsNativeMessageId: nativeMessageId,
      readRawQaSessionStore: async () => ({
        "opaque-session-key": { sessionId: "opaque-session-id" },
      }),
      readSessionToolActivity: async () => {
        activityReads += 1;
        if (delayedResult && activityReads > 1) {
          transcript.push(delayedResult);
          delayedResult = undefined;
          delayedReceiptPublished = true;
        }
        return projectQaToolActivity(transcript);
      },
      fetchJson: async (url: string) =>
        url.includes("request-cursor")
          ? { cursor: 0 }
          : options.fault?.route === "same" && options.fault.kind === "missing"
            ? []
            : [{ plannedToolName: "message", plannedToolArgs: { message: markers.same } }],
      env: { providerMode: "mock-openai", mock: { baseUrl: "http://fixture.invalid" } },
    },
  });
  if (options.fault) {
    expect(completedTurns).toContain(options.fault.route);
  }
  return { result, completedTurns, threadTarget, roots, nativeMessageId, delayedReceiptPublished };
}

describe("Teams dedupe flow with scripted delivery and persisted tool records", () => {
  it("accepts successful tool deliveries through all five route assertions", async () => {
    const { result, completedTurns } = await runTeamsFlow();
    expect(result.status).toBe("pass");
    expect(completedTurns).toEqual(Object.keys(markers));
  });

  it.each(["same", "dm", "group"] as const)(
    "rejects an automatic-only %s marker",
    async (route) => {
      const { result } = await runTeamsFlow({ fault: { route, kind: "missing" } });
      expect(result).toMatchObject({
        status: "fail",
        steps: [{ details: expect.stringContaining("timed out after 60ms") }],
      });
    },
  );

  it.each(Object.keys(markers) as Route[])(
    "rejects a partial %s tool send even when route counts match",
    async (route) => {
      const { result } = await runTeamsFlow({ fault: { route, kind: "partial" } });
      expect(result).toMatchObject({
        status: "fail",
        steps: [{ details: expect.stringContaining("timed out after 60ms") }],
      });
    },
  );

  it.each(["failed", "unlinked", "wrong-id", "wrong-channel", "wrong-route"] as const)(
    "rejects %s delivery evidence",
    async (kind) => {
      const { result } = await runTeamsFlow({ fault: { route: "same", kind } });
      expect(result).toMatchObject({
        status: "fail",
        steps: [{ details: expect.stringContaining("timed out after 60ms") }],
      });
    },
  );

  it("still rejects duplicate same-thread markers", async () => {
    const { result } = await runTeamsFlow({ duplicateSame: true });
    expect(result).toMatchObject({
      status: "fail",
      steps: [{ details: expect.stringContaining("expected one same-thread marker") }],
    });
  });

  it("waits for a delayed persisted result", async () => {
    const { result, delayedReceiptPublished } = await runTeamsFlow({ delayFirstReceipt: true });
    expect(result.status).toBe("pass");
    expect(delayedReceiptPublished).toBe(true);
  });

  it("targets the native thread ID instead of the distinct QA bus ID", async () => {
    const { result, roots, nativeMessageId, threadTarget } = await runTeamsFlow();
    expect(result.status).toBe("pass");
    const busId = roots.get("QA-MSTEAMS-THREAD-B-ROOT")!.id;
    expect(nativeMessageId(busId)).not.toBe(busId);
    expect(threadTarget).toBe(nativeMessageId(busId));
  });
});
