import { describe, expect, it } from "vitest";
import {
  canGenerateTelegramTopicLabel,
  isCurrentTelegramTopicLabelSession,
} from "./bot-topic-label-policy.js";

describe("Telegram automatic topic label priority", () => {
  it.each<{
    entry: { label?: string; displayName?: string };
    name: string | undefined;
    implicit?: string;
    observed?: boolean;
    allowed: boolean;
  }>([
    { entry: {}, name: undefined, allowed: false },
    { entry: {}, name: "New Thread", allowed: false },
    { entry: {}, name: "New Thread", observed: true, allowed: false },
    { entry: {}, name: "New Thread", implicit: "New Thread", observed: true, allowed: true },
    { entry: {}, name: "New Chat", implicit: "New Chat", observed: true, allowed: true },
    { entry: {}, name: "New Chat", allowed: false },
    { entry: {}, name: "Manual Telegram name", allowed: false },
    { entry: { label: "Manual session name" }, name: "New Thread", allowed: false },
    { entry: { displayName: "Manual display name" }, name: "New Thread", allowed: false },
  ])("checks an existing user name", ({ entry, name, implicit, observed, allowed }) => {
    expect(canGenerateTelegramTopicLabel(entry, name, implicit, observed)).toBe(allowed);
  });

  it.each([
    { current: { sessionId: "s1" }, expected: true },
    { current: { sessionId: "s2" }, expected: false },
    { current: { sessionId: "s1", lifecycleRevision: "reset" }, expected: false },
    { current: { sessionId: "s1", label: "Manual" }, expected: false },
    { current: { sessionId: "s1", displayName: "Manual" }, expected: false },
    { current: { sessionId: "s1", topicName: "Manual" }, expected: false },
    { current: undefined, expected: false },
  ])("rejects stale work after an edit or reset", ({ current, expected }) => {
    expect(isCurrentTelegramTopicLabelSession({ sessionId: "s1" }, current)).toBe(expected);
  });
});
