import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { flattenTranslations } from "../../../../../scripts/lib/control-ui-i18n-sync-plan.ts";
import { i18n } from "../../../i18n/index.ts";
import { captureI18nStateForTesting } from "../../../i18n/lib/translate.test-support.ts";
import { de } from "../../../i18n/locales/de.ts";
import { mountSolid } from "../../../test-helpers/mount-solid.ts";
import { renderFallbackIndicatorSolid } from "./chat-composer-status.tsx";

describe("chat composer status localization", () => {
  let restoreI18nState: () => Promise<void>;

  beforeEach(async () => {
    restoreI18nState = captureI18nStateForTesting();
    await i18n.setLocale("de");
    vi.spyOn(Date, "now").mockReturnValue(1_000);
  });

  afterEach(async () => {
    await restoreI18nState();
    vi.restoreAllMocks();
  });

  it.each([undefined, "active"] as const)(
    "renders no floating notice for fallback phase %s",
    (phase) => {
      const view = mountSolid(() =>
        renderFallbackIndicatorSolid({
          phase,
          selected: "provider/selected",
          active: "provider/active",
          requestedFastMode: false,
          attempts: ["provider/selected: rate limit"],
          occurredAt: 900,
        }),
      );
      expect(view.container.childElementCount).toBe(0);
      expect(view.container.textContent).toBe("");
    },
  );

  it("renders translated recovery details in the notice and tooltip", () => {
    const view = mountSolid(() =>
      renderFallbackIndicatorSolid({
        phase: "cleared",
        selected: "provider/selected",
        active: "provider/selected",
        previous: "provider/active",
        attempts: ["provider/selected: rate limit"],
        occurredAt: 900,
      }),
    );
    const fallback = view.container.querySelector('[role="status"]');
    const german = flattenTranslations(de);
    expect(fallback?.textContent?.trim()).toBe(
      german.get("chat.composer.fallbackCleared")?.replace("{model}", "provider/selected"),
    );
    const details = [
      german.get("chat.composer.fallbackSelected")?.replace("{model}", "provider/selected"),
      german.get("chat.composer.fallbackCurrent")?.replace("{model}", "provider/selected"),
      german.get("chat.composer.fallbackPrevious")?.replace("{model}", "provider/active"),
      german
        .get("chat.composer.fallbackAttempts")
        ?.replace("{attempts}", "provider/selected: rate limit"),
    ].join(" • ");
    expect(fallback?.getAttribute("aria-label")).toBe(details);
    expect(view.container.querySelector("openclaw-tooltip")?.content).toBe(details);
  });

  it("keeps localized automatic speed when the fallback clears", async () => {
    await i18n.setLocale("th");
    const view = mountSolid(() => (
      <>
        {renderFallbackIndicatorSolid({
          phase: "cleared",
          selected: "provider/selected",
          active: "provider/selected",
          previous: "provider/active",
          requestedFastMode: "auto",
          attempts: [],
          occurredAt: 900,
        })}
      </>
    ));
    await vi.waitFor(() => {
      const status = view.container.querySelector('[role="status"]');
      expect(status?.textContent).toContain("อัตโนมัติ");
      expect(status?.getAttribute("aria-label")).toContain("อัตโนมัติ");
    });
  });
});
