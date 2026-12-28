import { Writable } from "node:stream";
import { describe, expect, it } from "vitest";
import { submitChildInput } from "../../process/supervisor/adapters/child-stdin.js";
import {
  type FailoverError,
  isTimeoutError,
  resolveModelFallbackError,
} from "../failover-error.js";
import { createCliExitFailoverError, resolveCliRunError } from "./exit-error.js";

const context: Pick<FailoverError, "provider" | "model" | "sessionId" | "lane"> = {
  provider: "anthropic",
  model: "claude-opus-5-5",
  sessionId: "session-1",
  lane: "run",
};

function markStdinFailure(cause: Error) {
  const stdin = new Writable({
    write() {
      throw cause;
    },
  });
  expect(() => submitChildInput(stdin, "prompt", () => {})).toThrow(cause);
}

describe("resolveCliRunError", () => {
  it("keeps a broken CLI pipe eligible for fallback without reporting an HTTP timeout", () => {
    const cause = Object.assign(new Error("write EPIPE"), { code: "EPIPE", syscall: "write" });
    markStdinFailure(cause);
    const error = resolveCliRunError(cause, context);

    expect(isTimeoutError(error)).toBe(false);
    expect(resolveModelFallbackError(error)).toMatchObject({
      kind: "failover",
      error: {
        ...context,
        reason: "unknown",
        code: "cli_input_closed",
        status: undefined,
        cause,
      },
    });
  });

  it("does not label a plugin transport socket write as closed child input", () => {
    const error = Object.assign(new Error("write EPIPE"), { code: "EPIPE", syscall: "write" });
    expect(resolveCliRunError(error, context)).not.toMatchObject({ code: "cli_input_closed" });
  });

  it("preserves an explicit timeout even when the CLI reports a broken pipe", () => {
    const error = Object.assign(new Error("write EPIPE"), { code: "EPIPE", status: 408 });
    markStdinFailure(error);
    expect(resolveCliRunError(error, context)).toMatchObject({ reason: "timeout", status: 408 });
  });
});

const RESUME_AT_ARG = "--resume-session-at";
const CHECKPOINT_UUID = "11111111-2222-3333-4444-555555555555";

function classifyExit(
  candidates: readonly string[],
  resume: { resumeAtArg?: string; resumeCheckpointId?: string },
) {
  return createCliExitFailoverError({
    context,
    candidates,
    retryEmptyFailure: false,
    ...resume,
  });
}

describe("createCliExitFailoverError resume rejection", () => {
  it("classifies Claude Code's missing-checkpoint rejection as an expired session", () => {
    const error = classifyExit([`No message found with message.uuid of: ${CHECKPOINT_UUID}`], {
      resumeAtArg: RESUME_AT_ARG,
      resumeCheckpointId: CHECKPOINT_UUID,
    });
    expect(error.reason).toBe("session_expired");
    expect(error.code).toBe("cli_resume_at_unsupported");
  });

  it("reads the rejected checkpoint out of the structured result record", () => {
    const record = JSON.stringify({
      type: "result",
      subtype: "error_during_execution",
      is_error: true,
      errors: [`No message found with message.uuid of: ${CHECKPOINT_UUID}`],
    });
    const error = classifyExit([record], {
      resumeAtArg: RESUME_AT_ARG,
      resumeCheckpointId: CHECKPOINT_UUID,
    });
    expect(error.reason).toBe("session_expired");
    expect(error.code).toBe("cli_resume_at_unsupported");
  });

  it("keeps classifying an unsupported resume option as an expired session", () => {
    const error = classifyExit(["error: unknown option '--resume-session-at'"], {
      resumeAtArg: RESUME_AT_ARG,
    });
    expect(error.reason).toBe("session_expired");
    expect(error.code).toBe("cli_resume_at_unsupported");
  });

  it("ignores a missing-checkpoint message that names a different checkpoint", () => {
    const error = classifyExit(
      ["No message found with message.uuid of: 99999999-8888-7777-6666-555555555555"],
      { resumeAtArg: RESUME_AT_ARG, resumeCheckpointId: CHECKPOINT_UUID },
    );
    expect(error.reason).toBe("unknown");
  });

  it("keeps unrelated unknown failures untouched", () => {
    const error = classifyExit(["something else went wrong"], {
      resumeAtArg: RESUME_AT_ARG,
      resumeCheckpointId: CHECKPOINT_UUID,
    });
    expect(error.reason).toBe("unknown");
  });
});

describe("createCliExitFailoverError Claude Code login", () => {
  it("classifies a Claude Code login that reached its time limit as an auth failure", () => {
    const error = createCliExitFailoverError({
      context: { ...context, provider: "claude-cli" },
      candidates: [
        "Failed to authenticate: this login reached its time limit and cannot be renewed. Run `claude auth login` to sign in again, or use `claude setup-token` and set CLAUDE_CODE_OAUTH_TOKEN for unattended jobs",
      ],
      retryEmptyFailure: false,
    });
    expect(error.reason).toBe("auth");
    expect(error.status).toBe(401);
  });
});
