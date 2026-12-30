import { expect, it } from "vitest";
import { narrowSessionEventSettings } from "../auto-reply/reply/session-event-policy-inheritance.js";
import { captureSourcePolicy, restoreSourcePolicy } from "./source-policy.js";

const SESSION_KEY = "agent:main:dashboard:alice";

const saved = (messageProvider: string) =>
  JSON.parse(
    JSON.stringify(
      captureSourcePolicy(
        { settings: { permissionMode: "guarded" } },
        { messageProvider, senderId: "alice-profile", senderName: "Alice" },
      ),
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

it.each(["read-only", "guarded", "workspace", undefined] as const)(
  "follows the chat when its mode changes from the default to %s",
  (permissionMode) => {
    const restored = restoreSourcePolicy({ settings: {}, sender: {} }, undefined, SESSION_KEY);
    expect(narrowSessionEventSettings(restored.settings, { permissionMode })).toMatchObject({
      permissionMode,
    });
  },
);

it("allows no tools when the saved limits cannot be read", () => {
  expect(restoreSourcePolicy({ toolsAllow: 1 }, undefined, SESSION_KEY).toolsAllow).toEqual([]);
});
