import { describe, expect, it } from "vitest";
import {
  ProviderAuthFailure,
  readProviderAuthFailure,
} from "../../plugins/provider-auth-failure.js";
import { buildPreparedCliRunContext } from "../cli-runner.test-helpers.js";
import { FailoverError, hasModelFallbackStop } from "../failover-error.js";
import { isProviderAuthError } from "../model-auth-runtime-shared.js";
import { createCliExitFailoverError, resolveCliRunError } from "./exit-error.js";

const context: Pick<FailoverError, "provider" | "model" | "sessionId" | "lane"> = {
  provider: "anthropic",
  model: "claude-opus-5-5",
  sessionId: "session-1",
  lane: "run",
};

// Production wiring: the Anthropic backend's resumeAtArg is the option name
// (--resume-session-at), while the checkpoint uuid travels as the value the run
// actually sent. Claude Code names that uuid when the transcript lost it.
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

it.each(["auth", "billing", "rate_limit", "unknown"] as const)(
  "stops fallback for an opted-in native connection after %s failure",
  (reason) => {
    const prepared = buildPreparedCliRunContext({ provider: "claude-cli" });
    const ordinary = resolveCliRunError(new FailoverError("fixture failure", { reason }), prepared);
    expect(hasModelFallbackStop(ordinary)).toBe(false);
    prepared.preparedBackend.stopModelFallback = true;
    const message = "Third-party apps now draw from your extra usage, not your plan limits.";
    const stopped = resolveCliRunError(new FailoverError(message, { reason }), prepared);
    expect(hasModelFallbackStop(stopped)).toBe(true);
    expect(stopped).toMatchObject({ message });
  },
);

it("attributes a native sign-in failure for the settled Open Models recovery action", () => {
  const prepared = buildPreparedCliRunContext({ provider: "claude-cli" });
  prepared.preparedBackend.stopModelFallback = true;
  const failure = new ProviderAuthFailure("refresh_rejected");
  const error = resolveCliRunError(failure, prepared);
  expect(isProviderAuthError(error)).toBe(true);
  expect(error).toMatchObject({ provider: "claude-cli", cause: failure });
  expect(readProviderAuthFailure(error)).toBe(failure);
  expect(hasModelFallbackStop(error)).toBe(true);
});
