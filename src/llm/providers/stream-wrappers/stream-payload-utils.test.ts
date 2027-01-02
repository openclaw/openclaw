import { markModelPayloadObserver } from "@openclaw/ai/internal/model-request-body";
import type { StreamFn } from "openclaw/plugin-sdk/agent-core";
import { createAssistantMessageEventStream, type Model } from "openclaw/plugin-sdk/llm";
import { describe, expect, it } from "vitest";
import {
  markBeforeProviderRequestHook,
  settleBeforeProviderRequestPayload,
  streamWithPayloadPatch,
  streamWithPayloadPolicy,
  wrapProviderPayloadHook,
} from "./stream-payload-utils.js";

const model = {
  api: "openai-responses",
  provider: "synthetic",
  id: "test-model",
} as Model<"openai-responses">;

const SENSITIVE_PAYLOAD = { store: true, prompt_cache_key: "cached", messages: [] };

function invokePatch(underlying: StreamFn, options: Parameters<StreamFn>[2] = {}) {
  void streamWithPayloadPatch(underlying, model, { messages: [] }, options, (payload) => {
    delete payload.store;
    delete payload.prompt_cache_key;
  });
}

describe("streamWithPayloadPatch", () => {
  it("skips copy tracking when no provider reconciles replacements", async () => {
    const body = { messages: [], reasoning_effort: null };
    let result: unknown;
    await streamWithPayloadPolicy(
      (wireModel, _context, options) => {
        result = options?.onPayload?.(body, wireModel);
        return createAssistantMessageEventStream();
      },
      model,
      { messages: [] },
      { onPayload: () => ({ ...body, tool_choice: "required" }) },
      (payload) => {
        delete payload.tool_choice;
      },
      undefined,
      {
        observe: () => {
          throw new Error("unexpected history snapshot");
        },
      },
    );
    expect(await result).toEqual(body);
  });

  it.each([false, true])(
    "runs the baseline final policy when the callback has no selected result (tagged=%s)",
    async (tagged) => {
      const body = { replay: "prior reasoning", phase: "initial" };
      let replay: string | undefined;
      const callback = () => {
        replay = body.replay;
      };
      if (tagged) {
        markBeforeProviderRequestHook(callback, () => true);
      }
      const onPayload = markModelPayloadObserver(() => callback(), callback);
      let result: unknown;
      await streamWithPayloadPolicy(
        (wireModel, _context, options) => {
          result = options?.onPayload?.(body, wireModel);
          return createAssistantMessageEventStream();
        },
        model,
        { messages: [] },
        { onPayload },
        (payload) => {
          delete payload.replay;
          payload.phase = "baseline";
        },
        undefined,
        {
          prepareSession: (payload) => {
            payload.phase = "prepared";
          },
          reconcileSession: () => {
            throw new Error("no settled session selection");
          },
        },
      );
      expect(result).toBeUndefined();
      expect(replay).toBe(tagged ? "prior reasoning" : undefined);
      expect(body).toEqual({ phase: "baseline" });
    },
  );

  it.each(["undefined", "null", "same"] as const)(
    "respects payload replacement when a hook edits in place and returns %s",
    async (kind) => {
      for (const asynchronous of [false, true]) {
        for (const edit of ["valid", "invalid", "unrestricted"]) {
          const body = { field: "raw", extra: false };
          let result: unknown;
          await streamWithPayloadPatch(
            (wireModel, _context, options) => {
              result = options?.onPayload?.(body, wireModel);
              return createAssistantMessageEventStream();
            },
            model,
            { messages: [] },
            {
              onPayload: () => {
                expect(body.field).toBe("default");
                body.field = edit;
                body.extra = true;
                const value = { undefined, null: null, same: body }[kind];
                return asynchronous ? Promise.resolve(value) : value;
              },
            },
            (payload) => {
              payload.field = "default";
            },
            edit === "unrestricted"
              ? undefined
              : (payload, restore) => {
                  if (payload.field !== "valid") {
                    restore();
                  }
                },
          );
          expect(result instanceof Promise).toBe(asynchronous);
          const replacement = await result;
          const transmitted = replacement === undefined ? body : replacement;
          expect(transmitted).toEqual(
            kind === "null"
              ? null
              : {
                  field: edit === "invalid" ? "default" : edit,
                  extra: true,
                },
          );
        }
      }
    },
  );

  it.each(["in-place", "replacement", "async replacement"])("patches %s payloads", async (kind) => {
    const payload = { ...SENSITIVE_PAYLOAD, extra: false };
    let result: unknown;
    invokePatch(
      (_model, _context, options) => {
        result = options?.onPayload?.(payload, _model);
        return createAssistantMessageEventStream();
      },
      {
        onPayload: () => {
          if (kind === "in-place") {
            payload.extra = true;
          }
          const replacement = { ...SENSITIVE_PAYLOAD, extra: true };
          return kind === "in-place"
            ? undefined
            : kind === "replacement"
              ? replacement
              : Promise.resolve(replacement);
        },
      },
    );
    const replacement = await result;
    expect(replacement === undefined ? payload : replacement).toEqual({
      messages: [],
      extra: true,
    });
  });
});

describe("provider payload hook composition", () => {
  it("does not reuse an earlier session selection for a raw callback on the same payload", () => {
    const input = { phase: "initial" };
    const replacement = { phase: "replacement" };
    const calls: unknown[][] = [];
    let sessionRequest = true;
    const hook = wrapProviderPayloadHook(
      (payload) =>
        sessionRequest ? settleBeforeProviderRequestPayload(payload, replacement) : replacement,
      (...args) => {
        calls.push(args);
        return args[1];
      },
    );

    expect(hook(input, model)).toBe(replacement);
    sessionRequest = false;
    expect(hook(input, model)).toBe(replacement);
    expect(calls).toEqual([
      [input, replacement, model, true],
      [input, replacement, model],
    ]);
  });

  it.each(["undefined", "null", "same", "replacement"] as const)(
    "settles %s without changing caller return or phase order",
    async (kind) => {
      for (const asynchronous of [false, true]) {
        const payload = { phase: "initial" };
        const replacement = { phase: "replacement" };
        const expected = { undefined, null: null, same: payload, replacement }[kind];
        const phases: string[] = [];
        const hook = wrapProviderPayloadHook(
          (received, selectedModel) => {
            expect(received).toBe(payload);
            expect(selectedModel).toBe(model);
            phases.push(payload.phase);
            payload.phase = "caller";
            return asynchronous ? Promise.resolve(expected) : expected;
          },
          (received, result) => {
            expect(received).toBe(payload);
            phases.push(payload.phase);
            return result;
          },
          () => {
            payload.phase = "before";
          },
        );
        const result = hook(payload, model);
        expect(result instanceof Promise).toBe(asynchronous);
        expect(await result).toBe(expected);
        expect(phases).toEqual(["before", "caller"]);
      }
    },
  );
});
