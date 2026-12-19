import { beforeEach, expect, it, vi } from "vitest";
import {
  resolveQuestionOverGateway,
  resolveSecretQuestionOverGateway,
} from "./question-gateway-resolver.js";

const gateway = vi.hoisted(() => vi.fn());
// mock-isolation: Exercise resolver authorization and outcomes without real Gateway connections.
vi.mock("../gateway/call.js", () => ({ callGateway: gateway }));
const id = "ask_0123456789abcdef0123456789abcdef";
const request = { cfg: {}, questionId: id, optionValue: "Production", senderId: "telegram:42" };
const question = { questionId: "target", options: [{ label: "Production" }] };
const pending = { status: "pending", questions: [question] };
const reply = (record: object = pending) => gateway.mockResolvedValueOnce({ question: record });
const methods = () => gateway.mock.calls.map(([call]) => call.method);
beforeEach(() => gateway.mockReset());

it("does not fall back to a remote Gateway for native channel input", async () => {
  await expect(
    resolveQuestionOverGateway({
      cfg: {},
      version: 2,
      questionId: id,
      optionIndex: 0,
      caller: { channelId: "slack", accountId: "default", senderId: "owner" },
    }),
  ).rejects.toThrow("requires the hosted Gateway");
  expect(gateway).not.toHaveBeenCalled();
});

it("does not resolve when access is lost between the read and the write", async () => {
  reply();
  const authorize = vi.fn(() => {
    expect(methods()).toEqual(["question.get"]);
    return false;
  });
  await expect(resolveQuestionOverGateway({ ...request, authorize })).resolves.toEqual({
    status: "denied",
  });
  expect(authorize).toHaveBeenCalledOnce();
  expect(methods()).toEqual(["question.get"]);
});

it("resolves the rendered option with current authorization and sender attribution", async () => {
  reply().mockResolvedValueOnce({ status: "answered" });
  await expect(resolveQuestionOverGateway({ ...request, authorize: () => true })).resolves.toEqual({
    status: "answered",
    questionId: "target",
    optionValue: "Production",
  });
  expect(gateway.mock.calls.map(([call]) => call)).toMatchObject([
    { method: "question.get", params: { id }, scopes: ["operator.questions"] },
    {
      method: "question.resolve",
      params: { id, answers: { answers: { target: ["Production"] } }, resolvedBy: "telegram:42" },
    },
  ]);
});

it.each([
  ["question.get", "QUESTION_NOT_FOUND", "not-found"],
  ["question.resolve", "QUESTION_ALREADY_TERMINAL", "already-terminal"],
] as const)("returns a terminal outcome when %s races", async (method, reason, expectedReason) => {
  if (method === "question.resolve") {
    reply();
  }
  gateway.mockRejectedValueOnce(
    Object.assign(new Error(reason), {
      name: "GatewayClientRequestError",
      details: { reason },
    }),
  );
  await expect(resolveQuestionOverGateway(request)).resolves.toEqual({
    status: "already-terminal",
    reason: expectedReason,
  });
});

it.each([
  [
    "expired",
    { ...pending, status: "expired" },
    { status: "already-terminal", reason: "already-terminal" },
  ],
  [
    "custom",
    { ...pending, questions: [{ ...question, isOther: true }] },
    { status: "custom-input", questionId: "target" },
  ],
] as const)("reads %s input without resolving", async (kind, record, expected) => {
  reply(record);
  await expect(
    resolveQuestionOverGateway(
      kind === "custom" ? { cfg: {}, questionId: id, customInput: true } : request,
    ),
  ).resolves.toEqual(expected);
  expect(methods()).toEqual(["question.get"]);
});

it("leaves option membership validation to question.resolve", async () => {
  reply().mockRejectedValueOnce(new Error("invalid answer"));
  await expect(resolveQuestionOverGateway({ ...request, optionValue: "Other" })).rejects.toThrow(
    "invalid answer",
  );
  expect(methods()).toEqual(["question.get", "question.resolve"]);
});

it("never partially resolves a multi-question record", async () => {
  reply({ ...pending, questions: [question, { ...question, questionId: "region" }] });
  await expect(resolveQuestionOverGateway(request)).rejects.toThrow("one tappable question");
  expect(methods()).toEqual(["question.get"]);
});

const caller = { channelId: "discord", accountId: "default", senderId: "discord:42" };
const hosted = vi.hoisted(() => vi.fn());
const allowed = vi.hoisted(() => vi.fn(() => true));
// mock-isolation: Simulate native Gateway authority without opening a connection.
vi.mock("../agents/tools/in-process-gateway.js", () => ({
  getInProcessGatewayToolContext: hosted,
  bindAgentToolGatewayRequest: () => gateway,
}));
vi.mock("../agents/harness/gateway-question.js", () => ({
  authorizePendingAgentQuestionChannelAnswer: allowed,
}));
beforeEach(() => hosted.mockReturnValue(undefined));
it("stores a credential answer without returning its value", async () => {
  hosted.mockReturnValue({});
  reply({
    status: "pending",
    questions: [
      {
        questionId: "secret_value",
        isSecret: true,
        secretStore: { name: "SERVICE_API_KEY", kind: "secret" },
      },
    ],
  });
  gateway.mockResolvedValueOnce({ status: "answered" });
  const result = await resolveSecretQuestionOverGateway({
    cfg: {},
    caller,
    questionId: id,
    value: "public-synthetic-test-value",
  });
  expect(result).toEqual({ status: "stored", questionId: id });
  expect(gateway.mock.calls[1][0].params).toEqual({
    id,
    answers: { answers: { secret_value: ["public-synthetic-test-value"] } },
    resolvedBy: "discord:42",
  });
});

it.each(["answered", "expired", "cancelled"])(
  "does not rewrite a %s credential request",
  async (status) => {
    hosted.mockReturnValue({});
    reply({ status, questions: [] });
    await expect(
      resolveSecretQuestionOverGateway({
        cfg: {},
        caller,
        questionId: id,
        value: "public-synthetic-test-value",
      }),
    ).resolves.toMatchObject({ status: "already-terminal" });
    expect(methods()).toEqual(["question.get"]);
  },
);

it("does not send a credential to a non-secret question", async () => {
  hosted.mockReturnValue({});
  reply();
  await expect(
    resolveSecretQuestionOverGateway({
      cfg: {},
      caller,
      questionId: id,
      value: "public-synthetic-test-value",
    }),
  ).rejects.toThrow("not a store-bound secret");
  expect(methods()).toEqual(["question.get"]);
});

it("does not forward a secret from a different requester", async () => {
  hosted.mockReturnValue({});
  allowed.mockReturnValueOnce(false);
  reply({
    status: "pending",
    questions: [
      {
        questionId: "secret_value",
        isSecret: true,
        secretStore: { name: "SERVICE_API_KEY", kind: "secret" },
      },
    ],
  });
  await expect(
    resolveSecretQuestionOverGateway({ cfg: {}, caller, questionId: id, value: "synthetic" }),
  ).resolves.toEqual({ status: "denied" });
  expect(methods()).toEqual(["question.get"]);
});
