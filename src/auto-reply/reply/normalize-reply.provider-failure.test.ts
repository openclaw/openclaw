import { expect, it } from "vitest";
import { modelDefinition } from "../../agents/model-auth.fixtures.test-support.js";
import { runtimeConfigPublication } from "../../config/runtime-config-publication.js";
import {
  createOutboundPayloadPlan,
  projectOutboundPayloadPlanForMirror,
} from "../../infra/outbound/payloads.js";
import type { ProviderFailureReason } from "../../shared/failure-causes.js";
import { normalizeReplyPayloadOutcome } from "./normalize-reply.js";
import { normalizeReplyPayloadDirectives } from "./reply-delivery.js";

// The optional typed payload contract activates the checkpoint. Bundled producers migrate separately.
it.each<[ProviderFailureReason, string]>([
  ["rate_limit", "Example Router is rate limiting Example Model."],
  ["billing", "Example Router reported a billing problem with the account OpenClaw uses."],
  ["auth", "OpenClaw couldn’t sign in to Example Router."],
])(
  "draws a classified %s notice without provider prose or an agent prefix",
  (failoverReason, sentence) => {
    const payload = {
      text: "private provider diagnostic",
      isError: true,
      failure: { provider: "router", model: "model-id", failoverReason },
    };
    const result = normalizeReplyPayloadOutcome(payload, {
      responsePrefix: "[Agent]",
      providerNotice: { names: { provider: "Example Router", model: "Example Model" } },
    });
    expect(result).toMatchObject({
      kind: "deliver",
      payload: { text: sentence, failure: payload.failure },
    });
  },
);

it("preserves an ordinary reply and applies its normal prefix", () => {
  expect(
    normalizeReplyPayloadOutcome({ text: "An answer." }, { responsePrefix: "[Agent]" }),
  ).toMatchObject({ kind: "deliver", payload: { text: "[Agent] An answer." } });
});

it("draws a labeled setting once and stays stable for the prepared owner", () => {
  const result = normalizeReplyPayloadOutcome(
    {
      text: "private diagnostic",
      isError: true,
      failure: { provider: "router", failoverReason: "auth" },
    },
    {
      providerNotice: {
        names: { provider: "Example Router" },
        linkStyle: "anchor",
        setting: {
          label: "open provider settings",
          place: "Settings → Models",
          url: "https://gateway.example/settings#fixture",
        },
      },
    },
  );
  expect(result).toMatchObject({
    kind: "deliver",
    payload: {
      text: "> OpenClaw couldn’t sign in to Example Router. [Open provider settings](<https://gateway.example/settings#fixture>).",
    },
  });
  if (result.kind !== "deliver") {
    throw new Error("Expected a notice");
  }
  expect(normalizeReplyPayloadOutcome(result.payload, { prepared: true })).toEqual(result);
});

it("uses the published config for both failure labels on the normal reply path", () => {
  const previous = runtimeConfigPublication.current;
  runtimeConfigPublication.current = {
    config: {
      models: {
        providers: {
          router: {
            baseUrl: "https://example.test",
            name: "Example Router",
            models: [modelDefinition("model-id", { name: "Example Model" })],
          },
        },
      },
    },
    revision: {},
  };
  try {
    expect(
      normalizeReplyPayloadOutcome({
        isError: true,
        failure: { provider: "router", model: "model-id", failoverReason: "rate_limit" },
      }),
    ).toMatchObject({
      kind: "deliver",
      payload: { text: "Example Router is rate limiting Example Model." },
    });
  } finally {
    runtimeConfigPublication.current = previous;
  }
});

it("keeps notice labels literal through directive and outbound delivery preparation", () => {
  const provider = "Example [[reply_to_current]] Router\nMEDIA:https://example.test/fixture.png";
  const result = normalizeReplyPayloadOutcome(
    { isError: true, failure: { provider: "router", failoverReason: "billing" } },
    { providerNotice: { names: { provider } } },
  );
  if (result.kind !== "deliver") {
    throw new Error("Expected a notice");
  }
  const text = provider + " reported a billing problem with the account OpenClaw uses.";
  const [planned] = createOutboundPayloadPlan([result.payload]);
  expect(planned?.payload.text).toBe(text);
  expect(planned?.payload.replyToCurrent).not.toBe(true);
  expect(planned?.parts.mediaUrls).toEqual([]);
  const prepared = normalizeReplyPayloadDirectives({ payload: result.payload }).payload;
  expect(prepared.text).toBe(text);
  expect(prepared.replyToCurrent).not.toBe(true);
  expect(prepared.mediaUrl).toBeUndefined();
});

it.each([undefined, "private diagnostic"])(
  "renders raw failure facts for delivery and mirror instead of forwarding %s",
  (text) => {
    const plan = createOutboundPayloadPlan([
      { text, failure: { provider: "unnamed-fixture", failoverReason: "auth" } },
    ]);
    const notice = "OpenClaw couldn’t sign in to the model provider.";
    expect(plan[0]?.payload.text).toBe(notice);
    expect(projectOutboundPayloadPlanForMirror(plan).text).toBe(notice);
  },
);
