import { describe, expect, it } from "vitest";
import {
  FORWARD_QUOTE_MAX_CHARS,
  buildForwardedMessage,
  filterForwardCandidates,
  forwardCandidates,
  forwardableText,
} from "./message-forward.ts";

const SENT_AT = Date.parse("2026-12-10T06:30:00.000Z");

describe("forward candidates", () => {
  it("drops the current session, blanks, and duplicates", () => {
    const rows = [
      { key: "agent:main:main", label: "Main" },
      { key: "agent:research:report", label: "Report" },
      { key: "  ", label: "blank" },
      { key: "agent:research:report", label: "Report again" },
      { key: "agent:ops:oncall", label: "  " },
    ];
    const candidates = forwardCandidates(rows, "agent:main:main");
    expect(candidates).toEqual([
      { key: "agent:research:report", label: "Report", updatedAt: null },
      { key: "agent:ops:oncall", label: "agent:ops:oncall", updatedAt: null },
    ]);
  });

  it("keeps the row timestamp when the gateway supplies one", () => {
    const [candidate] = forwardCandidates(
      [{ key: "agent:ops:oncall", label: "On call", updatedAt: 1_700_000_000_000 }],
      "agent:main:main",
    );
    expect(candidate.updatedAt).toBe(1_700_000_000_000);
  });

  it("filters by label or key, case-insensitively", () => {
    const candidates = forwardCandidates(
      [
        { key: "agent:research:report", label: "Quarterly report" },
        { key: "agent:ops:oncall", label: "On call" },
      ],
      "agent:main:main",
    );
    expect(filterForwardCandidates(candidates, "REPORT").map((c) => c.key)).toEqual([
      "agent:research:report",
    ]);
    expect(filterForwardCandidates(candidates, "ops:").map((c) => c.key)).toEqual([
      "agent:ops:oncall",
    ]);
    expect(filterForwardCandidates(candidates, "   ")).toHaveLength(2);
    expect(filterForwardCandidates(candidates, "nothing")).toHaveLength(0);
  });
});

describe("forwarded message body", () => {
  it("attributes the source session, time, and message id", () => {
    const body = buildForwardedMessage({
      source: {
        sessionKey: "agent:research:report",
        sessionLabel: "Quarterly report",
        messageId: "msg-42",
        messageText: "Revenue is up 12%.",
        sentAt: SENT_AT,
      },
    });
    expect(body).toContain("_Forwarded from Quarterly report (2026-12-10 06:30, message msg-42)_");
    expect(body).toContain("> Revenue is up 12%.");
  });

  it("falls back to the session key when no label is known", () => {
    const body = buildForwardedMessage({
      source: {
        sessionKey: "agent:research:report",
        messageText: "hi",
        sentAt: SENT_AT,
      },
    });
    expect(body).toContain("_Forwarded from agent:research:report (");
  });

  it("quotes every line and keeps blank lines inside the quote", () => {
    const body = buildForwardedMessage({
      source: {
        sessionKey: "agent:main:chat",
        messageText: "first\n\nsecond",
        sentAt: SENT_AT,
      },
    });
    expect(body).toContain("> first\n>\n> second");
  });

  it("caps very long messages", () => {
    const body = buildForwardedMessage({
      source: {
        sessionKey: "agent:main:chat",
        messageText: "z".repeat(FORWARD_QUOTE_MAX_CHARS + 500),
        sentAt: SENT_AT,
      },
    });
    expect(body).toContain("…");
    expect(body.length).toBeLessThan(FORWARD_QUOTE_MAX_CHARS + 500);
  });

  it("appends an optional note after the quote", () => {
    const body = buildForwardedMessage({
      source: { sessionKey: "agent:main:chat", messageText: "ship it", sentAt: SENT_AT },
      note: "  please review before Thursday ",
    });
    expect(body.endsWith("please review before Thursday")).toBe(true);

    const withoutNote = buildForwardedMessage({
      source: { sessionKey: "agent:main:chat", messageText: "ship it", sentAt: SENT_AT },
      note: "   ",
    });
    expect(withoutNote.trimEnd().endsWith("> ship it")).toBe(true);
  });

  it("reports blank messages as not forwardable", () => {
    expect(forwardableText("   \n ")).toBe("");
  });
});
