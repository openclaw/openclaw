import { expect, it } from "vitest";
import type { ClientTrust } from "./client-trust.js";
import { deviceKindOf, deviceLabel, recoveryUsesOf } from "./device-kind.js";

it.each([
  ["iPhone", { platform: "iPhone" }],
  ["iPhone", { platform: "ios 27.1", deviceFamily: "iPhone" }],
  ["iPad", { platform: "MacIntel", deviceFamily: "iPad" }],
  ["Mac", { platform: "MacIntel", deviceFamily: "Mac" }],
  ["Mac", { platform: "darwin" }],
  ["Windows PC", { platform: "Win32" }],
  ["Android", { platform: "Linux armv81", userAgent: "Mozilla/5.0 (Linux; Android 16; Pixel 10)" }],
  ["Linux", { platform: "Linux x86_64", userAgent: "Mozilla/5.0 (X11; Linux x86_64)" }],
  ["Browser", { platform: "<b>toaster</b>" }],
  ["Browser", {}],
])("recognizes %s from %o", (kind, client) => {
  expect(deviceKindOf(client)).toBe(kind);
});

it.each([
  ["Josh's phone", "iPhone", "Josh's phone"],
  ["Web browser", "iPhone", "iPhone"],
  ["Device", "Mac", "Mac"],
  [undefined, "iPad", "iPad"],
  [undefined, undefined, undefined],
  ["Web browser", "<b>toaster</b>", "Web browser"],
])("labels a device named %s with saved kind %s", (label, kind, shown) => {
  const deviceKinds = kind ? { peer: kind } : undefined;
  expect(deviceLabel({ deviceKinds }, { peerKey: "peer", label })).toBe(shown);
});

it("names the device in recovery kit history, keeping real names and removed devices", () => {
  const use = (peerKey: string, savedName: string) => ({
    seq: 1,
    accountId: "alice",
    memberName: "Alice",
    deviceLabel: savedName,
    peerKey,
    peerFp: "fp",
    usedAt: 1,
  });
  const uses = [use("phone", "Device"), use("named", "Kitchen tablet"), use("gone", "Device")];
  // SAFETY: the label helper reads only deviceKinds from the trust.
  const trust = { deviceKinds: { phone: "iPhone", named: "iPad" } } as unknown as ClientTrust;
  const labels = (record: Parameters<typeof recoveryUsesOf>[0]) =>
    recoveryUsesOf(record).map((entry) => entry.deviceLabel);
  expect(labels({ client_trust: trust, member_recovery_uses: uses })).toEqual([
    "iPhone",
    "Kitchen tablet",
    "Device",
  ]);
  expect(labels({ member_recovery_uses: uses })).toEqual(["Device", "Kitchen tablet", "Device"]);
  expect(labels(undefined)).toEqual([]);
});
