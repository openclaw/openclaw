import { describe, expect, it } from "vitest";
import { whatsappCommandPolicy } from "./command-policy.js";
import {
  isWhatsAppGroupJid,
  isWhatsAppNewsletterJid,
  looksLikeWhatsAppTargetId,
  isWhatsAppUserTarget,
  normalizeWhatsAppAllowFromEntries,
  normalizeWhatsAppMessagingTarget,
  normalizeWhatsAppTarget,
} from "./normalize-target.js";
import { resolveWhatsAppOutboundTarget } from "./resolve-outbound-target.js";

describe("normalizeWhatsAppTarget", () => {
  it("preserves group JIDs", () => {
    expect(normalizeWhatsAppTarget("120363401234567890@g.us")).toBe("120363401234567890@g.us");
    expect(normalizeWhatsAppTarget("123456789-987654321@g.us")).toBe("123456789-987654321@g.us");
    expect(normalizeWhatsAppTarget("whatsapp:120363401234567890@g.us")).toBe(
      "120363401234567890@g.us",
    );
    expect(normalizeWhatsAppTarget("group:120363401234567890@g.us")).toBe(
      "120363401234567890@g.us",
    );
    expect(normalizeWhatsAppTarget("whatsapp:group:120363401234567890@g.us")).toBe(
      "120363401234567890@g.us",
    );
    expect(normalizeWhatsAppTarget(" WhatsApp:Group:123456789-987654321@G.US ")).toBe(
      "123456789-987654321@g.us",
    );
  });

  it("preserves newsletter JIDs", () => {
    expect(normalizeWhatsAppTarget("120363401234567890@newsletter")).toBe(
      "120363401234567890@newsletter",
    );
    expect(normalizeWhatsAppTarget("WhatsApp:120363401234567890@NEWSLETTER")).toBe(
      "120363401234567890@newsletter",
    );
  });

  it("matches both Brazilian mobile forms without treating a LID as a phone", () => {
    const ids = whatsappCommandPolicy.resolveOwnerSenderIds!;
    const mobile = ["+551187654321", "+5511987654321"];
    for (const value of [...mobile, "5511987654321@s.whatsapp.net"]) {
      expect(ids(value)).toEqual(mobile);
    }
    expect(ids("5511987654321@lid")).toEqual(["5511987654321@lid"]);
    expect(ids("+551132165432")).toEqual(["+551132165432"]);
  });

  it("normalizes direct JIDs to E.164", () => {
    expect(normalizeWhatsAppTarget("1555123@s.whatsapp.net")).toBe("+1555123");
  });

  it("normalizes user JIDs with device suffix to E.164", () => {
    expect(normalizeWhatsAppTarget("41796666864:0@s.whatsapp.net")).toBe("+41796666864");
    expect(normalizeWhatsAppTarget("1234567890:123@s.whatsapp.net")).toBe("+1234567890");
    expect(normalizeWhatsAppTarget("41796666864@s.whatsapp.net")).toBe("+41796666864");
  });

  it("preserves LID JIDs instead of coercing them to E.164", () => {
    expect(normalizeWhatsAppTarget("123456789@lid")).toBe("123456789@lid");
    expect(normalizeWhatsAppTarget("123456789@LID")).toBe("123456789@lid");
    expect(normalizeWhatsAppTarget("whatsapp:123456789@LID")).toBe("123456789@lid");
  });

  it("rejects invalid targets", () => {
    expect(normalizeWhatsAppTarget("wat")).toBeNull();
    expect(normalizeWhatsAppTarget("whatsapp:")).toBeNull();
    expect(normalizeWhatsAppTarget("@g.us")).toBeNull();
    expect(normalizeWhatsAppTarget("whatsapp:group:@g.us")).toBeNull();
    expect(normalizeWhatsAppTarget("group:+15551234567")).toBeNull();
    expect(normalizeWhatsAppTarget("group:abc@g.us")).toBeNull();
    expect(normalizeWhatsAppTarget("group:120363401234567890@newsletter")).toBeNull();
    expect(normalizeWhatsAppTarget("abc@s.whatsapp.net")).toBeNull();
    expect(normalizeWhatsAppTarget("abc@newsletter")).toBeNull();
  });

  it("rejects non-WhatsApp provider-prefixed phone-like targets", () => {
    expect(normalizeWhatsAppTarget("telegram:1234567890")).toBeNull();
    expect(normalizeWhatsAppTarget("tg:1234567890")).toBeNull();
    expect(normalizeWhatsAppTarget("sms:+15551234567")).toBeNull();
    expect(looksLikeWhatsAppTargetId("telegram:1234567890")).toBe(false);
  });

  it("handles repeated prefixes", () => {
    expect(normalizeWhatsAppTarget("whatsapp:whatsapp:+1555")).toBe("+1555");
    expect(normalizeWhatsAppTarget("group:group:120@g.us")).toBeNull();
  });
});

describe("isWhatsAppUserTarget", () => {
  it("detects user JIDs with various formats", () => {
    expect(isWhatsAppUserTarget("41796666864:0@s.whatsapp.net")).toBe(true);
    expect(isWhatsAppUserTarget("1234567890@s.whatsapp.net")).toBe(true);
    expect(isWhatsAppUserTarget("123456789@lid")).toBe(true);
    expect(isWhatsAppUserTarget("123456789@LID")).toBe(true);
    expect(isWhatsAppUserTarget("123@lid:0")).toBe(false);
    expect(isWhatsAppUserTarget("abc@s.whatsapp.net")).toBe(false);
    expect(isWhatsAppUserTarget("123456789-987654321@g.us")).toBe(false);
    expect(isWhatsAppUserTarget("+1555123")).toBe(false);
  });
});

describe("isWhatsAppNewsletterJid", () => {
  it("detects newsletter JIDs with or without prefixes", () => {
    expect(isWhatsAppNewsletterJid("120363401234567890@newsletter")).toBe(true);
    expect(isWhatsAppNewsletterJid("whatsapp:120363401234567890@newsletter")).toBe(true);
    expect(isWhatsAppNewsletterJid("120363401234567890@NEWSLETTER")).toBe(true);
    expect(isWhatsAppNewsletterJid("abc@newsletter")).toBe(false);
    expect(isWhatsAppNewsletterJid("120363401234567890@g.us")).toBe(false);
    expect(isWhatsAppNewsletterJid("+1555123")).toBe(false);
  });
});

describe("isWhatsAppGroupJid", () => {
  it("detects group JIDs with or without prefixes", () => {
    expect(isWhatsAppGroupJid("120363401234567890@g.us")).toBe(true);
    expect(isWhatsAppGroupJid("123456789-987654321@g.us")).toBe(true);
    expect(isWhatsAppGroupJid("whatsapp:120363401234567890@g.us")).toBe(true);
    expect(isWhatsAppGroupJid("whatsapp:group:120363401234567890@g.us")).toBe(true);
    expect(isWhatsAppGroupJid("x@g.us")).toBe(false);
    expect(isWhatsAppGroupJid("@g.us")).toBe(false);
    expect(isWhatsAppGroupJid("120@g.usx")).toBe(false);
    expect(isWhatsAppGroupJid("+1555123")).toBe(false);
  });
});

describe("normalizeWhatsAppMessagingTarget", () => {
  it("normalizes blank inputs to undefined", () => {
    expect(normalizeWhatsAppMessagingTarget("   ")).toBeUndefined();
  });
});

describe("normalizeWhatsAppAllowFromEntries", () => {
  it("normalizes prefixed numbers and preserves the wildcard", () => {
    expect(
      normalizeWhatsAppAllowFromEntries([" whatsapp:+49123 ", "*", "49124@s.whatsapp.net"]),
    ).toEqual(["49123", "*", "49124"]);
  });

  it("deduplicates entries after WhatsApp target normalization", () => {
    expect(
      normalizeWhatsAppAllowFromEntries([
        " +1 (555) 123-4567 ",
        "15551234567@s.whatsapp.net",
        15551234567,
        " ",
        "invalid",
      ]),
    ).toEqual(["15551234567"]);
  });
  it("preserves LID entries without stripping them to phone digits", () => {
    expect(
      normalizeWhatsAppAllowFromEntries(["123456789@LID", "whatsapp:123456789@lid", "*"]),
    ).toEqual(["123456789@lid", "*"]);
  });
});

describe("looksLikeWhatsAppTargetId", () => {
  it("detects common WhatsApp target forms", () => {
    expect(looksLikeWhatsAppTargetId("whatsapp:+15555550123")).toBe(true);
    expect(looksLikeWhatsAppTargetId("15555550123@c.us")).toBe(true);
    expect(looksLikeWhatsAppTargetId("120363401234567890@newsletter")).toBe(true);
    expect(looksLikeWhatsAppTargetId("whatsapp:group:120363401234567890@g.us")).toBe(true);
    expect(looksLikeWhatsAppTargetId("123456789@lid")).toBe(true);
    expect(looksLikeWhatsAppTargetId("+15555550123")).toBe(true);
    expect(looksLikeWhatsAppTargetId("")).toBe(false);
  });
});

describe("resolveWhatsAppOutboundTarget", () => {
  it("accepts group-prefixed WhatsApp group JIDs", () => {
    expect(
      resolveWhatsAppOutboundTarget({
        to: "whatsapp:group:120363401234567890@g.us",
        allowFrom: undefined,
        mode: "explicit",
      }),
    ).toEqual({ ok: true, to: "120363401234567890@g.us" });
  });

  it("preserves LID targets for outbound resolution", () => {
    expect(
      resolveWhatsAppOutboundTarget({
        to: "whatsapp:123456789@LID",
        allowFrom: undefined,
        mode: "explicit",
      }),
    ).toEqual({ ok: true, to: "123456789@lid" });
    expect(
      resolveWhatsAppOutboundTarget({
        to: "123456789@lid",
        allowFrom: ["123456789@LID"],
        mode: "explicit",
      }),
    ).toEqual({ ok: true, to: "123456789@lid" });
  });
});
