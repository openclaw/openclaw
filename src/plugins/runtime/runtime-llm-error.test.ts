import { describe, expect, it } from "vitest";
import { PreparedModelRuntimeOwnerNotPublishedError } from "../../agents/prepared-model-runtime-admission-errors.js";
import { createLlmCompleteError, getLlmRuntimeLifecycleFailureKind } from "./runtime-llm-error.js";

it("labels blocked runtime admission without exposing diagnostic text or trusting Error.name", () => {
  const refusal = new PreparedModelRuntimeOwnerNotPublishedError("private fixture detail", {
    admissionBlocked: true,
  });
  expect(refusal.name).toBe("Error");
  expect(getLlmRuntimeLifecycleFailureKind(refusal)).toBe("runtime-admission-blocked");
  refusal.name = "untrusted fixture label";
  expect(getLlmRuntimeLifecycleFailureKind(refusal)).toBe("runtime-admission-blocked");
  expect(
    getLlmRuntimeLifecycleFailureKind(new PreparedModelRuntimeOwnerNotPublishedError()),
  ).toBeUndefined();
});

describe("createLlmCompleteError", () => {
  it("creates a plain Error with the stable completion error fields and cause", () => {
    const cause = new Error("provider failed");
    const error = createLlmCompleteError("LLM_COMPLETION_FAILED", "Completion failed.", cause);

    expect(Object.getPrototypeOf(error)).toBe(Error.prototype);
    expect(error).toMatchObject({
      name: "LlmCompleteError",
      code: "LLM_COMPLETION_FAILED",
      message: "Completion failed.",
      cause,
    });
    expect(error.cause).toBe(cause);
  });

  it("omits the cause property when no cause is supplied", () => {
    const error = createLlmCompleteError("LLM_COMPLETION_ABORTED", "Completion aborted.");

    expect(Object.hasOwn(error, "cause")).toBe(false);
  });
});
