import { describe, expect, it } from "vitest";
import { coerceConfig } from "./io.read-helpers.js";
import { applyMergePatch } from "./merge-patch.js";
import { REDACTED_SENTINEL } from "./redact-sentinel.js";
import { findSshMachineWithMovedCredential } from "./ssh-machine-credentials.js";

const ref = { source: "file", provider: "vault", id: "/lab" } as const;
const lab = { host: "lab.example", user: "operator", port: 22, password: ref };
const moved = { host: "other.example" };
const saved = { gateway: { nodes: { ssh: { Lab: lab } } } };
const find = (settings: unknown, partial: boolean) =>
  findSshMachineWithMovedCredential({
    submitted: { gateway: { nodes: { ssh: { Lab: settings } } } },
    effective: coerceConfig(
      applyMergePatch(saved, { gateway: { nodes: { ssh: { Lab: settings } } } }),
    ),
    snapshot: { config: saved, sourceConfig: saved },
    partial,
  });

describe("saved SSH passwords and destination changes", () => {
  it.each([
    ["the same reference", { ...moved, password: ref }, true],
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
    ["a changed reference", { ...moved, password: { ...ref, id: "/other" } }, true],
    ["a removed password", { ...moved, password: null }, true],
    ["a full entry without a password", { ...lab, ...moved, password: undefined }, false],
    ["a removed machine", null, true],
  ])("allows %s", (_, settings, partial) => {
    expect(find(settings, partial)).toBeUndefined();
  });
});

describe("SSH credential binding", () => {
  const env = { source: "env", provider: "default", id: "LAB_SECRET" } as const;
  const template = "${LAB_SECRET}";
  const original = { ...lab, identityData: template, identityPassphrase: env };
  const config = { gateway: { nodes: { ssh: { Lab: original } } } };
  const check = (edit: unknown) =>
    findSshMachineWithMovedCredential({
      snapshot: { config, sourceConfig: config },
      submitted: { gateway: { nodes: { ssh: { Lab: edit } } } },
      effective: coerceConfig(
        applyMergePatch(config, { gateway: { nodes: { ssh: { Lab: edit } } } }),
      ),
      partial: true,
    });

  it.each([
    { host: "other.example", password: null, identityData: env, identityPassphrase: null },
    { port: 2222, password: null, identityData: "new-key", identityPassphrase: template },
    { user: "another", password: { id: ref.id }, identityData: null, identityPassphrase: null },
    { user: "another", password: null, identityData: "new-key" },
  ])("rejects a move that retains any one of the saved credentials", (edit) => {
    expect(check(edit)).toBe("Lab");
  });

  it("keeps an unchanged environment substitution outside the SecretRef name grammar bound", () => {
    const password = "${_LAB_PASSWORD}";
    const authoredConfig = { gateway: { nodes: { ssh: { Lab: { ...lab, password } } } } };
    expect(
      findSshMachineWithMovedCredential({
        snapshot: { config: saved, sourceConfig: saved, authoredConfig },
        submitted: { gateway: { nodes: { ssh: { Lab: { ...lab, ...moved, password } } } } },
        effective: { gateway: { nodes: { ssh: { Lab: { ...lab, ...moved, password } } } } },
      }),
    ).toBe("Lab");
  });

  it("allows rotating or removing every credential on a move", () => {
    expect(
      check({ ...moved, password: null, identityData: "${OTHER_KEY}", identityPassphrase: null }),
    ).toBeUndefined();
  });
});
