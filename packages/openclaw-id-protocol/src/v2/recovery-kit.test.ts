import { describe, expect, it, vi } from "vitest";
import {
  bytesToHex,
  clientRecoveryKitLines,
  clientRecoveryKitRole,
  clientRecoveryKitSubject,
  encodeKit,
  issueClientRecoveryKit,
  withClientRecoverySeed,
  type ClientRecoveryContext,
} from "../index.js";
import { encodeKitCode } from "./recovery-kit.js";

const owner: ClientRecoveryContext = {
  role: "owner",
  accountId: "acct-a",
  clawId: "claw-a",
  generation: "g1",
  rootPin: "pin-a",
};
const member: ClientRecoveryContext = { ...owner, role: "member" };
const ownerKit =
  '{"accountId":"acct-a","checksum":"38C7oZhJRUdP85IQYSOX_7r-AbeUAgXGofvb7EXmY5M","clawId":"claw-a","generation":"g1","kind":"client-recovery","role":"owner","rootPin":"pin-a","secret":"AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8","v":2}';
const memberKit =
  '{"accountId":"acct-a","checksum":"0yFBLOFfLWr_5hN5li8zuFMRL09wfR2Qa7N-4ZZ_Vm4","clawId":"claw-a","generation":"g1","kind":"client-recovery","role":"member","rootPin":"pin-a","secret":"AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8","v":2}';

const synthetic = Uint8Array.from({ length: 32 }, (_, index) => index);
const ownerHex = "a393ed77ca3dd73886f4274cf92d23daaeec73420d445ab686b0075c4468ccf8";

describe("v2 client recovery kits", () => {
  it("encodes only the secret as a grouped, role-tagged code with the same derivation", async () => {
    const code = await encodeKitCode("owner", synthetic);
    expect(code).toMatch(/^OCK2(-[0-9A-HJKMNP-TV-Z]{4}){14}$/);
    expect(await encodeKitCode("member", synthetic)).toMatch(/^OCM2-/);
    const seed = (kit: string) =>
      withClientRecoverySeed(kit, owner, async (value) => bytesToHex(value));
    await expect(seed(code)).resolves.toBe(ownerHex);
    await expect(seed(ownerKit)).resolves.toBe(ownerHex);
    await expect(seed(`${ownerKit}\n`)).resolves.toBe(ownerHex);
    const compact = code.replaceAll("-", "");
    for (const typed of [
      code.toLowerCase(),
      compact,
      code.replaceAll("-", " "),
      compact.replaceAll("0", "O").replaceAll("1", "l"),
      `Recovery code:\n${code.replaceAll("-", "-\n")}\n`,
    ]) {
      await expect(seed(typed)).resolves.toBe(ownerHex);
    }
    const document = clientRecoveryKitLines({
      code,
      hostname: "claw.example",
      accountId: "acct-a",
      clawId: "claw-a",
      account: "owner@example.com",
      kitId: "kit-1",
      createdAt: new Date("2026-12-21T00:00:00Z"),
    }).join("\n");
    expect(document).toContain(`Recovery code: ${code}`);
    expect(document).toContain("Owner: owner@example.com");
    await expect(seed(document)).resolves.toBe(ownerHex);
    await expect(clientRecoveryKitRole(document)).resolves.toBe("owner");
    expect(clientRecoveryKitSubject(document)).toEqual({ accountId: "acct-a", clawId: "claw-a" });
    expect(clientRecoveryKitSubject(ownerKit)).toEqual({ accountId: "acct-a", clawId: "claw-a" });
    expect(clientRecoveryKitSubject(code)).toBeNull();
  });

  it("preserves spaces in account and claw IDs when reading a formatted recovery kit", async () => {
    const subject = { accountId: "account a", clawId: "claw b" };
    const document = clientRecoveryKitLines({
      ...subject,
      code: await issueClientRecoveryKit({ ...owner, ...subject }),
      hostname: "claw.example",
      createdAt: new Date("2026-12-21T00:00:00Z"),
    }).join("\r\n");
    expect(clientRecoveryKitSubject(document)).toEqual(subject);
  });

  it("explains wrong-version, wrong-role, mistyped and ambiguous codes", async () => {
    const consume = vi.fn();
    const code = await encodeKitCode("owner", synthetic);
    const memberCode = await encodeKitCode("member", synthetic);
    const v1 = await encodeKit(new Uint8Array(16));
    const last = code.at(-1) === "0" ? "1" : "0";
    for (const [text, expected, role] of [
      [v1, /older OpenClaw ID recovery code/, owner],
      [v1.replace("OCK1", "OCM1"), /older OpenClaw ID recovery code/, member],
      [memberCode, /member recovery kit/, owner],
      [code, /owner recovery kit/, member],
      [`${code.slice(0, -1)}${last}`, /typo/, owner],
      [code.slice(0, -1), /incomplete/, owner],
      [code.replace("OCK2", "OCK3"), /Invalid client recovery kit/, owner],
      [`${code}\n${memberCode}`, /More than one recovery code/, owner],
      [`${ownerKit}\n${code}`, /More than one recovery code/, owner],
      [`${v1}\n${code}`, /More than one recovery code/, owner],
      [`${code}\n${v1}`, /More than one recovery code/, owner],
      [`Recovery code: ${code}\n${ownerKit}`, /More than one recovery code/, owner],
    ] as const) {
      await expect(withClientRecoverySeed(text, role, consume)).rejects.toThrow(expected);
    }
    await expect(clientRecoveryKitRole(memberCode)).resolves.toBe("member");
    await expect(clientRecoveryKitRole(memberKit)).resolves.toBe("member");
    await expect(clientRecoveryKitRole(`${code.slice(0, -1)}${last}`)).rejects.toThrow(/typo/);
    await expect(withClientRecoverySeed(`${code}\n${code}`, owner, async () => 1)).resolves.toBe(1);
    const aliased = code.replaceAll("0", "O").replaceAll("1", "l");
    await expect(withClientRecoverySeed(`${code}\n${aliased}`, owner, async () => 1)).resolves.toBe(
      1,
    );
    expect(consume).not.toHaveBeenCalled();
  });

  it.each([
    {
      identity: owner,
      kit: ownerKit,
      hex: "a393ed77ca3dd73886f4274cf92d23daaeec73420d445ab686b0075c4468ccf8",
    },
    {
      identity: member,
      kit: memberKit,
      hex: "aba37ab7dd922daba937bc0c293050859f9f0e02bb9e1c13036c94e1c45a02f9",
    },
  ])(
    "separates $identity.role recovery for the same synthetic secret",
    async ({ identity, kit, hex }) => {
      await expect(
        withClientRecoverySeed(kit, identity, async (seed) => bytesToHex(seed)),
      ).resolves.toBe(hex);
      const fresh = await issueClientRecoveryKit(identity);
      expect(fresh).toMatch(identity.role === "owner" ? /^OCK2-/ : /^OCM2-/);
      expect(fresh).not.toBe(await issueClientRecoveryKit(identity));
      const cleared = await withClientRecoverySeed(fresh, identity, async (seed) => seed);
      expect(cleared).toEqual(new Uint8Array(32));
    },
  );

  it("clears the temporary seed even when consumption fails", async () => {
    let borrowed: Uint8Array | undefined;
    await expect(
      withClientRecoverySeed(ownerKit, owner, async (seed) => {
        borrowed = seed;
        throw new Error("cancelled");
      }),
    ).rejects.toThrow("cancelled");
    expect(borrowed).toEqual(new Uint8Array(32));
  });

  it("requires the expected subject, role and original trust context before consumption", async () => {
    const consume = vi.fn();
    for (const change of [
      owner,
      { accountId: "other" },
      { clawId: "other" },
      { generation: "g2" },
      { rootPin: "other" },
    ]) {
      await expect(
        withClientRecoverySeed(memberKit, { ...member, ...change }, consume),
      ).rejects.toThrow();
    }
    await expect(withClientRecoverySeed(ownerKit, member, consume)).rejects.toThrow();
    await expect(issueClientRecoveryKit({ ...member, accountId: "" })).rejects.toThrow();
    expect(consume).not.toHaveBeenCalled();
  });

  it("rejects damaged, ambiguous, relabeled and legacy artifacts", async () => {
    const consume = vi.fn();
    const v1 = await encodeKit(new Uint8Array(16));
    for (const text of [
      v1,
      v1.replace("OCK1", "OCM1"),
      JSON.stringify({ kind: "openclaw-member-recovery-kit", code: v1.replace("OCK1", "OCM1") }),
      ownerKit.replace('"v":2', '"v":1'),
      memberKit.replace("member", "owner"),
      ownerKit.replace("AAECA", "BAECA"),
      ownerKit.replace("38C7", "28C7"),
      ownerKit.replace("AAECA", ""),
      ownerKit.slice(0, -1),
      ownerKit.replace("{", '{"role":"owner",'),
      ownerKit.replace("{", '{"scope":"admin",'),
      " ".repeat(8193),
    ]) {
      await expect(withClientRecoverySeed(text, owner, consume)).rejects.toThrow();
    }
    expect(consume).not.toHaveBeenCalled();
  });
});
