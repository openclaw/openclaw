import { describe, expect, it, vi } from "vitest";
import {
  bytesToHex,
  encodeKit,
  issueClientRecoveryKit,
  withClientRecoverySeed,
  type ClientRecoveryContext,
} from "../index.js";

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

describe("v2 client recovery kits", () => {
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
