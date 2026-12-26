import { expect, it, vi } from "vitest";
import * as configRegex from "../security/config-regex.js";
import { compileSafeRegex } from "../security/safe-regex.js";
import { applyLoggingConfig, resetLogger } from "./logger.js";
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

it("prepares only custom patterns again while they follow the current config", () => {
  const record = { custom: "alpha-1 beta-2", builtIn: "ghp_fixtureonlyvalue0000" };
  const redactWith = (pattern: string) => {
    applyLoggingConfig({ redactPatterns: [pattern] });
    return redactSecrets({ items: [record, record] }).items;
  };
  const alpha = String.raw`alpha-\d`;
  const beta = String.raw`beta-\d`;
  const alphaMasked = { custom: "*** beta-2", builtIn: "ghp_fi…0000" };
  const betaMasked = { custom: "alpha-1 ***", builtIn: "ghp_fi…0000" };
  const prepare = vi.spyOn(configRegex, "compileConfigRegex");
  try {
    redactWith(alpha);
    prepare.mockClear();
    expect(redactWith(alpha)).toEqual([alphaMasked, alphaMasked]);
    expect(redactWith(beta)).toEqual([betaMasked, betaMasked]);
    expect(redactWith(alpha)).toEqual([alphaMasked, alphaMasked]);
    expect(new Set(prepare.mock.calls.map(([source]) => source))).toEqual(new Set([alpha, beta]));
  } finally {
    prepare.mockRestore();
    resetLogger();
  }
});

it("keeps each output's masking when a custom pattern repeats a built-in after regex cache eviction", () => {
  const assignment = getDefaultRedactPatterns().find(
    (pattern) =>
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
    applyLoggingConfig({ redactPatterns: [`/${String(assignment)}/gi`] });
    expect(redactSecrets(record)).toEqual(kept);
    redactSensitiveText(record.command);
    evict();
    expect(redactSensitiveText(record.command)).toBe("TOKEN=***");
    evict();
    expect(redactSecrets(record)).toEqual(kept);
  } finally {
    resetLogger();
  }
});
