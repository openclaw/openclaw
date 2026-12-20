/* @vitest-environment jsdom */

import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { client as mockClient, createGatewayHarness } from "../app/overlays-access.test-support.ts";
import { createStorageMock as createTestStorageMock } from "../test-helpers/storage.ts";
import {
  dismissSidebarAttention,
  isSidebarAttentionDismissed,
  loadDismissals,
  markAutomationResultRead,
  reconcileSidebarAttentionDismissals,
  resolveSidebarAttentionKey,
  resolveUpdateAttentionDismissal,
  type SidebarAttentionKind,
} from "./sidebar-attention-dismissals.ts";

const ATTENTION_KEY = 'openclaw.control.sidebarAttention.v2:["ws://gateway.test","alice"]';

beforeEach(() => vi.stubGlobal("localStorage", createTestStorageMock()));
afterEach(() => vi.unstubAllGlobals());

const chip = (kind: SidebarAttentionKind, signature: string) => ({ kind, signature });
const storedDismissals = () => JSON.parse(localStorage.getItem(ATTENTION_KEY) ?? "null");

it("preserves dismissals outside a partial agent inventory", () => {
  const stored = {
    modelAuthExpired: ["agent:main\nopenai", "agent:writer\nopenai"],
  };
  localStorage.setItem(ATTENTION_KEY, JSON.stringify(stored));
  expect(
    reconcileSidebarAttentionDismissals({
      key: ATTENTION_KEY,
      active: [chip("modelAuthExpired", "agent:main\nopenai")],
      scope: { modelAuthAgentId: "main" },
    }),
  ).toEqual(stored);
  expect(
    reconcileSidebarAttentionDismissals({
      key: ATTENTION_KEY,
      active: [],
      scope: { modelAuthAgentId: "main" },
    }),
  ).toEqual({ modelAuthExpired: ["agent:writer\nopenai"] });
});

it("does not re-arm an immutable recovery use while the owner history is absent", () => {
  const dismissal = chip("openClawIdRecoveryUse", '["synthetic-claw",9]');
  dismissSidebarAttention(ATTENTION_KEY, dismissal);
  reconcileSidebarAttentionDismissals({ key: ATTENTION_KEY, active: [] });
  expect(isSidebarAttentionDismissed(loadDismissals(ATTENTION_KEY), dismissal)).toBe(true);
  expect(
    isSidebarAttentionDismissed(
      loadDismissals(ATTENTION_KEY),
      chip("openClawIdRecoveryUse", '["synthetic-claw",10]'),
    ),
  ).toBe(false);
});

it("keeps an existing saved record and one read mark per automation", () => {
  const saved = { outbox: ["sent-1"], modelAuthExpired: ["agent:main\nopenai"] };
  localStorage.setItem(ATTENTION_KEY, JSON.stringify(saved));
  markAutomationResultRead(ATTENTION_KEY, "job-1", 1);
  markAutomationResultRead(ATTENTION_KEY, "job-1", 2);
  const expected = { ...saved, automationResult: ["job-1\n2"] };
  expect(storedDismissals()).toEqual(expected);
  expect(
    reconcileSidebarAttentionDismissals({
      key: ATTENTION_KEY,
      active: [chip("outbox", "sent-1"), chip("modelAuthExpired", "agent:main\nopenai")],
    }),
  ).toEqual(expected);
});

it("merges with the persisted map so another tab's dismissal survives", () => {
  localStorage.setItem(ATTENTION_KEY, JSON.stringify({ modelAuthExpired: ["alpha"] }));
  const next = dismissSidebarAttention(ATTENTION_KEY, {
    kind: "modelAuthExpired",
    signature: "beta",
  });
  const expected = { modelAuthExpired: ["alpha", "beta"] };
  expect(next).toEqual(expected);
  expect(storedDismissals()).toEqual(expected);
});

it("leaves unknown-owner legacy dismissals untouched and unadopted", () => {
  const legacyKey = "openclaw.control.sidebarAttention.v1:ws://gateway.test";
  const legacy = JSON.stringify({ cronFailed: "legacy-signature" });
  localStorage.setItem(legacyKey, legacy);
  expect(loadDismissals(ATTENTION_KEY)).toEqual({});
  dismissSidebarAttention(ATTENTION_KEY, { kind: "modelAuthExpired", signature: "new-incident" });
  reconcileSidebarAttentionDismissals({ key: ATTENTION_KEY, active: [] });
  expect(localStorage.getItem(legacyKey)).toBe(legacy);
  expect(localStorage.length).toBe(1);
});

it("does not read or write snoozes without a current authenticated profile", () => {
  dismissSidebarAttention(ATTENTION_KEY, { kind: "modelAuthExpired", signature: "incident" });
  const gateway = createGatewayHarness(mockClient(async () => ({})));
  for (const state of [
    { phase: "connected" as const, selfUser: null },
    { phase: "reconnecting" as const, selfUser: { id: "alice", name: "Alice" } },
  ]) {
    gateway.update(state);
    const key = resolveSidebarAttentionKey(gateway.gateway);
    expect(key).toBeNull();
    expect(loadDismissals(key)).toEqual({});
    expect(dismissSidebarAttention(key, { kind: "modelAuthExpired", signature: "other" })).toEqual(
      {},
    );
    reconcileSidebarAttentionDismissals({ key, active: [] });
    expect(loadDismissals(ATTENTION_KEY)).toEqual({ modelAuthExpired: ["incident"] });
  }
});
it.each([
  {
    target: { kind: "package", version: "2026.8.3" },
    latestVersion: "2026.8.2",
    signature: '["2026.8.3","boot-a"]',
  },
  {
    target: {
      kind: "git",
      upstreamRef: "origin/main",
      upstreamSha: "abcdef1234567890",
      commitsBehind: 2,
    },
    latestVersion: "2026.8.1",
    signature: '["abcdef1234567890","boot-a"]',
  },
] as const)(
  "persists the $target.kind identity and literal boot binding",
  ({ target, latestVersion, signature }) => {
    const dismissal = resolveUpdateAttentionDismissal({
      gatewayBootId: "boot-a",
      updateAvailable: {
        currentVersion: "2026.8.1",
        latestVersion,
        channel: "stable",
      },
      updateSchedule: { channel: "stable", autoEnabled: false, target },
    });
    expect(dismissal).toEqual({ kind: "updateAvailable", signature });
    const stored = dismissSidebarAttention(ATTENTION_KEY, dismissal!);
    expect(isSidebarAttentionDismissed(stored, dismissal!)).toBe(true);
    expect(storedDismissals()).toEqual({ updateAvailable: [signature] });
  },
);
