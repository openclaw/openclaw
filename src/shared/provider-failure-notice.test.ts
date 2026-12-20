import { describe, expect, it } from "vitest";
import {
  renderProviderFailureChannelText,
  resolveProviderFailureNotice,
  type ProviderFailure,
} from "./provider-failure-notice.js";
import {
  renderClassifiedAssistantRequestFailureCopy,
  renderProviderErrorWithoutDetails,
} from "./provider-run-failure-presentation.js";

const cases: {
  failure: ProviderFailure;
  sentence: string;
  recovery: "switch_model" | "sign_in";
  label: string;
}[] = [
  {
    failure: { provider: "router", model: "private-id", failoverReason: "rate_limit" },
    sentence: "Example Router is rate limiting Example Model.",
    recovery: "switch_model",
    label: "set up a fallback model",
  },
  {
    failure: { provider: "router", failoverReason: "billing" },
    sentence: "Example Router reported a billing problem with the account OpenClaw uses.",
    recovery: "switch_model",
    label: "open provider settings",
  },
  {
    failure: { provider: "router", failoverReason: "auth" },
    sentence: "OpenClaw couldn’t sign in to Example Router.",
    recovery: "sign_in",
    label: "open provider settings",
  },
];
const names = { provider: "Example Router", model: "Example Model" };
const url = "https://gateway.example/settings/model-providers#fixture-setting";

describe("provider failure projection", () => {
  it("uses the message language independently of date formatting and keeps recovery scoped", () => {
    const nowMs = Date.UTC(2026, 10, 25, 1, 0);
    const failure = { ...cases[0]!.failure, rateLimitResetAt: nowMs + 3_600_000 };
    const options = { names, nowMs, locale: "en-US", timeZone: "UTC" };
    const notice = resolveProviderFailureNotice(failure, {
      ...options,
      messageLocale: "de",
      allowedRecovery: ["switch_model"],
    });
    expect(renderProviderFailureChannelText(notice, "address", "de")).toBe(
      "Example Router begrenzt die Anfragen an Example Model bis 2:00 AM UTC. Sende /model, um ein anderes Modell auszuwählen.",
    );
    expect(resolveProviderFailureNotice(failure, { ...options, locale: "de-DE" }).sentence).toMatch(
      /^Example Router is rate limiting Example Model until /u,
    );
    const auth = resolveProviderFailureNotice(
      { provider: "private-id", failoverReason: "auth" },
      {
        messageLocale: "de",
        allowedRecovery: ["switch_model"],
      },
    );
    expect(renderProviderFailureChannelText(auth, "anchor", "de")).toBe(
      "> OpenClaw konnte sich bei dem Modellanbieter nicht anmelden.",
    );
  });

  it("preserves the provider failure class and hides localized details on restricted surfaces", () => {
    const facts = { reason: "timeout", status: 503 };
    expect(renderClassifiedAssistantRequestFailureCopy(facts, "de")).toContain(
      "Beim KI-Dienst ist ein Fehler aufgetreten",
    );
    expect(renderClassifiedAssistantRequestFailureCopy(facts)).toContain(
      "The AI service is having trouble.",
    );
    for (const label of ["Fehlerdetails", "Error details"]) {
      expect(renderProviderErrorWithoutDetails(`Hinweis\n\n${label}: private detail`)).toBe(
        "Hinweis",
      );
    }
  });

  it.each(cases)(
    "renders $failure.failoverReason without ids or provider prose",
    ({ failure, sentence, recovery, label }) => {
      const notice = resolveProviderFailureNotice(failure, {
        names,
        allowedRecovery: [recovery],
        setting: { label, place: "Settings → Models", url },
      });
      expect(notice.sentence).toBe(sentence);
      expect(notice.recovery).toBe(recovery);
      const step =
        recovery === "switch_model"
          ? "Send /model to choose another model"
          : "Send /login to sign in again";
      expect(renderProviderFailureChannelText(notice, "anchor")).toBe(
        "> " + sentence + " " + step + ", or [" + label + "](<" + url + ">).",
      );
      expect(renderProviderFailureChannelText(notice, "address")).toBe(
        sentence + " " + step + ", or " + label + ": " + url + ".",
      );
      const offline = resolveProviderFailureNotice(failure, {
        names,
        allowedRecovery: [recovery],
        setting: { label, place: "Settings → Models" },
      });
      expect(renderProviderFailureChannelText(offline)).toBe(
        sentence + " " + step + ", or " + label + " in Settings → Models.",
      );
    },
  );

  it("keeps settings visible without offering a command the reader cannot run", () => {
    const notice = resolveProviderFailureNotice(cases[0]!.failure, {
      names,
      setting: { label: "set up a fallback model", place: "Settings → Models" },
    });
    expect(notice.recovery).toBeUndefined();
    expect(renderProviderFailureChannelText(notice)).toBe(
      "Example Router is rate limiting Example Model. Set up a fallback model in Settings → Models.",
    );
  });

  it("does not emit raw identifiers without authored names", () => {
    expect(resolveProviderFailureNotice(cases[0]!.failure).sentence).toBe(
      "The model provider is rate limiting the selected model.",
    );
  });

  it("does not turn a recovery into an implicit retry or resend", () => {
    for (const { failure } of cases) {
      const notice = resolveProviderFailureNotice(failure, {
        names,
        allowedRecovery: ["switch_model", "sign_in"],
      });
      expect(notice).not.toHaveProperty("retry");
      expect(renderProviderFailureChannelText(notice)).not.toMatch(/try again|resend/iu);
    }
  });

  it.each([
    { rateLimitResetAt: Number.POSITIVE_INFINITY },
    { rateLimitResetAt: 9e15 },
    { locale: "invalid_locale" },
    { timeZone: "Invalid/Zone" },
  ])("keeps the base notice when the reset cannot be formatted: %j", (overrides) => {
    const nowMs = Date.UTC(2026, 10, 25, 1, 0);
    const failure = {
      ...cases[0]!.failure,
      rateLimitResetAt: overrides.rateLimitResetAt ?? nowMs + 3_600_000,
    };
    expect(resolveProviderFailureNotice(failure, { names, nowMs, ...overrides }).sentence).toBe(
      "Example Router is rate limiting Example Model.",
    );
  });

  it("names an observed reset time without inferring a retry", () => {
    const nowMs = Date.UTC(2026, 10, 25, 1, 0);
    const failure: ProviderFailure = { ...cases[0]!.failure, rateLimitResetAt: nowMs + 3_600_000 };
    expect(
      resolveProviderFailureNotice(failure, { names, nowMs, locale: "en-US", timeZone: "UTC" })
        .sentence,
    ).toBe("Example Router is rate limiting Example Model until 2:00 AM UTC.");
    expect(
      resolveProviderFailureNotice(failure, { names, nowMs: nowMs + 3_600_000 }).sentence,
    ).toBe("Example Router is rate limiting Example Model.");
  });
});
