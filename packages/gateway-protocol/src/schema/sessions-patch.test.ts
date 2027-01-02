import { describe, expect, it } from "vitest";
import { validateSessionsPatchParams, validateSessionsPatchManyParams } from "../index.js";
import { acceptsParams, rejectsParams } from "./schema.test-support.js";

const markRead = (expectedMarkedUnreadAt: unknown) => ({
  targets: [{ key: "agent:main:read", expectedMarkedUnreadAt }],
  patch: { unread: false },
});

describe("session patch schema", () => {
  it("allows a single model patch to narrow persistence to this session only", () => {
    const patch = { key: "agent:main:chat", model: "example/manual" };
    acceptsParams(validateSessionsPatchParams, { ...patch, modelSelectionScope: "session" });
    for (const modelSelectionScope of ["agent", "global"]) {
      rejectsParams(validateSessionsPatchParams, { ...patch, modelSelectionScope });
    }
  });

  it("rejects the cron-only scheduled memory parent receipt", () => {
    const scheduledMemoryParent = {
      sessionKey: "agent:main:dashboard:parent",
      sessionId: "2f1d2a4e-5c6b-4d7e-8f90-1a2b3c4d5e6f",
      senderIsOwner: true,
    };
    rejectsParams(validateSessionsPatchParams, { key: "agent:main:chat", scheduledMemoryParent });
    rejectsParams(validateSessionsPatchManyParams, {
      targets: [{ key: "agent:main:chat" }],
      patch: { scheduledMemoryParent },
    });
  });

  it.each([null, 42])("accepts a per-target unread marker guard (%s)", (expectedMarkedUnreadAt) => {
    acceptsParams(validateSessionsPatchManyParams, markRead(expectedMarkedUnreadAt));
  });

  it.each([-1, "42"])(
    "rejects an invalid per-target unread marker guard (%s)",
    (expectedMarkedUnreadAt) => {
      rejectsParams(validateSessionsPatchManyParams, markRead(expectedMarkedUnreadAt));
    },
  );

  it.each([[null, true]] as const)(
    "validates snoozedUntil %j for single and batch patches",
    (snoozedUntil, valid) => {
      expect(validateSessionsPatchParams({ key: "agent:main:chat", snoozedUntil })).toBe(valid);
      expect(
        validateSessionsPatchManyParams({
          targets: [{ key: "agent:main:chat" }],
          patch: { snoozedUntil },
        }),
      ).toBe(valid);
    },
  );

  it.each(["off"] as const)("accepts sandbox mode %s with single and batch CAS", (sandboxMode) => {
    acceptsParams(validateSessionsPatchParams, {
      key: "agent:main:chat",
      sandboxMode,
      expectedSandboxMode: null,
    });
    acceptsParams(validateSessionsPatchManyParams, {
      targets: [{ key: "agent:main:chat", expectedSandboxMode: "off" }],
      patch: { sandboxMode },
    });
  });

  it.each(["all"])("rejects unsupported sandbox mode %s", (sandboxMode) => {
    rejectsParams(validateSessionsPatchParams, { key: "agent:main:chat", sandboxMode });
    rejectsParams(validateSessionsPatchParams, {
      key: "agent:main:chat",
      sandboxMode: "off",
      expectedSandboxMode: sandboxMode,
    });
  });
  it("validates session settings compare-and-set fields", () => {
    acceptsParams(validateSessionsPatchParams, {
      key: "agent:main:settings-cas",
      expectedPermissionMode: "guarded",
      permissionMode: "workspace",
      expectedToolOverrides: { webSearch: false },
      toolOverrides: { skills: { release: false } },
    });
    rejectsParams(validateSessionsPatchParams, {
      key: "agent:main:settings-cas",
      expectedToolOverrides: { unknown: true },
      toolOverrides: null,
    });
  });

  it("validates lifecycle and unread acknowledgement identities", () => {
    acceptsParams(validateSessionsPatchParams, {
      key: "agent:main:self-archive",
      archived: true,
      expectedSessionId: "session-self-archive",
      expectedLifecycleRevision: "revision-self-archive",
    });
    acceptsParams(validateSessionsPatchParams, {
      key: "agent:main:mark-read",
      unread: false,
      expectedMarkedUnreadAt: 42,
    });
    rejectsParams(validateSessionsPatchParams, {
      key: "agent:main:self-archive",
      expectedSessionId: "",
    });
    rejectsParams(validateSessionsPatchParams, {
      key: "agent:main:self-archive",
      expectedLifecycleRevision: "",
    });
    rejectsParams(validateSessionsPatchParams, {
      key: "agent:main:mark-read",
      unread: false,
      expectedMarkedUnreadAt: -1,
    });
  });
});
