import { simpleParser } from "mailparser";
import { describe, expect, it } from "vitest";
import { resolveImapConfig } from "./config.js";
import { evaluateImapSender } from "./sender-gate.js";

describe("IMAP sender allowlist", () => {
  it.each([
    ["alice@example.com", "Alice@example.com", "Alice@example.com", "token"],
    ["alice@example.com", "ALICE@EXAMPLE.COM", "ALICE@example.com", "token"],
    ["Alice.Smith@example.com", "alice.smith@example.com", "alice.smith@example.com", "token"],
    ["@EXAMPLE.COM", "ALICE@example.com", "ALICE@example.com", "token"],
    ["alice@example.com", "bob@example.com", "bob@example.com", "sender-not-allowed"],
    ["alice@example.com", "Alice@example.com", "alice@example.com", "message-too-old"],
  ])(
    "checks allowlist %s for %s with a token bound to %s",
    async (allowed, from, bound, reason) => {
      const account = resolveImapConfig({
        accounts: {
          inbox: {
            host: "imap.example.com",
            user: "reader@example.com",
            password: "test-password",
            agentId: "reader",
            allowedSenders: [allowed],
            addressTokens: [{ token: "test-token", senders: [bound] }],
          },
        },
      }).accounts.inbox;
      if (!account) {
        throw new Error("fixture account was not configured");
      }
      const raw = Buffer.from(`From: <${from}>\r\nTo: reader+test-token@example.com\r\n\r\nMail`);
      const mail = await simpleParser(raw);
      // An unmatched token falls through to freshness before any DNS can run.
      const verdict = await evaluateImapSender({
        account,
        mail,
        raw,
        internalDate: new Date(0),
      });
      expect(verdict).toMatchObject({ accepted: reason === "token", reason });
    },
  );
});
