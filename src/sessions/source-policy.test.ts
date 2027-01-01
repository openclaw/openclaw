import { expect, it } from "vitest";
import { createTestOperatorAuthority } from "../agents/admitted-run-context.test-support.js";
import { captureSourcePolicy, restoreSourcePolicy } from "./source-policy.js";

const SESSION_KEY = "agent:main:dashboard:alice";

const saved = (messageProvider: string) =>
  structuredClone(
    captureSourcePolicy(
      { settings: { permissionMode: "guarded" } },
      { messageProvider, senderId: "alice-profile", senderName: "Alice" },
    ),
  );

it("restores who sent a message through the web or an app", () => {
  expect(restoreSourcePolicy(saved("webchat"), undefined, SESSION_KEY)).toMatchObject({
    settings: { permissionMode: "guarded" },
    sender: { messageProvider: "webchat", senderId: "alice-profile", senderName: "Alice" },
  });
});

it("does not restore a channel sender whose sign-in is gone", () => {
  expect(restoreSourcePolicy(saved("telegram"), undefined, SESSION_KEY).sender).toBeUndefined();
});

it("allows no tools when the saved limits cannot be read", () => {
  expect(restoreSourcePolicy({ toolsAllow: 1 }, undefined, SESSION_KEY).toolsAllow).toEqual([]);
});

it("allows no tools when nobody signed in and no limits were saved", () => {
  expect(restoreSourcePolicy(undefined, undefined, SESSION_KEY, true).toolsAllow).toEqual([]);
});

it("names the signed-in person when no limits were saved", () => {
  const bob = createTestOperatorAuthority({
    profileId: "bob-profile",
    scopes: ["operator.write"],
  });
  const restored = restoreSourcePolicy(undefined, bob, SESSION_KEY);
  expect(restored.sender).toEqual({ messageProvider: "webchat", senderId: "bob-profile" });
  expect(restored.toolsAllow).toBeUndefined();
});
