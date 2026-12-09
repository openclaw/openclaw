// Exec approval result tests cover parsing gateway/node approval payloads and
// mapping denied metadata to safe user-facing copy.
import { describe, expect, it, vi } from "vitest";
import {
  formatExecDeniedUserMessage,
  isExecDeniedResultText,
  parseExecApprovalResultText,
} from "./exec-approval-result.js";

describe("parseExecApprovalResultText", () => {
  it.each(["", "Exec finished (gateway id=req-1, code 0)\n"])(
    "classifies %j without case-folding command output",
    (prefix) => {
      const body = "Mixed-case COMMAND output\n".repeat(1_000);
      const input = `${prefix}${body}`;
      const lowercase = vi.spyOn(String.prototype, "toLowerCase");
      let normalizedLengths: number[];
      try {
        const parsed = parseExecApprovalResultText(input);
        normalizedLengths = lowercase.mock.contexts.map((value) => String(value).length);
        expect(parsed.raw).toBe(input.trim());
        expect(parsed.kind).toBe(prefix ? "finished" : "other");
      } finally {
        lowercase.mockRestore();
      }
      expect(normalizedLengths.every((length) => length <= "Exec outcome unknown (".length)).toBe(
        true,
      );
    },
  );

  it.each([
    [
      "denied",
      "gateway id=req-1, approval-timeout (allowlist-miss)",
      ": ",
      "source ~/.zprofile && kubectl get pods",
    ],
    // The gateway emits colon-separated reasons, but nested metadata remains readable.
    [
      "denied",
      "gateway id=req-1, approval-timeout: allowlist-miss",
      ": ",
      "source ~/.zprofile && kubectl get pods",
    ],
    ["finished", "gateway id=req-1, note (nested), code 0", "\n", "all good"],
  ])("parses %s metadata %s", (kind, metadata, separator, body) => {
    const input = `Exec ${kind} (${metadata})${separator}${body}`;
    expect(parseExecApprovalResultText(input)).toEqual({
      kind,
      raw: input,
      metadata,
      body,
    });
  });

  it("parses completed results", () => {
    expect(parseExecApprovalResultText("Exec completed: done")).toEqual({
      kind: "completed",
      raw: "Exec completed: done",
      body: "done",
    });
  });

  it("returns other for unmatched payloads", () => {
    expect(parseExecApprovalResultText("some random text")).toEqual({
      kind: "other",
      raw: "some random text",
    });
  });

  it.each(["Exec denied (request-id=abc, denied): cmd", "Exec finished (status: ok)\nbody"])(
    "returns other when metadata is not gateway/node sourced (CWE-841 spoof guard): %s",
    (input) => {
      // Only gateway/node-sourced payloads get parsed as approval results; prose
      // that looks similar must not spoof command approval state.
      expect(parseExecApprovalResultText(input)).toEqual({
        kind: "other",
        raw: input,
      });
    },
  );
});

describe("isExecDeniedResultText", () => {
  it("matches denied payloads case-insensitively", () => {
    expect(
      isExecDeniedResultText("exec denied (gateway id=req-1, approval-timeout): uname -a"),
    ).toBe(true);
  });

  it("does not match non-denied payloads", () => {
    expect(isExecDeniedResultText("Exec finished (gateway id=req-1, code 0)")).toBe(false);
  });
});

describe("formatExecDeniedUserMessage", () => {
  it.each([
    [
      "Exec denied (gateway id=req-1, approval-timeout: allowlist-miss): uname -a",
      "Command did not run: approval timed out. To try again, request the command again and review the new approval prompt.",
    ],
    [
      "Exec denied (gateway id=req-1, user-denied): uname -a",
      "Command did not run: an operator declined this execution approval.",
    ],
    [
      "Exec denied (gateway id=req-1, allowlist-miss): uname -a",
      "Command did not run: it is not on the host's allowlist. Use an allowed command or ask the operator to check the host's exec approvals.",
    ],
    [
      "Exec denied (gateway id=req-1, participant-allowlist-miss): uname -a",
      "Command did not run: it is not on the allowlist, and a participant cannot request approval for it. Use an allowed command or ask the session creator to run it.",
    ],
    [
      "Exec denied (gateway id=req-1, approval-request-failed): uname -a",
      "Command did not run: the approval request failed. Check the connection to the approval client before requesting approval again.",
    ],
    [
      "Exec denied (gateway id=req-1, spawn-failed): echo ok",
      "Command did not run: the process could not be started. Check the executable and working directory on the execution host.",
    ],
    [
      "Exec denied (node=sample id=req-1, approval-timeout: policy-unavailable): echo ok",
      "Command did not run: approval timed out and the host policy could not be checked. Check the connection to the execution host before retrying.",
    ],
    [
      "Exec denied (gateway id=req-1, approval-timeout: execution-plan-miss): echo ok",
      "Command did not run: OpenClaw could not verify an execution plan for this command. Review the command and use a directly named executable if possible.",
    ],
    [
      "Exec denied (gateway id=req-1, SYSTEM_RUN_DENIED: approval script operand changed before execution): echo ok",
      "Command did not run: it no longer matches its approval. Review the current command and request a new approval.",
    ],
    [
      "Exec denied (node=sample id=req-1, approval-required): echo ok",
      "Command did not run: it needs approval. Ask the operator to review a new request for this command.",
    ],
    [
      "Exec denied (gateway id=req-1, approval-state-write-failed): echo ok",
      "Command did not run: OpenClaw could not save the approval. Ask the operator to check that the execution host can write its approval state.",
    ],
    [
      "Exec denied (gateway id=req-1, gateway-draining): echo ok",
      "Command did not run: the Gateway is shutting down. Wait until it is ready before retrying.",
    ],
    [
      "Exec denied (gateway id=req-1, run-aborted): echo ok",
      "Command did not run: the run ended before execution. Start a new request if you still need the command.",
    ],
    ["Exec denied (node=approval-timeout id=req-1, unavailable): echo ok", "Command did not run."],
  ] as const)("maps denied metadata to safe copy", (input, expected) => {
    expect(formatExecDeniedUserMessage(input)).toBe(expected);
  });

  it("returns null for non-denied payloads", () => {
    expect(formatExecDeniedUserMessage("Exec finished (gateway id=req-1, code 0)")).toBeNull();
  });
});
