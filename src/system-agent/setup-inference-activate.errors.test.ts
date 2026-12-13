import assert from "node:assert/strict";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PreparedModelRuntimePublicationSupersededError } from "../agents/prepared-model-runtime.errors.js";
import { WizardNavigationError } from "../wizard/prompts.js";
import { fixture } from "./setup-inference-activate.test-support.js";
import {
  SetupInferenceActivationIndeterminateError,
  SetupInferenceActivationUnavailableError,
} from "./setup-inference-core.js";
import { resetSetupInferenceState } from "./setup-inference-state.test-support.js";
import * as activationTransition from "./setup-inference-transition.js";

afterEach(resetSetupInferenceState);

describe("setup activation error boundaries", () => {
  // Both entry points share redaction; the initial path also maps typed failures to results.
  it.each([
    ["initial", "wizard navigation", () => new WizardNavigationError("back"), null, true],
    [
      "initial",
      "unavailable",
      () => new SetupInferenceActivationUnavailableError(),
      "unavailable",
      false,
    ],
    [
      "initial",
      "indeterminate",
      () => new SetupInferenceActivationIndeterminateError(),
      null,
      false,
    ],
    ["deferred", "unknown", () => new Error(), null, false],
  ] as const)(
    "%s boundary preserves %s without exposing submitted secrets",
    async (phase, _name, create, status, abort) => {
      const setup = await fixture({ authMethod: "api_key" });
      const controller = new AbortController();
      const submitted = "opaque-submitted-setup-secret";
      const payload = `activation failed: ${submitted}; {"access_token":"structured-setup-secret"}`;
      const fault = Object.assign(create(), {
        message: payload,
        cause: new Error(payload),
        stack: payload,
      });
      const fail = async (): Promise<never> => {
        if (abort) {
          controller.abort();
        }
        throw fault;
      };
      let complete: (() => Promise<boolean>) | undefined;
      const transition = vi
        .spyOn(activationTransition, "commitSetupInferenceActivation")
        .mockImplementation(async (params) => {
          if (phase === "initial") {
            return await fail();
          }
          assert(params.deferCompletion);
          params.deferCompletion(fail);
          return params.config;
        });
      const activation = setup.activate("api-key", true, {
        apiKey: submitted,
        signal: controller.signal,
        onActivationCompletion:
          phase === "deferred"
            ? (completion) => {
                complete = completion;
              }
            : undefined,
      });
      let operation: Promise<unknown> = activation;
      if (phase === "deferred") {
        expect(await activation).toMatchObject({ ok: true });
        assert(complete);
        operation = complete();
      }
      if (phase === "initial" && status) {
        const result = await operation;
        expect(result).toMatchObject({ ok: false, status });
        expect(JSON.stringify(result)).not.toContain(submitted);
        expect(JSON.stringify(result)).not.toContain("structured-setup-secret");
      } else {
        const safe = await operation.catch((error: unknown) => error);
        expect(safe, JSON.stringify(safe)).toBeInstanceOf(fault.constructor);
        assert(safe instanceof Error);
        expect(safe).not.toBe(fault);
        expect(safe.cause).toBeUndefined();
        expect(`${safe.message}\n${safe.stack}`).not.toContain(submitted);
        expect(`${safe.message}\n${safe.stack}`).not.toContain("structured-setup-secret");
        if (fault instanceof WizardNavigationError) {
          expect(safe).toMatchObject({ direction: "back" });
        }
      }
      expect(transition).toHaveBeenCalledOnce();
    },
  );

  it("re-prepares the verification probe when its publication is superseded", async () => {
    const setup = await fixture({ authMethod: "api_key" });
    setup.run.mockRejectedValueOnce(
      new PreparedModelRuntimePublicationSupersededError(
        `prepared model runtime publication was superseded for ${setup.agentDir}`,
      ),
    );
    const result = await setup.activate("api-key", true, { apiKey: "synthetic-retry-key" });
    expect(result, result.ok ? undefined : result.error).toMatchObject({ ok: true });
    expect(setup.run).toHaveBeenCalledTimes(2);
  });

  it("reports the actionable state when supersession escapes the probe", async () => {
    const setup = await fixture({ authMethod: "api_key" });
    vi.spyOn(activationTransition, "commitSetupInferenceActivation").mockImplementation(
      async () => {
        throw new PreparedModelRuntimePublicationSupersededError(
          `prepared model runtime publication was superseded for ${setup.agentDir}`,
        );
      },
    );
    const result = await setup.activate("api-key", true, { apiKey: "synthetic-superseded-key" });
    expect(result).toMatchObject({
      ok: false,
      status: "unavailable",
      error: "Setup was interrupted by a configuration change. Check again to retry.",
    });
    expect(JSON.stringify(result)).not.toContain("prepared model runtime publication");
    expect(JSON.stringify(result)).not.toContain(setup.agentDir);
  });
});
