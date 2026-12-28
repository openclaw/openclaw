import { expect, it } from "vitest";
import { deviceKindOf, deviceLabel } from "./device-kind.js";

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
