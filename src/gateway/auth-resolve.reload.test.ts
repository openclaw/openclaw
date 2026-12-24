import { describe, expect, it } from "vitest";
import { setConfigResolutionFacts } from "../config/resolution-facts.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { resolveReloadAuthOverride } from "./auth-resolve.js";

const generated = "[redacted-startup]";
const configured = "[redacted-configured]";
const config = (token: string): OpenClawConfig => ({ gateway: { auth: { token } } });
const startup = {
  generated,
  mode: "token",
  runtime: config(generated),
  source: null,
  candidate: {},
} as const;

describe("generated Gateway auth reload overlay", () => {
  it("keeps the runtime fallback across unrelated edits and unresolved input", () => {
    const unresolved = config("[redacted-unresolved]");
    setConfigResolutionFacts(unresolved, new Set(["gateway.auth.token"]));
    for (const candidate of [{}, unresolved]) {
      expect(resolveReloadAuthOverride({ ...startup, candidate, source: unresolved })).toEqual({
        mode: "token",
        token: generated,
      });
    }
  });

  it("yields to a resolved save without restoring the fallback on removal", () => {
    const saved = config(configured);
    expect(resolveReloadAuthOverride({ ...startup, candidate: saved })).toBeUndefined();
    expect(resolveReloadAuthOverride({ ...startup, source: saved })).toBeUndefined();
    expect(resolveReloadAuthOverride({ ...startup, runtime: saved })).toBeUndefined();
    expect(resolveReloadAuthOverride({ ...startup, runtime: null })).toBeUndefined();
  });

  it("preserves explicit startup ownership and leaves configured modes alone", () => {
    const override = { token: "[redacted-override]" };
    expect(resolveReloadAuthOverride({ ...startup, generated: undefined, override })).toBe(
      override,
    );
    expect(resolveReloadAuthOverride({ ...startup, candidate: config(configured), override })).toBe(
      override,
    );
    expect(
      resolveReloadAuthOverride({
        ...startup,
        candidate: { gateway: { auth: { mode: "token" } } },
      }),
    ).toEqual({ token: generated });
  });
});
