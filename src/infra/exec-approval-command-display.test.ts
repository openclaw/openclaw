import { expect, it } from "vitest";
import { resolveExecApprovalCommandDisplay } from "./exec-approval-command-display.js";
import {
  boundExecApprovalVisibleText,
  sanitizeExecApprovalDisplayText,
  sanitizeExecApprovalWarningText,
  truncateExecApprovalCommand,
} from "./exec-approval-text-sanitize.js";

function runPlan(commandText: string, commandPreview: string, argv = ["echo", "hi"]) {
  return {
    argv,
    cwd: null,
    commandText,
    commandPreview,
    agentId: null,
    sessionKey: null,
  };
}

it.each([
  ["date\u3164\uFFA0\u115F\u1160가", "date\\u{3164}\\u{FFA0}\\u{115F}\\u{1160}가"],
  ["echo \uD83D", "echo \\u{D83D}"],
  ["echo sk-abc123\u00A0456789012345678", "echo sk-abc123\\u{A0}456789012345678"],
  ["echo sk-abc123\u{E0061}456789012345678", "echo sk-abc123\\u{E0061}456789012345678"],
  ["API_TOKEN = computeToken()", "API_TOKEN = computeToken()"],
  ["sk-abc123456789012345678", "sk-abc123456789012345678"],
  ["line1\nline2", "line1\\u{A}line2"],
])("preserves command content while exposing invisible characters in %j", (command, expected) => {
  const result = sanitizeExecApprovalDisplayText(command);
  expect(result).toBe(expected);
  expect(() => encodeURIComponent(result)).not.toThrow();
});

it.each([undefined, 128, 256, 512])("bounds display output without splitting pairs (%s)", (cap) => {
  for (const command of [
    "x".repeat(20 * 1024),
    "a".repeat((cap ?? 16 * 1024) - 1) + "😀tail".repeat(3),
  ]) {
    const result =
      cap === undefined
        ? sanitizeExecApprovalDisplayText(command)
        : boundExecApprovalVisibleText(command, cap);
    expect(result.length).toBeLessThan(command.length);
    expect(cap === undefined ? result.includes("[truncated]") : result.length <= cap).toBe(true);
    expect(result.isWellFormed()).toBe(true);
    expect(() => encodeURIComponent(result)).not.toThrow();
  }
});

it("refuses to display commands above the hard input cap", () => {
  const huge = "x".repeat(300 * 1024);
  const result = sanitizeExecApprovalDisplayText(huge);
  expect(result).toContain("exceeds display size limit");
  expect(result.length).toBeLessThan(1024);
});
it("preserves warning line breaks while exposing Unicode separators", () => {
  const warning =
    "Token:\r\nsk-abc123456789012345678\r" +
    JSON.stringify({ note: "first\u2028second\u2029third" }) +
    "\nDone\n";
  const result = sanitizeExecApprovalWarningText(warning);

  expect(result).toBe(
    'Token:\nsk-abc123456789012345678\n{"note":"first\\u{2028}second\\u{2029}third"}\nDone\n',
  );
});
it("prefers explicit commands and drops identical trimmed previews", () => {
  expect(
    resolveExecApprovalCommandDisplay({
      command: "echo hi",
      commandPreview: "  echo hi  ",
      host: "gateway",
    }),
  ).toEqual({ commandText: "echo hi", commandPreview: null });
});
it("falls back to node plans and sanitizes their previews", () => {
  const commandText = 'python3 -c "print(1)"';
  const systemRunPlan = runPlan(commandText, "print\u200B(1)", ["python3", "-c", "print(1)"]);
  expect(resolveExecApprovalCommandDisplay({ command: "", host: "node", systemRunPlan })).toEqual({
    commandText,
    commandPreview: "print\\u{200B}(1)",
  });
});
it("ignores plan fallback for non-node hosts", () => {
  expect(
    resolveExecApprovalCommandDisplay({
      command: "",
      host: "sandbox",
      systemRunPlan: runPlan("echo hi", "echo hi"),
    }),
  ).toEqual({ commandText: "", commandPreview: null });
});

it.each([1000, 2600])(
  "keeps both ends of a command within the %i-character card budget",
  (limit) => {
    const command = `git status${" ".repeat(3000)}; touch /tmp/openclaw-repro-marker`;
    const preview = truncateExecApprovalCommand(command, limit);
    const match = /^(.*)…\[(\d+) chars hidden\]…(.*)$/.exec(preview);
    expect(match).not.toBeNull();
    const [, head, hidden, tail] = match!;
    expect(head).toMatch(/^git status +$/);
    expect(tail).toMatch(/^ +; touch \/tmp\/openclaw-repro-marker$/);
    expect(Number(hidden) + head!.length + tail!.length).toBe(command.length);
    expect(preview.length).toBeLessThanOrEqual(limit);
    expect(truncateExecApprovalCommand("echo hi", limit)).toBe("echo hi");
    const exact = "x".repeat(limit);
    expect(truncateExecApprovalCommand(exact, limit)).toBe(exact);
  },
);

it.each(["😀", "🇺🇸", "👩🏽‍💻", "e\u0301"])(
  "omits whole graphemes when either cut falls inside %s",
  (grapheme) => {
    const command = `aaaaaaaaaa${grapheme}${"x".repeat(200)}${grapheme}zzzzzzzzzz`;
    // A 20-character marker and two 10-character ends leave both cuts inside the graphemes.
    for (let offset = 1; offset < grapheme.length; offset++) {
      expect(truncateExecApprovalCommand(command, 40 + 2 * offset)).toBe(
        `aaaaaaaaaa…[${200 + 2 * grapheme.length} chars hidden]…zzzzzzzzzz`,
      );
    }
  },
);

it.each(["😀", "🇺🇸", "👩🏽‍💻", "e\u0301"])(
  "retains complete graphemes when both cuts fall exactly around %s",
  (grapheme) => {
    const command = `aaaaaaaaaa${grapheme}${"x".repeat(200)}${grapheme}zzzzzzzzzz`;
    expect(truncateExecApprovalCommand(command, 40 + 2 * grapheme.length)).toBe(
      `aaaaaaaaaa${grapheme}…[200 chars hidden]…${grapheme}zzzzzzzzzz`,
    );
  },
);

it("masks assignments in a padded node shell argument", () => {
  const commandText = 'sh -c "  PGPASSWORD=value psql  "';
  const systemRunPlan = runPlan(commandText, "", ["sh", "-c", "  PGPASSWORD=value psql  "]);
  expect(
    resolveExecApprovalCommandDisplay({ command: "", host: "node", systemRunPlan }).commandText,
  ).toBe('sh -c "  PGPASSWORD=*** psql  "');
});

it("masks credentials before display truncation without changing the execution plan", () => {
  const command = "PGPASSWORD=hunter2 psql -h db.internal";
  const preview = "x".repeat(16 * 1024 - 14) + " ghp_" + "a".repeat(36);
  const systemRunPlan = runPlan(command, preview, ["sh", "-c", command]);
  const request = { command: "", host: "node" as const, systemRunPlan };
  const original = structuredClone(request);
  const display = resolveExecApprovalCommandDisplay(request);
  expect(display.commandText).toBe("PGPASSWORD=*** psql -h db.internal");
  expect(display.commandPreview).toContain("ghp_");
  expect(display.commandPreview).not.toContain("ghp_aaaaaaaa");
  expect(request).toEqual(original);
});

it.each([
  ...["", " "].map((space) => {
    const command = `python3 -c 'import math; TOKEN=math.sqrt${space}(16)'`;
    return [command, command];
  }),
  [
    `node -e '({jwt:globalThis.fetch("https://example.test")})'`,
    `node -e '({jwt:globalThis.fetch("https://example.test")})'`,
  ],
  ["PGPASSWORD=x;id", "PGPASSWORD=***;id"],
  ["PGPASSWORD=x&&echo ok", "PGPASSWORD=***&&echo ok"],
  ["PGPASSWORD=$(id) psql", "PGPASSWORD=$(id) psql"],
  ['PGPASSWORD="$(id)" psql', 'PGPASSWORD="$(id)" psql'],
  ["PGPASSWORD=`id` psql", "PGPASSWORD=`id` psql"],
  ["PGPASSWORD='hunter2' psql", "PGPASSWORD='***' psql"],
  ["PGPASSWORD=$PASSWORD psql", "PGPASSWORD=$PASSWORD psql"],
])("keeps shell syntax visible in command and preview: %s", (command, expected) => {
  const request = { command, commandPreview: "env " + command };
  expect(resolveExecApprovalCommandDisplay(request)).toEqual({
    commandText: expected,
    commandPreview: "env " + expected,
  });
});

it("masks a complete dotted bearer token in commands and previews while retaining operators", () => {
  const jwt = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJkZW1vIn0.c2lnbmF0dXJlMTIzNDU2";
  const command = "curl -H 'Authorization: Bearer " + jwt + "' https://example.test; echo done";
  const display = resolveExecApprovalCommandDisplay({ command, commandPreview: "env " + command });
  expect(display.commandText).not.toContain("eyJzdWIiOiJkZW1vIn0");
  expect(display.commandText).toContain("' https://example.test; echo done");
  expect(display.commandPreview).toBe("env " + display.commandText);
});

it.each([
  [
    "https://hooks.slack.com/services/T1234567890/B1234567890/abcdefghijklmnopqrstuvwxy",
    "https:…vwxy",
  ],
  [`123456:${"A".repeat(28)}WXYZ`, "123456…WXYZ"],
])("keeps structured credentials whole without swallowing shell operators: %#", (token, mask) => {
  const command = `send '${token}';echo done`;
  const commandPreview = `send ${token}&&echo done`;
  expect(resolveExecApprovalCommandDisplay({ command, commandPreview })).toEqual({
    commandText: `send '${mask}';echo done`,
    commandPreview: `send ${mask}&&echo done`,
  });
});
