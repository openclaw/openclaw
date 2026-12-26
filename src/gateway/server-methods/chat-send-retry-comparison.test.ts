import { expect, it } from "vitest";
import type { NormalizedChatSendRequest } from "./chat-send-request.js";
import {
  compareChatSendSubmittedInput,
  type ChatSendRetryComparison,
} from "./chat-send-retry-comparison.js";

type Request = Pick<
  NormalizedChatSendRequest,
  "activeSteer" | "p" | "rawMessage" | "requestIdentity"
>;
const session = {
  agentId: "main",
  storePath: "/fixture/agent.sqlite",
  sessionKey: "agent:main:fixture",
  clientRunId: "input",
  entry: { sessionId: "physical-session", updatedAt: 1 },
};
const request: Request = {
  activeSteer: { profileId: "person", runId: "native-run" },
  p: {
    sessionKey: session.sessionKey,
    sessionId: "physical-session",
    idempotencyKey: "input",
    message: " original text ",
  },
  rawMessage: "original text",
  requestIdentity: "same-hmac",
};
const marker = {
  ...request.activeSteer,
  sessionId: "physical-session",
  textUnchanged: true,
};
function comparison(activeSteer: unknown, withIdentity = true): ChatSendRetryComparison {
  return {
    ...session,
    sessionId: "physical-session",
    lifecycleRevision: undefined,
    submitted: {
      role: "user",
      timestamp: 1,
      content: "hook-transformed text",
      __openclaw: {
        ...(withIdentity ? { chatRequestIdentity: "same-hmac" } : {}),
        ...(activeSteer === undefined ? {} : { activeSteer }),
      },
    },
    source: "pending",
  };
}
it("fails closed on keyless transformed text but accepts unchanged retained text", () => {
  const keyless = { ...request, requestIdentity: undefined };
  const retained = comparison(marker, false);
  expect(compareChatSendSubmittedInput(keyless, session, retained)).toBe("unverifiable");
  expect(
    compareChatSendSubmittedInput(keyless, session, {
      ...retained,
      submitted: { ...retained.submitted!, content: request.p.message },
    }),
  ).toBe(false);
});
it("requires proof that keyless retained text was not transformed", () => {
  const retained = comparison({ ...marker, textUnchanged: false }, false);
  retained.submitted = { ...retained.submitted!, content: request.p.message };
  expect(
    compareChatSendSubmittedInput({ ...request, requestIdentity: undefined }, session, retained),
  ).toBe("unverifiable");
});
it.each(["profileId", "runId", "sessionId"])(
  "rejects mismatched or missing retained %s even with a matching HMAC",
  (field) => {
    expect(
      compareChatSendSubmittedInput(
        request,
        session,
        comparison({ ...marker, [field]: "different" }),
      ),
    ).toBe(true);
    const incomplete: Record<string, unknown> = { ...marker };
    delete incomplete[field];
    expect(compareChatSendSubmittedInput(request, session, comparison(incomplete))).toBe(
      "unverifiable",
    );
  },
);
it.each([undefined, null, {}, "invalid"])(
  "rejects unverifiable active operation metadata: %s",
  (metadata) => {
    expect(compareChatSendSubmittedInput(request, session, comparison(metadata))).toBe(
      "unverifiable",
    );
  },
);
it("rejects a known retry without a retained source", () => {
  expect(
    compareChatSendSubmittedInput(request, session, {
      ...comparison(marker),
      submitted: undefined,
    }),
  ).toBe("unverifiable");
});
it("does not acknowledge an active operation as ordinary chat", () => {
  expect(
    compareChatSendSubmittedInput(
      { ...request, activeSteer: undefined },
      session,
      comparison(marker),
    ),
  ).toBe(true);
});
it("preserves the ordinary chat text-only legacy comparison", () => {
  expect(
    compareChatSendSubmittedInput(
      { ...request, activeSteer: undefined, requestIdentity: undefined },
      session,
      {
        ...comparison(undefined, false),
        submitted: { role: "user", timestamp: 1, content: "original text" },
      },
    ),
  ).toBe(false);
});

it("treats different agent selections over the same legacy text as a conflict", () => {
  const legacy = { ...request, activeSteer: undefined, requestIdentity: undefined };
  const stored = (
    agentMentions?: NormalizedChatSendRequest["agentMentions"],
  ): ChatSendRetryComparison => ({
    ...comparison(undefined, false),
    source: "transcript",
    submitted: {
      role: "user",
      timestamp: 1,
      content: request.rawMessage,
      ...(agentMentions ? { __openclaw: { agentMentions } } : {}),
    },
  });
  const designer = [{ agentId: "designer", start: 0, end: 9 }];
  const withAgents = { ...legacy, agentMentions: designer };
  expect(compareChatSendSubmittedInput(withAgents, session, stored(designer))).toBe(false);
  expect(compareChatSendSubmittedInput(withAgents, session, stored())).toBe(true);
  expect(compareChatSendSubmittedInput(legacy, session, stored(designer))).toBe(true);
  expect(compareChatSendSubmittedInput(withAgents, { ...session, entry: undefined })).toBe(
    "unverifiable",
  );
});
