import { describe, expect, it } from "vitest";
import {
  canGenerateTelegramTopicLabel,
  canRecoverLegacyTelegramTopicLabel,
  hasSafeTelegramTopicDisplayName,
  isCurrentTelegramTopicLabelSession,
} from "./bot-topic-label-policy.js";

describe("Telegram automatic topic label priority", () => {
  it.each<{
    entry: { label?: string; displayName?: string; topicName?: string };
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
    {
      entry: { displayName: "New Thread", topicName: "New Thread" },
      name: "New Thread",
      implicit: "New Thread",
      observed: true,
      allowed: true,
    },
    {
      entry: { label: "New Thread", displayName: "New Thread", topicName: "New Thread" },
      name: "New Thread",
      implicit: "New Thread",
      observed: true,
      allowed: false,
    },
    {
      entry: { displayName: "New Thread", topicName: "Different" },
      name: "New Thread",
      implicit: "New Thread",
      observed: true,
      allowed: false,
    },
  ])("checks an existing user name", ({ entry, name, implicit, observed, allowed }) => {
    expect(canGenerateTelegramTopicLabel(entry, name, implicit, observed)).toBe(allowed);
  });

  it("recovers only an old unnamed row without claiming implicit-name eligibility", () => {
    const entry = {
      sessionId: "s1",
      systemSent: true,
      displayName: "New Thread",
      topicName: "New Thread",
    };
    const legacy = { name: "New Thread", nameRevision: 0, legacyUnnamed: true as const };
    expect(canRecoverLegacyTelegramTopicLabel(entry, legacy)).toBe(true);
    expect(hasSafeTelegramTopicDisplayName(entry, legacy)).toBe(true);
    expect(canRecoverLegacyTelegramTopicLabel({ ...entry, topicName: undefined }, legacy)).toBe(
      true,
    );
    expect(hasSafeTelegramTopicDisplayName({ ...entry, topicName: undefined }, legacy)).toBe(true);
    expect(
      canRecoverLegacyTelegramTopicLabel(
        { ...entry, topicName: undefined, displayName: undefined },
        legacy,
      ),
    ).toBe(true);
    expect(canGenerateTelegramTopicLabel(entry, legacy.name, undefined, true)).toBe(false);
    expect(canRecoverLegacyTelegramTopicLabel({ ...entry, systemSent: false }, legacy)).toBe(false);
    expect(canRecoverLegacyTelegramTopicLabel({ ...entry, label: "New Thread" }, legacy)).toBe(
      false,
    );
    expect(canRecoverLegacyTelegramTopicLabel({ ...entry, displayName: "Manual" }, legacy)).toBe(
      false,
    );
    expect(canRecoverLegacyTelegramTopicLabel({ ...entry, topicName: "Manual" }, legacy)).toBe(
      false,
    );
    expect(canRecoverLegacyTelegramTopicLabel(entry, { ...legacy, nameRevision: 1 })).toBe(false);
    expect(canRecoverLegacyTelegramTopicLabel(entry, { name: "New Thread", nameRevision: 0 })).toBe(
      false,
    );
    expect(canRecoverLegacyTelegramTopicLabel(entry, { ...legacy, name: "Manual" })).toBe(false);
    expect(canRecoverLegacyTelegramTopicLabel(entry, undefined)).toBe(true);
    expect(hasSafeTelegramTopicDisplayName(entry, undefined)).toBe(true);
    expect(canGenerateTelegramTopicLabel(entry, entry.topicName, undefined, false)).toBe(false);
    expect(canRecoverLegacyTelegramTopicLabel({ ...entry, topicName: undefined }, undefined)).toBe(
      false,
    );
    expect(canRecoverLegacyTelegramTopicLabel({ ...entry, systemSent: false }, undefined)).toBe(
      false,
    );
    expect(canRecoverLegacyTelegramTopicLabel({ ...entry, label: "Manual" }, undefined)).toBe(
      false,
    );
    expect(canRecoverLegacyTelegramTopicLabel({ ...entry, displayName: "Manual" }, undefined)).toBe(
      false,
    );
  });

  it("only accepts generated display mirrors with matching topic, session, lifecycle and name revision", () => {
    const entry = {
      sessionId: "s1",
      lifecycleRevision: "r1",
      displayName: "New Thread",
      topicName: "Generated",
    };
    const metadata = {
      name: "Generated",
      nameRevision: 2,
      refinement: {
        sessionId: "s1",
        lifecycleRevision: "r1",
        generatedName: "Generated",
        generatedNameRevision: 2,
        implicitDisplayName: "New Thread",
      },
    };
    expect(hasSafeTelegramTopicDisplayName(entry, metadata)).toBe(true);
    expect(hasSafeTelegramTopicDisplayName({ ...entry, displayName: "Generated" }, metadata)).toBe(
      true,
    );
    expect(hasSafeTelegramTopicDisplayName({ ...entry, displayName: "Manual" }, metadata)).toBe(
      false,
    );
    expect(hasSafeTelegramTopicDisplayName({ ...entry, topicName: "Manual" }, metadata)).toBe(
      false,
    );
    expect(hasSafeTelegramTopicDisplayName({ ...entry, sessionId: "s2" }, metadata)).toBe(false);
    expect(hasSafeTelegramTopicDisplayName({ ...entry, lifecycleRevision: "r2" }, metadata)).toBe(
      false,
    );
    expect(hasSafeTelegramTopicDisplayName(entry, { ...metadata, nameRevision: 3 })).toBe(false);
    expect(hasSafeTelegramTopicDisplayName(entry, { ...metadata, refinement: undefined })).toBe(
      false,
    );
    expect(
      hasSafeTelegramTopicDisplayName(
        { ...entry, topicName: "New Thread" },
        { name: "New Thread", nameRevision: 1 },
      ),
    ).toBe(false);
    expect(
      hasSafeTelegramTopicDisplayName(
        { ...entry, topicName: "New Thread" },
        { name: "New Thread", nameRevision: 1, isNameImplicit: true },
      ),
    ).toBe(true);
  });

  it("keeps exact title fields as inference fences even for implicit mirrors", () => {
    const before = {
      sessionId: "s1",
      lifecycleRevision: "r1",
      displayName: "New Thread",
      topicName: "New Thread",
    };
    expect(isCurrentTelegramTopicLabelSession(before, { ...before })).toBe(true);
    expect(isCurrentTelegramTopicLabelSession(before, { ...before, label: "New Thread" })).toBe(
      false,
    );
    expect(isCurrentTelegramTopicLabelSession(before, { ...before, displayName: "Manual" })).toBe(
      false,
    );
    expect(isCurrentTelegramTopicLabelSession(before, { ...before, topicName: "Manual" })).toBe(
      false,
    );
    expect(isCurrentTelegramTopicLabelSession(before, { ...before, lifecycleRevision: "r2" })).toBe(
      false,
    );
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
