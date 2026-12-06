// Gateway relay tests cover the operator's record of a realtime provider failure.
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
    phase: "connect" | "stream" | "create";
    opaque: boolean;
    error: Error;
  }) {
    let request: RealtimeVoiceBridgeCreateRequest | undefined;
    const provider: RealtimeVoiceProviderPlugin = {
      ...createIdleRelayProvider((input) => {
        request = input;
        if (params.phase === "create") {
          input.onError?.(params.error);
        }
        return makeRelayTransport({
          connect: vi.fn(async () => {
            if (params.phase === "connect") {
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
    if (params.phase === "create") {
      await expect(created).rejects.toThrow();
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

  // One row per path a provider failure takes: a rejected connect, an error on a ready
  // session, and an error raised while the bridge is still being created.
  it.each([
    ["connect", false],
    ["stream", true],
    ["create", true],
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
      // The identifiers are the operator's record; the client projection is unchanged.
      expect(JSON.stringify(events)).not.toContain("usage_check_failed");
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
