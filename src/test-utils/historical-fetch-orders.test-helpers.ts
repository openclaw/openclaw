import { onTestFinished, vi } from "vitest";
import * as history from "../plugins/installed-web-fetch-history.js";

export function useHistoricalFetchOrders(orders: Readonly<Record<string, number>>) {
  const reader = vi
    .spyOn(history, "readHistoricalWebFetchRegistrations")
    .mockImplementation(
      async (entries) =>
        new Map(
          entries.map((entry) => [
            entry.id,
            (Object.hasOwn(orders, entry.id) ? orders[entry.id] : undefined) ??
              ("unknown" as const),
          ]),
        ),
    );
  onTestFinished(() => reader.mockRestore());
}
