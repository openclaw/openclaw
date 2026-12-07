import { describe, expect, it } from "vitest";
import { applyDeepgramListenQueryParams, resolveDeepgramAudioModel } from "./audio-query.js";

describe("Deepgram listen query model precedence", () => {
  it("keeps an explicitly pinned model ahead of provider query.model", () => {
    const model = resolveDeepgramAudioModel({
      model: "nova-3",
      defaultModel: "nova-3",
      query: { model: "nova-2", punctuate: true },
    });
    const url = new URL("https://api.example.com/v1/listen");
    applyDeepgramListenQueryParams(url.searchParams, {
      model,
      explicitModel: "nova-3",
      query: { model: "nova-2", punctuate: true },
    });

    expect(model).toBe("nova-3");
    expect(url.toString()).toBe("https://api.example.com/v1/listen?model=nova-3&punctuate=true");
  });

  it("uses provider query.model when no explicit model is provided", () => {
    const model = resolveDeepgramAudioModel({
      model: " ",
      defaultModel: "nova-3",
      query: { model: "nova-2", punctuate: true },
    });
    const url = new URL("https://api.example.com/v1/listen");
    applyDeepgramListenQueryParams(url.searchParams, {
      model,
      explicitModel: undefined,
      query: { model: "nova-2", punctuate: true },
    });

    expect(model).toBe("nova-2");
    expect(url.toString()).toBe("https://api.example.com/v1/listen?model=nova-2&punctuate=true");
  });

  it("falls back to defaultModel and preserves language and query ordering", () => {
    const model = resolveDeepgramAudioModel({
      model: " ",
      defaultModel: "nova-3",
      query: { punctuate: false, smart_format: true },
    });
    const url = new URL("https://api.example.com/v1/listen");
    applyDeepgramListenQueryParams(url.searchParams, {
      model,
      explicitModel: undefined,
      language: " en ",
      query: { punctuate: false, smart_format: true },
    });

    expect(model).toBe("nova-3");
    expect(url.toString()).toBe(
      "https://api.example.com/v1/listen?model=nova-3&language=en&punctuate=false&smart_format=true",
    );
  });
});
