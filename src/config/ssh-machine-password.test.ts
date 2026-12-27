import { describe, expect, it } from "vitest";
import { REDACTED_SENTINEL } from "./redact-sentinel.js";
import { findSshMachineWithMovedPassword } from "./ssh-machine-password.js";

const ref = { source: "file", provider: "vault", id: "/lab" } as const;
const lab = { host: "lab.example", user: "operator", port: 22, password: ref };
const moved = { host: "other.example" };
const find = (settings: unknown, partial: boolean) =>
  findSshMachineWithMovedPassword({
    submitted: { gateway: { nodes: { ssh: { Lab: settings } } } },
    saved: { gateway: { nodes: { ssh: { Lab: lab } } } },
    partial,
  });

describe("saved SSH passwords and destination changes", () => {
  it.each([
    ["an omitted password", moved, true],
    ["a redacted password", { ...moved, password: REDACTED_SENTINEL }, false],
    ["a redacted reference", { ...moved, password: { ...ref, id: REDACTED_SENTINEL } }, false],
    ["a reference without an id", { ...moved, password: { source: "file" } }, true],
  ])("refuses %s", (_, settings, partial) => {
    expect(find(settings, partial)).toBe("Lab");
  });

  it.each([
    ["the same destination", { host: lab.host }, true],
    ["a new password", { ...moved, password: "new-placeholder" }, true],
    ["a complete reference", { ...moved, password: ref }, true],
    ["a removed password", { ...moved, password: null }, true],
    ["a full entry without a password", { ...lab, ...moved, password: undefined }, false],
    ["a removed machine", null, true],
  ])("allows %s", (_, settings, partial) => {
    expect(find(settings, partial)).toBeUndefined();
  });
});
