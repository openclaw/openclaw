import { expect, it } from "vitest";
import { boundSessionParticipationSchema } from "../../config/sessions/session-participation-source.js";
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
  ).toEqual({
    config: { ...job, ownerProfileId: "gateway-owner", accessSource: { kind: "gateway" } },
  });
});

it("keeps the recorded owner over the person who saved last", () => {
  expect(
    retireSavedCronLogin({
      ...job,
      ownerProfileId: "alice",
      operatorSource: login({ profileId: "bob" }),
    }).config,
  ).toEqual({ ...job, ownerProfileId: "alice", accessSource: { kind: "gateway" } });
});

it.each([
  { kind: "script", signedBy: "bob", waits: false },
  { kind: "script", signedBy: "alice", waits: true },
  { kind: "agentTurn", signedBy: "bob", waits: true },
])("a handed-over $kind signed in by $signedBy waits: $waits", ({ kind, signedBy, waits }) => {
  const { config } = retireSavedCronLogin({
    ...job,
    payload: { kind },
    ownerProfileId: "bob",
    ownerTransferPending: true,
    operatorSource: login({ profileId: signedBy }),
  });
  expect(config.ownerTransferPending ?? false).toBe(waits);
});

it("keeps a script copy and a stream with their person", () => {
  expect(
    retireSavedCronLogin({
      ...job,
      requiresOperatorSource: true,
      streamOperatorSource: { profileId: "alice" },
    }).config,
  ).toEqual({ ...job, ownerProfileId: "alice", accessSource: { kind: "gateway" } });
});

it("keeps a guest's job running within the invitation it was saved under", () => {
  const guestLimit = {
    kind: "send",
    profileId: "guest",
    sessionKey: "agent:main:invited",
    tools: ["read"],
    permission: "read-only",
    source: {
      agentId: "main",
      sessionId: "session",
      lifecycleRevision: null,
      creatorProfileId: "alice",
      root: "/workspace",
    },
  };
  const retired = retireSavedCronLogin({
    ...job,
    payload: { kind: "agentTurn", message: "Review" },
    operatorSource: login({ profileId: "guest", participationCeiling: guestLimit }),
  });
  expect(retired.disabledError).toBeUndefined();
  expect(retired.config).toMatchObject({ guestLimit, ownerProfileId: "guest" });
});

it("switches off a guest's job whose limits cannot be read", () => {
  const retired = retireSavedCronLogin({
    ...job,
    operatorSource: login({ profileId: "guest", participationCeiling: { profileId: "guest" } }),
  });
  expect(retired.config).toEqual({
    ...job,
    ownerProfileId: "guest",
    enabled: false,
    accessSource: { kind: "gateway" },
  });
  expect(retired.disabledError).toContain("guest");
});

it.each([
  { kind: "agentTurn", signed: {} },
  { kind: "accessAgentTurn", signed: {} },
  { kind: "operatorScript", signed: { requiresOperatorSource: true } },
])("stores a limit that admits nobody for a guest's unreadable $kind", ({ kind, signed }) => {
  const { config } = retireSavedCronLogin({
    ...job,
    ...signed,
    payload: { kind },
    operatorSource: login({ profileId: "guest", participationCeiling: { profileId: "guest" } }),
  });
  expect(config).toMatchObject({ enabled: false, guestLimit: { profileId: "unreadable" } });
  expect(boundSessionParticipationSchema.safeParse(config.guestLimit).success).toBe(true);
});

it("switches off a job whose person cannot be read", () => {
  const retired = retireSavedCronLogin({ ...job, operatorSource: { source: "damaged" } });
  expect(retired.config).toEqual({ ...job, enabled: false, accessSource: { kind: "gateway" } });
  expect(retired.disabledError).toContain("This automation has no owner");
});

it("keeps a job that records its chat sender", () => {
  const toolsAllowProvenance = { version: 1, channelRequester: { channel: "telegram" } };
  expect(
    retireSavedCronLogin({ ...job, toolsAllowProvenance, operatorSource: { source: "damaged" } }),
  ).toEqual({ config: { ...job, toolsAllowProvenance, accessSource: { kind: "gateway" } } });
});

it("remembers that a limited sign-in was not an owner", () => {
  expect(
    retireSavedCronLogin({
      ...job,
      operatorSource: login({ profileId: "alice", scopes: ["operator.cron"] }),
    }).config,
  ).toEqual({
    ...job,
    ownerProfileId: "alice",
    scopeLimit: ["operator.cron"],
    accessSource: { kind: "gateway" },
  });
});

it("does not limit an owner's job", () => {
  expect(
    retireSavedCronLogin({
      ...job,
      operatorSource: login({ profileId: "alice", scopes: ["operator.admin"] }),
    }).config,
  ).toEqual({ ...job, ownerProfileId: "alice", accessSource: { kind: "gateway" } });
});

it("keeps a chat owner's stream on, with the sender counting for the watcher only", () => {
  const sender = { channelId: "telegram", accountId: "default", senderId: "42" };
  const retired = retireSavedCronLogin({
    ...job,
    streamOperatorSource: { kind: "channel-owner", sender },
  });
  expect(retired).toEqual({
    config: {
      ...job,
      accessSource: {
        kind: "gateway",
        watcher: { version: 1, channel: "telegram", accountId: "default", senderId: "42" },
      },
    },
  });
});

it("remembers which OpenClaw ID a job was saved through", () => {
  const authority = { v: 2, clawId: "claw", generation: "g1", grantId: "grant" };
  expect(
    retireSavedCronLogin({
      ...job,
      operatorSource: login({
        profileId: "alice",
        openclawIdPrincipal: { kind: "owner", peerKey: "peer", authority },
      }),
    }).config.accessSource,
  ).toEqual({ kind: "openclaw-id", lineage: { v: 2, clawId: "claw", generation: "g1" } });
});

it.each([
  { name: "an owner's", scopes: ["operator.admin"], trusted: true },
  { name: "a limited person's", scopes: ["operator.write"], trusted: false },
])("gives $name copied script the message access it had", ({ scopes, trusted }) => {
  const { config } = retireSavedCronLogin({
    ...job,
    payload: { kind: "operatorScript", script: "return 1" },
    toolsAllowProvenance: { version: 1, callerOrigin: { kind: "unknown" } },
    operatorSource: login({ profileId: "alice", scopes }),
  });
  expect(config.accessSource).toEqual({
    kind: "gateway",
    ...(trusted ? { ownerScript: true } : {}),
  });
  expect(config.scheduledToolPolicy).toEqual(trusted ? { version: 1, mode: "trusted" } : undefined);
  expect(config.payload).toEqual({
    kind: "script",
    script: "return 1",
    ...(trusted ? { toolsAllow: ["*"] } : {}),
  });
});
