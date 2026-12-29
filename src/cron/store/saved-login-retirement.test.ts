import { expect, it } from "vitest";
import { retireSavedCronLogin } from "./saved-login-retirement.js";

const login = (snapshot: Record<string, unknown>) => ({
  source: { version: 1, kind: "gateway", agentId: "main", sourceRunId: "run", snapshot },
  executionRevision: "revision",
});
const job = { id: "job", name: "Daily report", enabled: true };

it("leaves a job without a saved login untouched", () => {
  expect(retireSavedCronLogin(job)).toEqual({ config: job });
});

it("keeps a job saved with the Gateway token running for its person", () => {
  expect(
    retireSavedCronLogin({
      ...job,
      operatorSource: login({ profileId: "gateway-owner", localOperator: true }),
    }),
  ).toEqual({ config: { ...job, ownerProfileId: "gateway-owner" } });
});

it("keeps the recorded owner over the person who saved last", () => {
  expect(
    retireSavedCronLogin({
      ...job,
      ownerProfileId: "alice",
      operatorSource: login({ profileId: "bob" }),
    }).config,
  ).toEqual({ ...job, ownerProfileId: "alice" });
});

it("keeps a script copy and a stream with their person", () => {
  expect(
    retireSavedCronLogin({
      ...job,
      requiresOperatorSource: true,
      streamOperatorSource: { profileId: "alice" },
    }).config,
  ).toEqual({ ...job, ownerProfileId: "alice" });
});

it("switches off a guest's job instead of running it with owner rights", () => {
  const retired = retireSavedCronLogin({
    ...job,
    operatorSource: login({ profileId: "guest", participationCeiling: { profileId: "guest" } }),
  });
  expect(retired.config).toEqual({ ...job, ownerProfileId: "guest", enabled: false });
  expect(retired.disabledError).toContain("guest");
});

it("switches off a job whose person cannot be read", () => {
  const retired = retireSavedCronLogin({ ...job, operatorSource: { source: "damaged" } });
  expect(retired.config).toEqual({ ...job, enabled: false });
  expect(retired.disabledError).toContain("who it belongs to");
});

it("keeps a job that records its chat sender", () => {
  const toolsAllowProvenance = { version: 1, channelRequester: { channel: "telegram" } };
  expect(
    retireSavedCronLogin({ ...job, toolsAllowProvenance, operatorSource: { source: "damaged" } }),
  ).toEqual({ config: { ...job, toolsAllowProvenance } });
});

it("keeps a chat owner's command stream with its sender", () => {
  const stream = {
    ...job,
    schedule: { kind: "stream", command: ["watch"] },
    payload: { kind: "command", argv: ["report"] },
    streamOperatorSource: {
      kind: "channel-owner",
      sender: { channelId: "telegram", accountId: "default", senderId: "42" },
    },
  };
  const { streamOperatorSource: _source, ...rest } = stream;
  const channelRequester = {
    version: 1,
    channel: "telegram",
    accountId: "default",
    senderId: "42",
  };
  expect(retireSavedCronLogin(stream)).toEqual({
    config: {
      ...rest,
      toolsAllowProvenance: { version: 1, source: "authenticated-requester", channelRequester },
    },
  });
  expect(
    retireSavedCronLogin({ ...stream, ownerProfileId: "alice" }).config.toolsAllowProvenance,
  ).toBeUndefined();
});

it("remembers that a limited sign-in was not an owner", () => {
  expect(
    retireSavedCronLogin({
      ...job,
      operatorSource: login({ profileId: "alice", scopes: ["operator.cron"] }),
    }).config,
  ).toEqual({ ...job, ownerProfileId: "alice", scopeLimit: ["operator.cron"] });
});

it("does not limit an owner's job", () => {
  expect(
    retireSavedCronLogin({
      ...job,
      operatorSource: login({ profileId: "alice", scopes: ["operator.admin"] }),
    }).config,
  ).toEqual({ ...job, ownerProfileId: "alice" });
});
