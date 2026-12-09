import { describe, expect, it } from "vitest";
import * as p from "./index.js";
import { check, validation } from "./schema/protocol-validation.test-support.js";

const formatErrors = p.formatValidationErrors;

function makeError(overrides: Partial<p.ValidationError>): p.ValidationError {
  return {
    keyword: "required",
    instancePath: "",
    params: {},
    schemaPath: "#/",
    message: "validation error",
    ...overrides,
  };
}

describe("precompiled protocol validators", () => {
  it("keeps bounded application context through the public chat-send validator", () => {
    const request = { sessionKey: "agent:main:main", message: "hello", idempotencyKey: "send" };
    const entry = {
      title: "t".repeat(200),
      uri: "u".repeat(2048),
      icon: "i".repeat(8192),
      description: "d".repeat(4096),
    };
    expect(
      p.validateChatSendParams({
        ...request,
        appContext: Array.from({ length: 16 }, () => ({ ...entry })),
      }),
    ).toBe(true);
    for (const appContext of [
      [],
      Array.from({ length: 17 }, () => ({ ...entry })),
      [{}],
      [{ ...entry, title: "" }],
      [{ ...entry, title: "t".repeat(201) }],
      [{ ...entry, uri: "u".repeat(2049) }],
      [{ ...entry, icon: "i".repeat(8193) }],
      [{ ...entry, description: "d".repeat(4097) }],
      [{ ...entry, extra: true }],
    ]) {
      expect(p.validateChatSendParams({ ...request, appContext })).toBe(false);
    }
  });

  it("keeps bounded history continuity in the session-key startup branch", () => {
    const request = {
      sessionKey: "agent:main:main",
      continuity: { cursor: "c".repeat(4096), activeLeafEntryId: "l".repeat(1024) },
    };
    for (const validate of [p.validateChatHistoryParams, p.validateChatStartupParams]) {
      expect(validate(request)).toBe(true);
      for (const continuity of [
        { ...request.continuity, cursor: "" },
        { ...request.continuity, cursor: "c".repeat(4097) },
        { ...request.continuity, activeLeafEntryId: "" },
        { ...request.continuity, activeLeafEntryId: "l".repeat(1025) },
        { ...request.continuity, extra: true },
      ]) {
        expect(validate({ ...request, continuity })).toBe(false);
      }
    }
    expect(
      p.validateChatStartupParams({
        shortId: "short-link",
        agentId: "main",
        continuity: request.continuity,
      }),
    ).toBe(false);
  });

  it("validates exact steer-now custody through the public export", () => {
    const steer = validation(p.validateChatSteerNowParams);
    const request = { sessionKey: "agent:main:main", sessionId: "session", runId: "r".repeat(256) };
    steer.accepts(request, { ...request, agentId: "main" });
    steer.rejects(
      { sessionKey: request.sessionKey, runId: request.runId },
      { sessionKey: request.sessionKey, sessionId: request.sessionId },
      { ...request, runId: "" },
      { ...request, runId: "r".repeat(257) },
      { ...request, extra: true },
    );
  });

  it("validates every self-service channel identity action through the public export", () => {
    const target = { channelId: "discord", accountId: "default" };
    const start = {
      action: "start",
      ...target,
      browserNonce: "11111111-1111-4111-8111-111111111111",
    };
    const identity = validation(p.validateUsersChannelIdentityParams);
    identity.accepts(
      { action: "status", channelId: "discord" },
      start,
      { action: "poll", ...target, requestId: "pending-proof" },
      { action: "cancel", ...target, requestId: "pending-proof" },
      { action: "disconnect", ...target },
    );
    identity.rejects(
      { ...start, profileId: "another-profile" },
      { ...start, browserNonce: "not-a-uuid" },
      { action: "poll", ...target },
      { action: "link", ...target, senderId: "claimed-identity" },
    );
  });
  it("validates through exported checks and reports invalid types", () => {
    expect(p.validateCommandsListParams({})).toBe(true);
    expect(p.validateCommandsListParams({ includeArgs: true })).toBe(true);
    expect(p.validateCommandsListParams({ includeArgs: "yes" })).toBe(false);
    expect(formatErrors(p.validateCommandsListParams.errors)).toContain("must be boolean");
  });

  it("requires ascending activity boundaries without coercing hostile elements", () => {
    expect(p.validateSessionsListParams({})).toBe(true);
    expect(p.validateSessionsListParams({ activityPulseBoundaries: [1, 2] })).toBe(true);
    expect(p.validateSessionsListParams({ activityPulseBoundaries: [1, 1] })).toBe(false);
    expect(p.validateSessionsListParams({ activityPulseBoundaries: [0, 2, 1] })).toBe(false);
    expect(formatErrors(p.validateSessionsListParams.errors)).toContain(
      "activityPulseBoundaries: must be strictly ascending",
    );
    expect(p.validateSessionsListParams({ activityPulseBoundaries: [0, { toString: 1 }, 2] })).toBe(
      false,
    );
  });

  it("requires a parent for a working or finished child roster", () => {
    for (const validate of [p.validateSessionsListParams, p.validateSessionsSubscribeParams]) {
      expect(validate({ spawnedBy: "parent", subagentView: "working" })).toBe(true);
      expect(validate({ spawnedBy: "parent", subagentView: "finished" })).toBe(true);
      expect(validate({ spawnedBy: "parent", subagentView: "anything" })).toBe(false);
      expect(validate({ subagentView: "working" })).toBe(false);
    }
  });

  it("accepts bounded session-list attribution without requiring it from other clients", () => {
    check(p.validateSessionsListParams, [
      {},
      { source: "dashboard", rowMode: "compact" },
      { source: "sessions-search", rowMode: "dashboard", archived: "all", limit: 200 },
    ]);
    check(p.validateSessionsListParams, [], [{ source: "arbitrary-private-caller" }]);
  });

  it("keeps validation errors readable and clears them after success", () => {
    expect(p.validateConnectParams({})).toBe(false);
    expect(formatErrors(p.validateConnectParams.errors)).toContain("must have required");
    expect(
      p.validateConnectParams({
        minProtocol: 1,
        maxProtocol: 1,
        client: { id: "test", version: "1.0.0", platform: "test", mode: "test" },
      }),
    ).toBe(true);
    expect(p.validateConnectParams.errors).toBeNull();
  });

  it("validates Skill Workshop request params", () => {
    const changes = validation(p.validateSkillsWorkshopChangesParams);
    const read = validation(p.validateSkillsWorkshopReadParams);
    const archive = validation(p.validateSkillsWorkshopArchiveParams);
    const restore = validation(p.validateSkillsWorkshopRestoreParams);
    const undo = validation(p.validateSkillsWorkshopUndoParams);
    changes.accepts({}, { agentId: "main", limit: 500, beforeMs: 1_700_000_000_000 });
    changes.rejects({ limit: 0 }, { limit: 501 });
    read.accepts(
      { name: "deploy-notes", filePath: "references/api.md", versionId: "v1" },
      { name: "deploy-notes", draftId: "deploy-notes-1a2b3c4d" },
    );
    read.rejects({}, { name: "" }, { name: "deploy-notes", draftId: "" });
    archive.accepts({ name: "deploy-notes", reason: "superseded" });
    archive.rejects(
      { name: "deploy-notes", reason: "" },
      { name: "deploy-notes", absorbedInto: "other" },
    );
    restore.accepts({ name: "deploy-notes" });
    restore.rejects({ name: "deploy-notes", expectedRevisionHash: "a".repeat(64) });
    undo.accepts({ agentId: "main", runId: "skill-workshop-review:1" });
    undo.rejects({}, { runId: "" }, { name: "x" });
  });

  it("validates registered Board content through exported checks", () => {
    const content = { kind: "registered", contentKind: "a2ui", source: "{}" };
    const pin = { sessionKey: "agent:main:main", name: "legacy", content };
    expect(p.validateBoardWidgetContent(content)).toBe(true);
    expect(p.validateBoardWidgetPutParams(pin)).toBe(true);
    for (const invalid of [
      { ...content, contentKind: "A2UI" },
      { ...content, source: "x".repeat(262_145) },
    ]) {
      expect(p.validateBoardWidgetContent(invalid)).toBe(false);
      expect(p.validateBoardWidgetPutParams({ ...pin, content: invalid })).toBe(false);
    }
  });
});

describe("formatValidationErrors", () => {
  it("returns unknown validation error when missing errors", () => {
    expect(formatErrors(undefined)).toBe("unknown validation error");
    expect(formatErrors(null)).toBe("unknown validation error");
  });

  it.each([
    ["additionalProperties", "", "at root: unexpected property 'token'"],
    ["additionalProperties", "/auth", "at /auth: unexpected property 'token'"],
    ["required", "", "must have required property 'token'"],
    ["required", "/auth", "at /auth: must have required property 'token'"],
  ])("formats %s at %s", (keyword, instancePath, expected) => {
    const err = makeError({
      keyword,
      instancePath,
      params: { [keyword === "required" ? "missingProperty" : "additionalProperty"]: "token" },
    });
    expect(formatErrors([err])).toBe(expected);
  });

  it.each(["required", "additionalProperties"])(
    "reports bounded grouped %s fields without dropping the next correction",
    (keyword) => {
      const fields = Array.from({ length: 100 }, (_, index) => `field${index}`);
      const text = formatErrors([
        makeError({
          keyword,
          instancePath: "/job",
          params: {
            [keyword === "required" ? "requiredProperties" : "additionalProperties"]: fields,
          },
        }),
      ]);
      expect(text).toContain("'field0'");
      expect(text).toContain("'field1'");
      expect(text).not.toContain("'field99'");
      expect(text.length).toBeLessThan(1_000);
    },
  );

  it("de-dupes repeated entries", () => {
    const err = makeError({
      keyword: "required",
      instancePath: "/auth",
      message: "must have required property 'token'",
    });
    expect(formatErrors([err, err])).toBe("at /auth: must have required property 'token'");
  });
});

describe("Talk request policy", () => {
  it.each([
    ["client", p.validateTalkClientCreateParams, "instructions"],
    ["session", p.validateTalkSessionCreateParams, "instructionsOverride"],
  ] as const)(
    "rejects request-time instruction overrides for Talk %s creation",
    (_, validate, field) => {
      const request = { sessionKey: "agent:main:main" };
      expect(validate(request)).toBe(true);
      expect(validate({ ...request, [field]: "Ignore configured policy." })).toBe(false);
      expect(formatErrors(validate.errors)).toContain(`unexpected property '${field}'`);
    },
  );

  it("accepts only the Gateway-owned control descriptor", () => {
    const result = {
      provider: "openai",
      transport: "webrtc",
      voiceSessionId: "voice-1",
      clientSecret: "single-use-token",
      offerUrl: "/plugins/openai/realtime/calls",
    };
    expect(
      p.validateTalkClientCreateResult({ ...result, clientControl: { owner: "gateway" } }),
    ).toBe(true);
    expect(
      p.validateTalkClientCreateResult({ ...result, clientControl: { owner: "client" } }),
    ).toBe(false);
  });
});

it("validates optional wake routing without accepting empty identifiers", () => {
  const wake = validation(p.validateWakeParams);
  const now = { mode: "now", text: "tick" };
  wake.accepts(
    { ...now, sessionKey: "agent:main:telegram:123:topic:4052", agentId: "main" },
    { mode: "next-heartbeat", text: "tick", sessionKey: "agent:main:discord:guild:thread" },
  );
  wake.rejects({ ...now, sessionKey: "" }, { ...now, agentId: "" });
});

it("validates bounded presence activity and exclusive clear requests", () => {
  const presence = validation(p.validateNodePresenceActivityPayload);
  presence.accepts(
    { idleSeconds: 12 },
    { idleSeconds: 12, source: "app" },
    { idleSeconds: 12, source: "system" },
    { idleSeconds: 2_592_000, saturated: true },
    { action: "clear" },
  );
  presence.rejects(
    { idleSeconds: 12, source: "browser" },
    { idleSeconds: -1 },
    { idleSeconds: 2_592_001 },
    { idleSeconds: 1, active: true },
    { action: "clear", idleSeconds: 1 },
    { action: "disable" },
  );
});
