import { expect, it } from "vitest";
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

it("allows no tools when the saved limits cannot be read", () => {
  expect(restoreSourcePolicy({ toolsAllow: 1 }, undefined, SESSION_KEY).toolsAllow).toEqual([]);
});
