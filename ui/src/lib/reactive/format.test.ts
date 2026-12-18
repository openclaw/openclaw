import { createEffect, createRoot, flush } from "@solidjs/signals";
import { expect, expectTypeOf, it, onTestFinished, vi } from "vitest";
import { i18n } from "../../i18n/index.ts";
import { captureI18nStateForTesting } from "../../i18n/lib/translate.test-support.ts";
import type * as plain from "../format.ts";
import * as format from "./format.ts";

it("tracks every formatter invocation, including fallback-only reads and retained callbacks", async () => {
  expectTypeOf<typeof format.formatDateTimeMs>().toEqualTypeOf<typeof plain.formatDateTimeMs>();
  expectTypeOf<typeof format.formatRelativeTimestamp>().toEqualTypeOf<
    typeof plain.formatRelativeTimestamp
  >();
  expectTypeOf<typeof format.formatTimeMs>().toEqualTypeOf<typeof plain.formatTimeMs>();
  expectTypeOf<typeof format.formatNumber>().toEqualTypeOf<typeof plain.formatNumber>();
  expectTypeOf<typeof format.formatCost>().toEqualTypeOf<typeof plain.formatCost>();
  expectTypeOf<typeof format.formatUsd>().toEqualTypeOf<typeof plain.formatUsd>();
  expectTypeOf<typeof format.formatDateTimeRangeMs>().toEqualTypeOf<
    typeof plain.formatDateTimeRangeMs
  >();
  expectTypeOf<typeof format.formatMs>().toEqualTypeOf<typeof plain.formatMs>();
  expectTypeOf<typeof format.createMsFormatter>().toEqualTypeOf<typeof plain.createMsFormatter>();
  const restoreI18n = captureI18nStateForTesting();
  onTestFinished(restoreI18n);
  const first = Date.UTC(2026, 0, 2, 15, 4, 55);
  const now = vi.spyOn(Date, "now").mockReturnValue(first + 300_000);
  onTestFinished(() => now.mockRestore());
  await i18n.setLocale("en");
  const options: Intl.DateTimeFormatOptions = { month: "long", day: "numeric", timeZone: "UTC" };
  const retained = format.createMsFormatter(options, "");
  const missing = format.createMsFormatter(undefined, "missing");
  const currency = (locale: string, digits: number) =>
    new Intl.NumberFormat(locale, {
      style: "currency",
      currency: "USD",
      minimumFractionDigits: digits,
      maximumFractionDigits: digits,
    });
  // Each read has its own tracking scope: a valid sibling cannot mask a fallback losing observation.
  const cases: { read: () => string; expected: (locale: string) => string }[] = [
    {
      read: () => format.formatDateTimeMs(first, options),
      expected: (locale) => new Intl.DateTimeFormat(locale, options).format(first),
    },
    {
      read: () => format.formatRelativeTimestamp(first),
      expected: (locale) =>
        new Intl.RelativeTimeFormat(locale, { numeric: "auto", style: "narrow" }).format(
          -5,
          "minute",
        ),
    },
    {
      read: () => format.formatTimeMs(first, { timeZone: "UTC", second: "2-digit" }),
      expected: (locale) =>
        new Intl.DateTimeFormat(locale, { timeZone: "UTC", second: "2-digit" }).format(first),
    },
    {
      read: () => format.formatNumber(1234.5),
      expected: (locale) => new Intl.NumberFormat(locale).format(1234.5),
    },
    {
      read: () => format.formatCost(0.0012),
      expected: (locale) => currency(locale, 4).format(0.0012),
    },
    {
      read: () => format.formatUsd(0.00000125, 8),
      expected: (locale) => currency(locale, 8).format(0.00000125),
    },
    {
      read: () => format.formatDateTimeRangeMs(first, first + 3_600_000),
      expected: (locale) =>
        new Intl.DateTimeFormat(locale, {
          month: "short",
          day: "numeric",
          hour: "numeric",
          minute: "2-digit",
        }).formatRange(first, first + 3_600_000),
    },
    {
      read: () => format.formatMs(first),
      expected: (locale) =>
        new Intl.DateTimeFormat(locale, {
          year: "numeric",
          month: "numeric",
          day: "numeric",
          hour: "numeric",
          minute: "2-digit",
        }).format(first),
    },
    { read: () => format.formatDateTimeMs(Number.NaN, options, ""), expected: () => "" },
    { read: () => format.formatTimeMs(null, undefined, "missing"), expected: () => "missing" },
    { read: () => format.formatRelativeTimestamp(undefined, { fallback: "" }), expected: () => "" },
    {
      read: () => format.formatMs(undefined),
      expected: () => i18n.t("common.na"),
    },
    { read: () => format.formatCost(null), expected: (locale) => currency(locale, 2).format(0) },
    {
      read: () => retained(first),
      expected: (locale) => new Intl.DateTimeFormat(locale, options).format(first),
    },
    { read: () => retained(Number.POSITIVE_INFINITY), expected: () => "" },
    { read: () => missing(null), expected: () => "missing" },
  ];
  const observations: string[][] = cases.map(() => []);
  const expectedObservations: string[][] = cases.map(() => []);
  const dispose = createRoot((stop) => {
    for (const [index, { read }] of cases.entries()) {
      createEffect(read, (value) => {
        observations[index]!.push(value);
      });
    }
    return stop;
  });
  onTestFinished(dispose);
  const locales = ["en", "de", "en"] as const;
  for (const locale of locales) {
    await i18n.setLocale(locale);
    flush();
    for (const [index, { expected }] of cases.entries()) {
      expectedObservations[index]!.push(expected(locale));
      expect(observations[index]).toEqual(expectedObservations[index]);
    }
  }
});
