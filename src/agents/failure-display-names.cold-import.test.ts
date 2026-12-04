import { expect, it, vi } from "vitest";
import { normalizeReplyPayloadOutcome } from "../auto-reply/reply/normalize-reply.js";

// mock-isolation: importing the ordinary reply path must not evaluate either control-plane owner.
vi.mock("../plugins/current-plugin-metadata-snapshot.js", () => {
  throw new Error("reply normalization cold-loaded plugin metadata");
});
// mock-isolation: even a classified failure reads names without initializing the catalog builder.
vi.mock("./model-catalog.js", () => {
  throw new Error("reply normalization cold-loaded the model catalog");
});

it("can name a provider on a cold failure without displaying a raw fallback id", () => {
  for (const [provider, name] of [
    ["OpenAI", "OpenAI"],
    ["MiXeD-Private-Route", "the model provider"],
  ] as const) {
    expect(
      normalizeReplyPayloadOutcome({
        isError: true,
        failure: { provider, model: "unknown-model", failoverReason: "auth" },
      }),
    ).toMatchObject({
      kind: "deliver",
      payload: { text: `OpenClaw couldn’t sign in to ${name}.` },
    });
  }
});
