import { expect, it, vi } from "vitest";
import { compileSafeRegex } from "../security/safe-regex.js";
import { applyLoggingConfig, resetLogger } from "./logger.js";
import * as patternRuntime from "./redact-pattern-runtime.js";
import { getDefaultRedactPatterns, redactSecrets, redactSensitiveText } from "./redact.js";

it("reuses matchers across distinct structured and text diagnostic values", () => {
  const redact = (index: number) => {
    const secret = `fixtureonlyvalue${index.toString().padStart(4, "0")}`;
    return {
      structured: redactSecrets({ content: [{ type: "text", text: `ghp_${secret}` }] }),
      diagnostic: redactSensitiveText(`API_TOKEN=${secret}\npass: ${secret}`, { mode: "tools" }),
    };
  };
  redact(0);
  let constructed = 0;
  vi.stubGlobal(
    "RegExp",
    new Proxy(RegExp, {
      construct(target, args) {
        constructed++;
        return Reflect.construct(target, args);
      },
    }),
  );
  try {
    for (let index = 0; index < 500; index++) {
      const suffix = index.toString().padStart(4, "0");
      expect(redact(index)).toEqual({
        structured: { content: [{ type: "text", text: `ghp_fi…${suffix}` }] },
        diagnostic: `API_TOKEN=fixtur…${suffix}\npass: fixtur…${suffix}`,
      });
    }
    expect(constructed).toBe(0);
  } finally {
    vi.unstubAllGlobals();
  }
});

it("does not rewrite built-in patterns again while custom patterns follow the current config", () => {
  const record = { custom: "alpha-1 beta-2", builtIn: "ghp_fixtureonlyvalue0000" };
  const redactWith = (pattern: string) => {
    applyLoggingConfig({ redactPatterns: [pattern] });
    return redactSecrets({ items: [record, record] }).items;
  };
  const alpha = String.raw`alpha-\d`;
  const beta = String.raw`beta-\d`;
  const alphaMasked = { custom: "*** beta-2", builtIn: "ghp_fi…0000" };
  const betaMasked = { custom: "alpha-1 ***", builtIn: "ghp_fi…0000" };
  const rewrite = vi.spyOn(patternRuntime, "rewriteOpenEndedRepeats");
  try {
    redactWith(alpha);
    rewrite.mockClear();
    expect(redactWith(alpha)).toEqual([alphaMasked, alphaMasked]);
    expect(redactWith(beta)).toEqual([betaMasked, betaMasked]);
    expect(redactWith(alpha)).toEqual([alphaMasked, alphaMasked]);
    expect(rewrite).not.toHaveBeenCalled();
  } finally {
    rewrite.mockRestore();
    resetLogger();
  }
});

it("keeps each output's masking when a custom pattern repeats a built-in after regex cache eviction", () => {
  const assignment = getDefaultRedactPatterns().find(
    (pattern): pattern is string =>
      typeof pattern === "string" &&
      pattern.startsWith("(^|") &&
      new RegExp(pattern, "gi").test("token=value"),
  );
  expect(assignment).toBeDefined();
  const record = { command: "TOKEN=$TOKEN", assigned: "token=value" };
  const kept = { command: "TOKEN=$TOKEN", assigned: "token=***" };
  const evict = () => {
    for (let index = 0; index < 512; index++) {
      compileSafeRegex(`evict-${index}`);
    }
  };
  try {
    applyLoggingConfig({ redactPatterns: ["unrelated-\\d"] });
    redactSecrets(record);
    redactSensitiveText(record.command);
    evict();
    expect(redactSecrets(record)).toEqual(kept);
    applyLoggingConfig({ redactPatterns: [`/${String(assignment)}/gi`] });
    expect(redactSensitiveText(record.command)).toBe(record.command);
    evict();
    expect(redactSensitiveText(record.command)).toBe("TOKEN=***");
    evict();
    expect(redactSecrets(record)).toEqual(kept);
  } finally {
    resetLogger();
  }
});
