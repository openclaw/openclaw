import { MAX_TIMER_TIMEOUT_MS } from "openclaw/plugin-sdk/number-runtime";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  resolveBrowserActRequestTimeoutMs,
  resolveBrowserToolActOptions,
  resolveExistingSessionActTimeouts,
} from "./act-policy.js";
import type { BrowserActRequest } from "./client-actions.types.js";

const wait = {
  kind: "wait",
  text: "ready",
  textGone: "loading",
  selector: "#result",
  url: "**/done",
  loadState: "networkidle",
  fn: "() => true",
} as const;
function expectTimeout(request: BrowserActRequest, expected: number) {
  expect(resolveBrowserActRequestTimeoutMs(request)).toBe(expected);
}
const batch = (actions: BrowserActRequest[]): BrowserActRequest => ({ kind: "batch", actions });
const delay = (): BrowserActRequest => ({ kind: "wait", timeMs: 30_000 });
const fields = ["first", "second"].map((ref) => ({ ref, type: "text" }));

describe("browser action request deadlines", () => {
  afterEach(() => vi.unstubAllEnvs());

  it("sums the configured Playwright phases without borrowing the existing-session wait", () => {
    vi.stubEnv(
      "OPENCLAW_TIMEOUTS",
      JSON.stringify({
        "plugin.browser.action": 30_000,
        "plugin.browser.interaction": 10_000,
        "plugin.browser.existing-session.wait": 90_000,
        "plugin.browser.evaluate": 80_000,
      }),
    );
    expectTimeout(
      batch([
        { kind: "click", ref: "button" },
        batch([
          { kind: "evaluate", fn: "() => true" },
          { kind: "scrollIntoView", ref: "button" },
        ]),
        { kind: "wait", selector: "#ready", text: "Ready" },
      ]),
      185_750,
    );
  });

  it("reserves the default floor only for omitted phases of typed batch actions", () => {
    vi.stubEnv("OPENCLAW_TIMEOUTS", JSON.stringify({ "plugin.browser.interaction.min": 60_000 }));
    const type = { kind: "type", ref: "1", text: "x", slowly: true, submit: true } as const;
    expectTimeout(
      batch([
        { ...type, timeoutMs: 1_500 },
        { kind: "wait", selector: "#ready", timeoutMs: 1_000 },
        type,
      ]),
      191_000,
    );
  });

  it("budgets the managed default separately from an equal explicit phase", () => {
    const cfg = {
      timeouts: { "plugin.browser.interaction.min": 40_000, "plugin.browser.action": 2_000 },
    };
    const click = { kind: "click", ref: "1" } as const;
    expect(resolveBrowserToolActOptions(click, { cfg, driver: "playwright" })).toEqual({
      defaultTimeoutMs: 2_000,
      timeoutMs: 45_250,
    });
    expect(
      resolveBrowserActRequestTimeoutMs(batch([{ ...click, timeoutMs: 2_000 }, click]), cfg),
    ).toBe(47_500);
  });

  it("keeps the existing-session condition floor out of verification and pure delays", () => {
    expect(
      resolveExistingSessionActTimeouts({ kind: "wait", text: "ready", timeoutMs: 100 }),
    ).toMatchObject({ timeoutMs: 250, verificationTimeoutMs: 1_350, requestTimeoutMs: 1_600 });
    expect(
      resolveExistingSessionActTimeouts({ kind: "wait", timeMs: 100, timeoutMs: 100 }),
    ).toMatchObject({ timeoutMs: 100, verificationTimeoutMs: 1_350, requestTimeoutMs: 1_450 });
  });

  it("sums the delay and every sequential wait condition", () => {
    expectTimeout({ ...wait, timeMs: 10_000, timeoutMs: 20_000 }, 135_000);
  });

  it("normalizes each condition timeout before multiplication", () => {
    expectTimeout({ ...wait, timeoutMs: 1 }, 8_000);
    expectTimeout(batch([{ ...wait, timeoutMs: Number.MAX_VALUE }]), 725_000);
  });

  it("keeps Playwright text whitespace in sequential batch budgets", () => {
    const whitespaceWait = {
      kind: "wait",
      timeMs: 0,
      text: " ",
      textGone: " ",
      selector: "",
      url: " ",
      fn: " ",
    } as const;
    expectTimeout(batch([whitespaceWait, whitespaceWait]), 85_000);
  });

  it("recursively sums nested batch children in execution order", () => {
    expectTimeout(batch([delay(), batch([delay(), delay()])]), 95_000);
  });

  it("budgets action and verification defaults and adds outer slack once", () => {
    expectTimeout({ kind: "click", ref: "1" }, 126_250);
    expectTimeout({ kind: "wait", timeMs: 0 }, 126_250);
    expectTimeout({ kind: "click", ref: "1", timeoutMs: 45_000 }, 96_250);
  });

  it("budgets sequential leaf phases and bounded delays", () => {
    expectTimeout(batch([{ kind: "fill", fields, timeoutMs: 40_000 }]), 85_500);
    expectTimeout(
      {
        kind: "type",
        ref: "field",
        text: "value",
        slowly: true,
        submit: true,
        timeoutMs: 60_000,
      },
      185_250,
    );
    expectTimeout({ kind: "click", ref: "button", delayMs: 5_000, timeoutMs: 20_000 }, 50_250);
    expectTimeout(
      {
        kind: "clickCoords",
        x: 10,
        y: 20,
        doubleClick: true,
        delayMs: 5_000,
        timeoutMs: 1_000,
      },
      21_250,
    );
  });

  it.each([
    { kind: "type", ref: "field", text: "value" },
    { kind: "hover", ref: "field" },
    { kind: "scrollIntoView", ref: "field" },
    { kind: "drag", startRef: "first", endRef: "second" },
    { kind: "select", ref: "field", values: ["value"] },
    { kind: "fill", fields: [{ ref: "field", type: "text" }] },
  ] satisfies BrowserActRequest[])(
    "bounds $kind transport when only Playwright accepts the timeout override",
    (request) => {
      expect(
        resolveBrowserActRequestTimeoutMs({ ...request, timeoutMs: Number.MAX_VALUE }),
      ).toBeLessThanOrEqual(126_250);
    },
  );

  it("preserves the prior whole-request floor for batches", () => {
    expectTimeout(batch([{ kind: "fill", fields, timeoutMs: 20_000 }]), 65_000);
  });

  it("budgets the wider scrollIntoView locator timeout", () => {
    expectTimeout(
      batch(
        Array.from({ length: 4 }, () => ({
          kind: "scrollIntoView" as const,
          ref: "result",
        })),
      ),
      86_000,
    );
    expectTimeout(batch([{ kind: "scrollIntoView", ref: "result", timeoutMs: 120_000 }]), 125_250);
  });

  it("leaves malformed model batch validation to the browser route", () => {
    expectTimeout(
      {
        kind: "batch",
        requests: [],
        actions: [{ kind: "wait", selector: 1 }, { kind: "unknown" }, null],
      } as unknown as BrowserActRequest,
      65_000,
    );
  });

  it("saturates aggregate and slack arithmetic at the timer limit", () => {
    const actions: BrowserActRequest[] = Array.from({ length: 3_000 }, () => ({
      ...wait,
      loadState: "load",
      timeoutMs: 120_000,
    }));
    expectTimeout(batch(actions), MAX_TIMER_TIMEOUT_MS);
  });
});
