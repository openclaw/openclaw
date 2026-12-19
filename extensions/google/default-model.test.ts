import type { OpenClawConfig } from "openclaw/plugin-sdk/provider-onboard";
import { describe, expect, it } from "vitest";
import { applyGoogleGeminiModelDefault, GOOGLE_GEMINI_DEFAULT_MODEL } from "./onboard.js";

describe("google default model", () => {
  it("moves an existing Google primary to Gemini 4 Carbon on setup re-run", () => {
    const applied = applyGoogleGeminiModelDefault({
      agents: { defaults: { model: { primary: "google/gemini-4-argon" } } },
    });

    expect(applied.changed).toBe(true);
    expect(applied.next.agents?.defaults?.model).toEqual({ primary: "google/gemini-4-carbon" });
  });

  it("no-ops when already on the target default", () => {
    const cfg = {
      agents: { defaults: { model: { primary: GOOGLE_GEMINI_DEFAULT_MODEL } } },
    } as OpenClawConfig;
    const applied = applyGoogleGeminiModelDefault(cfg);
    expect(applied.changed).toBe(false);
    expect(applied.next).toEqual(cfg);
  });
});
