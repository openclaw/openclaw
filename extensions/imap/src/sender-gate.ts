import { Resolver } from "node:dns/promises";
import { authenticate, type AuthenticateResult } from "mailauth";
import type { AddressObject, ParsedMail } from "mailparser";
import {
  meetsIdentifierAuthentication,
  type IdentifierAuthentication,
} from "openclaw/plugin-sdk/channel-ingress-runtime";
import { safeEqualSecret } from "openclaw/plugin-sdk/security-runtime";
import { filterStringEntries } from "openclaw/plugin-sdk/string-coerce-runtime";
import type { ImapAccountConfig } from "./config.js";

const AUTH_FRESHNESS_MS = 48 * 60 * 60 * 1_000;
const DNS_TIMEOUT_MS = 5_000;

type ImapAuthEvidence = {
  strength: IdentifierAuthentication;
  reason:
    | `dmarc-${Exclude<AuthenticateResult["dmarc"], false>["status"]["result"]}`
    | "dkim-unsigned-body"
    | "trusted-authserv-dmarc-pass"
    | "unverified-authentication"
    | "authentication-temperror";
};

function matchesImapSender(sender: string, entries: readonly string[]): boolean {
  const at = sender.lastIndexOf("@");
  if (at < 1) {
    return false;
  }
  const local = sender.slice(0, at);
  const domain = sender.slice(at + 1).toLowerCase();
  return entries.some((entry) => {
    if (entry.startsWith("@")) {
      return entry.slice(1).toLowerCase() === domain;
    }
    const entryAt = entry.lastIndexOf("@");
    return (
      entryAt > 0 &&
      entry.slice(0, entryAt) === local &&
      entry.slice(entryAt + 1).toLowerCase() === domain
    );
  });
}

// A domain URL parsing treats as structure rather than host spelling is compared as the
// raw lowercased text, the strict direction, instead of being normalized through URL.
const UNNORMALIZED_DOMAIN = /[/\\%?#@:\s]/u;

function mailboxDomainKey(domain: string): string {
  if (UNNORMALIZED_DOMAIN.test(domain)) {
    return domain.toLowerCase();
  }
  try {
    return new URL(`https://${domain}`).hostname.toLowerCase();
  } catch {
    return domain.toLowerCase();
  }
}

// An RFC 5322/6531 quoted local part whose content is a dot-atom, with or without
// the UTF-8 that RFC 6532 allows, names the same mailbox as its unquoted spelling.
// mailparser drops these optional quotes while mailauth keeps them, so both sides are
// compared without them. Quotes hiding anything a local part cannot carry unquoted
// (whitespace, "@", specials, control characters, escapes) stay as they are written.
const QUOTED_DOT_ATOM = /^"([^.\s"(),:;<@[\\\]\p{Cc}]+(?:\.[^.\s"(),:;<@[\\\]\p{Cc}]+)*)"$/u;

function unquotedLocalPart(local: string): string {
  return QUOTED_DOT_ATOM.exec(local)?.[1] ?? local;
}

function authenticatesSenderMailbox(result: AuthenticateResult, sender: string): boolean {
  const [mailbox] = result.dkim.headerFrom;
  if (mailbox === undefined || result.dkim.headerFrom.length !== 1) {
    return false;
  }
  const mailboxAt = mailbox.lastIndexOf("@");
  const senderAt = sender.lastIndexOf("@");
  // mailparser hands the allowlist a Unicode domain, mailauth keeps the header spelling,
  // so both are compared as their punycode A-label form
  return (
    mailboxAt > 0 &&
    senderAt > 0 &&
    unquotedLocalPart(mailbox.slice(0, mailboxAt)) ===
      unquotedLocalPart(sender.slice(0, senderAt)) &&
    mailboxDomainKey(mailbox.slice(mailboxAt + 1)) === mailboxDomainKey(sender.slice(senderAt + 1))
  );
}

function recipientAddresses(mail: ParsedMail): string[] {
  const to = mail.to ? (Array.isArray(mail.to) ? mail.to : [mail.to]) : [];
  const delivered = mail.headers.get("delivered-to");
  const deliveredValues =
    typeof delivered === "string" ? [delivered] : filterStringEntries(delivered);
  return [
    ...to.flatMap((address: AddressObject) => address.value.map((entry) => entry.address ?? "")),
    ...deliveredValues,
  ];
}

function constantTokenMatch(address: string, expected: string): boolean {
  const local = address.slice(0, address.lastIndexOf("@"));
  const plus = local.lastIndexOf("+");
  if (plus < 0) {
    return false;
  }
  return safeEqualSecret(local.slice(plus + 1), expected);
}

function matchingSenderToken(
  mail: ParsedMail,
  sender: string,
  account: ImapAccountConfig,
): boolean {
  return account.addressTokens.some(
    ({ token, senders }) =>
      matchesImapSender(sender, senders) &&
      recipientAddresses(mail).some((address) => constantTokenMatch(address, token)),
  );
}

type AuthenticationHeader = { authservId: string; dmarc?: string; spf?: string };

// Comments are CFWS, not tokens or result clauses. Preserve their boundary so
// removing one cannot join fragments into a trusted identifier or a method.
function normalizeImapAuthResults(value: string): string | undefined {
  let normalized = "";
  let depth = 0;
  let quoted = false;
  let escaped = false;
  for (const char of value.replace(/\r?\n[\t ]+/gu, " ")) {
    if (char === "\0" || char === "\r" || char === "\n") {
      return undefined;
    }
    if (escaped) {
      escaped = false;
      if (!depth) {
        normalized += "_";
      }
    } else if ((depth > 0 || quoted) && char === "\\") {
      escaped = true;
    } else if (depth > 0) {
      if (char === "(") {
        depth++;
      } else if (char === ")") {
        depth--;
      }
    } else if (char === '"') {
      quoted = !quoted;
      normalized += char;
    } else if (quoted) {
      // Quoted property values may contain semicolons, but never result clauses.
      normalized += "_";
    } else if (char === "(") {
      depth = 1;
      normalized += " ";
    } else if (char === ")" || char === "\\") {
      return undefined;
    } else {
      normalized += char;
    }
  }
  return depth || quoted || escaped ? undefined : normalized;
}

function parseImapAuthResults(value: string): AuthenticationHeader | undefined {
  const unfolded = normalizeImapAuthResults(value);
  if (unfolded === undefined) {
    return undefined;
  }
  const separator = unfolded.indexOf(";");
  if (separator < 1) {
    return undefined;
  }
  const authservId = unfolded
    .slice(0, separator)
    .trim()
    .replace(/\s+\d+$/u, "");
  if (!/^[A-Za-z0-9][A-Za-z0-9.-]*$/u.test(authservId)) {
    return undefined;
  }
  const methods = unfolded
    .slice(separator + 1)
    .split(";")
    .map((method) =>
      /^[\t ]*(dmarc|spf)[\t ]*=[\t ]*([a-z]+)(?=[\t ]*$|[\t ]+(?:reason|[a-z][a-z0-9_-]*[\t ]*\.[\t ]*[a-z][a-z0-9_-]*)[\t ]*=)/iu.exec(
        method,
      ),
    );
  const dmarc = methods
    .find((method) => method?.[1]?.toLowerCase() === "dmarc")?.[2]
    ?.toLowerCase();
  const spf = methods.find((method) => method?.[1]?.toLowerCase() === "spf")?.[2]?.toLowerCase();
  return { authservId, ...(dmarc ? { dmarc } : {}), ...(spf ? { spf } : {}) };
}

function authenticationHeaders(mail: ParsedMail): AuthenticationHeader[] {
  return mail.headerLines
    .filter(({ key }) => key.toLowerCase() === "authentication-results")
    .flatMap(({ line }) => {
      const colon = line.indexOf(":");
      const parsed = parseImapAuthResults(line.slice(colon + 1));
      return parsed ? [parsed] : [];
    });
}

function mapImapAuthStrength(
  result: AuthenticateResult | undefined,
  headers: readonly AuthenticationHeader[],
  account: ImapAccountConfig,
): ImapAuthEvidence & { transient: boolean } {
  const dmarc = result?.dmarc && result.dmarc.status.result;
  // mailauth omits alignment when no DMARC policy exists or its DNS lookup fails.
  if (result?.dmarc && result.dmarc.alignment?.dkim.underSized) {
    return { strength: "unverified", reason: "dkim-unsigned-body", transient: false };
  }
  if (dmarc === "pass") {
    return { strength: "verified", reason: "dmarc-pass", transient: false };
  }
  const trusted = headers.find(
    (header) =>
      header.dmarc === "pass" && account.senderAuth.trustedAuthservIds.includes(header.authservId),
  );
  if (trusted && account.senderAuth.acceptTrustedAuthservId) {
    return { strength: "asserted", reason: "trusted-authserv-dmarc-pass", transient: false };
  }
  // DMARC can fail when an aligned DKIM key lookup has a temporary DNS error.
  const transient =
    dmarc === "temperror" ||
    Boolean(result?.dkim.results.some((entry) => entry.status.result === "temperror"));
  return {
    strength: "unverified",
    reason:
      (result?.spf && result.spf.status.result === "pass") ||
      headers.some((header) => header.dmarc === "pass" || header.spf === "pass")
        ? "unverified-authentication"
        : transient
          ? "authentication-temperror"
          : `dmarc-${dmarc || "none"}`,
    transient,
  };
}

export async function evaluateImapSender(params: {
  mail: ParsedMail;
  raw: Buffer;
  internalDate: Date;
  account: ImapAccountConfig;
}) {
  const fromValues = params.mail.from?.value ?? [];
  const fromHeaders = params.mail.headerLines.filter(({ key }) => key.toLowerCase() === "from");
  if (fromHeaders.length !== 1 || fromValues.length !== 1 || !fromValues[0]?.address) {
    return { accepted: false as const, reason: "invalid-from" as const, transient: false as const };
  }
  const sender = fromValues[0].address;
  // Only the allowlist ignores local-part case; token and DKIM binding use the original sender.
  const senderKey = sender.toLowerCase();
  const at = senderKey.lastIndexOf("@");
  const domainEntry = senderKey.slice(at);
  if (
    at < 1 ||
    !params.account.allowedSenders.some((entry) =>
      entry.startsWith("@") ? entry === domainEntry : entry === senderKey,
    )
  ) {
    return {
      accepted: false as const,
      sender,
      reason: "sender-not-allowed" as const,
      transient: false as const,
    };
  }
  if (matchingSenderToken(params.mail, sender, params.account)) {
    return { accepted: true as const, sender, reason: "token" as const };
  }
  if (Date.now() - params.internalDate.getTime() > AUTH_FRESHNESS_MS) {
    return {
      accepted: false as const,
      sender,
      reason: "message-too-old" as const,
      transient: false as const,
    };
  }
  let result: AuthenticateResult | undefined;
  try {
    const resolver = new Resolver({ timeout: DNS_TIMEOUT_MS, tries: 1 });
    result = await authenticate(params.raw, {
      resolver: async (domain, type) =>
        type === "TXT" ? await resolver.resolveTxt(domain) : await resolver.resolve(domain),
      disableArc: true,
      disableBimi: true,
    });
  } catch {
    const fallback = mapImapAuthStrength(
      undefined,
      authenticationHeaders(params.mail),
      params.account,
    );
    if (
      fallback.strength === "asserted" &&
      meetsIdentifierAuthentication(fallback.strength, params.account.senderAuth.min)
    ) {
      return {
        accepted: true as const,
        sender,
        strength: fallback.strength,
        reason: fallback.reason,
      };
    }
    return {
      accepted: false as const,
      sender,
      strength: "unverified" as const,
      reason: "authentication-temperror" as const,
      transient: true as const,
    };
  }
  const evidence = mapImapAuthStrength(result, authenticationHeaders(params.mail), params.account);
  if (!meetsIdentifierAuthentication(evidence.strength, params.account.senderAuth.min)) {
    return { accepted: false as const, sender, ...evidence };
  }
  // The allowlist matched the mailbox mailparser read, DMARC aligned the one mailauth
  // read; only an exact single-mailbox match proves the allowlisted sender was signed.
  if (!authenticatesSenderMailbox(result, sender)) {
    return {
      accepted: false as const,
      sender,
      strength: evidence.strength,
      reason: "sender-mismatch" as const,
      transient: false as const,
    };
  }
  return { accepted: true as const, sender, strength: evidence.strength, reason: evidence.reason };
}
