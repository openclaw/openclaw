import { describe, expect, it, vi } from "vitest";
import type { RealtimeVoiceProviderPlugin } from "../../../plugins/types.js";
import type { RealtimeVoiceBridgeCreateRequest } from "../../../talk/provider-contexts.js";
import { useRelayFixtures } from "./fixture.test-support.js";
import {
  createIdleRelayProvider,
  createRelayEventRecorder,
  makeRelayTransport,
} from "./index.test-support.js";

const PRIVATE_MODEL = "gpt-live-test-private";

function providerError(providerFailure: Record<string, string>) {
  return Object.assign(new Error(`${PRIVATE_MODEL} sensitive-route sensitive-transcript`), {
    providerFailure,
  });
}

describe("realtime relay provider failure record", () => {
  const createRelay = useRelayFixtures();

  async function failRelay(params: {
    phase: "connect" | "stream" | "create" | "create-throw";
    opaque: boolean;
    error: Error;
    reported?: Error;
  }) {
    let request: RealtimeVoiceBridgeCreateRequest | undefined;
    const provider: RealtimeVoiceProviderPlugin = {
      ...createIdleRelayProvider((input) => {
        request = input;
        if (params.phase === "create") {
          input.onError?.(params.error);
        }
        if (params.phase === "create-throw") {
          if (params.reported) {
            input.onError?.(params.reported);
          }
          throw params.error;
        }
        return makeRelayTransport({
          connect: vi.fn(async () => {
            if (params.phase === "connect") {
              if (params.reported) {
                input.onError?.(params.reported);
              }
              throw params.error;
            }
          }),
        });
      }),
      id: "openai",
      ...(params.opaque
        ? {
            [Symbol.for("openclaw.internal.realtime-voice-provider.v1")]: {
              isBrowserSessionConfigured: () => true,
              projectPublicProjection: ({ config }: { config: Record<string, unknown> }) => {
                const { model: _model, ...publicConfig } = config;
                return { config: publicConfig };
              },
            },
          }
        : {}),
    };
    const { events, context, warn } = createRelayEventRecorder();
    const model = params.opaque ? PRIVATE_MODEL : "gpt-realtime-test-public";
    const created = createRelay({ context, provider, providerConfig: { model }, model });
    if (params.phase === "create" || params.phase === "create-throw") {
      await expect(created).rejects.toThrow("Realtime provider error");
    } else {
      await created;
      await Promise.resolve();
    }
    if (params.phase === "stream") {
      request?.onReady?.();
      request?.onError?.(params.error);
    }
    return { events, warn };
  }

  it.each([
    ["connect", false],
    ["stream", true],
    ["create", true],
    ["create-throw", true],
  ] as const)(
    "records a %s failure by its provider identifiers, never its message (opaque=%s)",
    async (phase, opaque) => {
      const { events, warn } = await failRelay({
        phase,
        opaque,
        error: providerError({ type: "service_unavailable_error", code: "usage_check_failed" }),
      });

      expect(warn.mock.calls).toEqual([
        [
          `talk relay: realtime provider failed (provider=openai, phase=${
            phase === "stream" ? "stream" : "connect"
          }, category=unclassified, type=service_unavailable_error, code=usage_check_failed)`,
        ],
      ]);
      expect(JSON.stringify(events)).not.toContain("usage_check_failed");
    },
  );

  it.each([
    ["provider", "the provider reported without identifiers", providerError({})],
    [
      "session",
      "nobody attributed",
      new Error(`${PRIVATE_MODEL} There is no active run to steer.`),
    ],
  ])("names the %s for a failure that %s", async (source, _case, error) => {
    const { warn } = await failRelay({ phase: "stream", opaque: true, error });

    expect(warn.mock.calls).toEqual([
      [
        `talk relay: realtime ${source} failed (provider=openai, phase=stream, category=unclassified)`,
      ],
    ]);
  });

  it.each(["connect", "create-throw"] as const)(
    "records one %s failure once when the provider also reports the same Error",
    async (phase) => {
      const error = providerError({ type: "invalid_request_error", code: "model_not_found" });
      const { warn } = await failRelay({ phase, opaque: true, error, reported: error });

      expect(warn).toHaveBeenCalledOnce();
    },
  );

  it.each(["connect", "create-throw"] as const)(
    "records two different Errors of a %s failure separately",
    async (phase) => {
      const { warn } = await failRelay({
        phase,
        opaque: true,
        error: providerError({ type: "server_error" }),
        reported: providerError({ type: "invalid_request_error", code: "model_not_found" }),
      });

      expect(warn.mock.calls.map(([line]) => /type=.*(?=\))/.exec(line)?.[0])).toEqual([
        "type=invalid_request_error, code=model_not_found",
        "type=server_error",
      ]);
    },
  );

  it("records the failure category and drops identifiers that are not short tokens", async () => {
    const { warn } = await failRelay({
      phase: "stream",
      opaque: true,
      error: Object.assign(
        providerError({ type: "invalid_request_error", code: `rejected ${PRIVATE_MODEL}` }),
        { status: 401 },
      ),
    });

    expect(warn.mock.calls).toEqual([
      [
        "talk relay: realtime provider failed (provider=openai, phase=stream, category=auth, type=invalid_request_error)",
      ],
    ]);
  });
});
