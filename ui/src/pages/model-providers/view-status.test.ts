/* @vitest-environment jsdom */

import { beforeEach, expect, it } from "vitest";
import { i18n } from "../../i18n/index.ts";
import { createTestGatewayClient } from "../../test-helpers/gateway-client.ts";
import { flush, waitForSolid } from "../../test-helpers/solid-settle.ts";
import { buildModelProviderCards } from "./data.ts";
import { card, mount, props, text } from "./view.test-support.tsx";

beforeEach(() => i18n.setLocale("en"));

it("uses the scoped check outcome without hiding catalog or account problems", () => {
  const viewProps = props({ cards: [card({ catalogStatus: "ready" })] });
  const container = mount(viewProps);
  const status = () => text(container.querySelector(".provider-row__status"));
  const probe = { provider: "openai", status: "billing" as const, results: [] };
  mount({ ...viewProps, probeResults: { openai: probe } }, container);
  expect(status()).toBe("Billing problem");
  mount({ ...viewProps, probeResults: { another: probe } }, container);
  expect(status()).toBe("Ready");
  const partial = {
    provider: "openai",
    status: "ok" as const,
    results: [{ label: "Secondary account", status: "auth" as const }],
  };
  mount({ ...viewProps, probeResults: { openai: partial } }, container);
  expect(status()).toBe("Access verified with warnings");
  const mixed = {
    ...partial,
    results: [
      { label: "Chat", status: "ok" as const },
      { label: "Audio", status: "skipped" as const },
    ],
  };
  mount({ ...viewProps, probeResults: { openai: mixed } }, container);
  expect(status()).toBe("Ready");
  for (const [catalogStatus, label] of [
    ["auth-rejected", "Can’t access the provider’s model list"],
    ["unavailable", "Models unavailable"],
  ] as const) {
    mount(
      { ...viewProps, cards: [card({ catalogStatus })], probeResults: { openai: partial } },
      container,
    );
    expect(status()).toBe(label);
  }
  mount({ ...viewProps, probeResults: { openai: { ...partial, results: [] } } }, container);
  expect(status()).toBe("Ready");
});

it("preserves setup status when a probe has no model to check", () => {
  const viewProps = props({ cards: [card({ catalogStatus: "ready" })] });
  const container = mount({
    ...viewProps,
    probeResults: { openai: { provider: "openai", status: "no_model", results: [] } },
  });
  expect(text(container.querySelector(".provider-row__status"))).toBe("Ready");
  mount(
    {
      ...viewProps,
      cards: [card({ catalogStatus: "auth-rejected" })],
      probeResults: { openai: { provider: "openai", status: "no_model", results: [] } },
    },
    container,
  );
  expect(text(container.querySelector(".provider-row__status"))).toBe(
    "Can’t access the provider’s model list",
  );
});

it.each([
  ["openai", true],
  ["google", true],
  ["google", false],
] as const)(
  "labels one measured %s account when per-login limits are unavailable (admin %s)",
  (provider, admin) => {
    const profile = {
      profileId: `${provider}:first`,
      ...(admin ? { accountUsage: true as const } : {}),
      type: "oauth" as const,
      status: "ok" as const,
    };
    const base = card({
      id: provider,
      credentialProviderIds: [provider],
      apiKey: undefined,
      auth: { kind: "ok" },
      catalogStatus: "ready",
      usage: {
        provider,
        displayName: provider,
        ...(admin ? {} : { usageSource: "profile" as const }),
        windows: [{ label: "Week", usedPercent: 100 }],
      },
    });
    const view = (profiles: (typeof profile)[]) =>
      props({ canViewProfiles: admin, cards: [{ ...base, profiles }] });
    const container = mount(view([profile, { ...profile, profileId: `${provider}:second` }]));
    container.querySelector<HTMLButtonElement>(".provider-row__summary")!.click();
    flush();
    expect(text(container.querySelector(".provider-row__limits-pane"))).toContain(
      "Limits for one account",
    );
    expect(text(container.querySelector(".provider-row__summary"))).not.toContain("0% left");
    mount(view([profile]), container);
    expect(text(container.querySelector(".provider-row__summary"))).toContain("Week 0% left");
  },
);

it.each([true, false])(
  "shows a plan-only sample for one account, not the whole provider (profiles visible: %s)",
  (canViewProfiles) => {
    const profiles = ["first", "second"].map((profileId) => ({
      profileId,
      type: "oauth" as const,
      status: "ok" as const,
    }));
    const usage = { provider: "openai", displayName: "OpenAI", plan: "Team", windows: [] };
    const container = mount(
      props({ canViewProfiles, canMutate: false, cards: [card({ profiles, usage })] }),
    );
    const summary = container.querySelector<HTMLButtonElement>(".provider-row__summary")!;
    expect(text(summary)).not.toContain("Team");
    summary.click();
    flush();
    expect(text(container.querySelector(".provider-row__limits-pane"))).toMatch(
      /Limits for one account.*Team/u,
    );
  },
);

it("keeps an unattributed host balance separate from a saved key", async () => {
  const provider = "deepseek";
  const usage = (amount: number) => ({
    provider,
    displayName: "DeepSeek",
    windows: [],
    billing: [{ type: "balance" as const, amount, unit: "USD" }],
  });
  const client = createTestGatewayClient(() => ({ providers: [usage(26)] }));
  const container = mount(
    props({
      cards: [
        card({
          id: provider,
          apiKey: { source: "env", shadowedByProfiles: true },
          profiles: [{ profileId: "saved", type: "api_key", status: "static", accountUsage: true }],
          usage: usage(87),
        }),
      ],
      accountUsage: () => ({ client, agentId: "main", method: "usage.account", revision: 0 }),
    }),
  );
  container.querySelector<HTMLButtonElement>(".provider-row__summary")!.click();
  await waitForSolid(() =>
    expect(text(container.querySelector(".model-providers__account-limits"))).toContain("$26.00"),
  );
  expect(text(container.querySelector(".provider-row__limits-pane"))).toMatch(
    /Limits for one account.*\$87.00/u,
  );
});

it("uses the scoped quota once for a single login, retaining the collapsed summary", async () => {
  const profiles = [{ profileId: "openai:first", type: "oauth" as const, status: "ok" as const }];
  const usage = {
    provider: "openai",
    displayName: "OpenAI",
    plan: "Pro",
    windows: [{ label: "Week", usedPercent: 100 }],
  };
  const client = createTestGatewayClient(() => ({
    providers: [{ ...usage, windows: [{ label: "Week", usedPercent: 45 }] }],
  }));
  const view = props({
    cards: [
      card({ apiKey: undefined, profiles, usage, catalogStatus: "ready", auth: { kind: "ok" } }),
    ],
    accountUsage: () => ({ client, agentId: "main", method: "codex.accountUsage", revision: 0 }),
  });
  const container = mount(view);
  const summary = container.querySelector<HTMLButtonElement>(".provider-row__summary")!;
  expect(text(summary)).toContain("Pro");
  expect(text(summary)).toContain("Week 0% left");
  summary.click();
  await waitForSolid(() =>
    expect(text(container.querySelector(".model-providers__account-limits"))).toContain("55% left"),
  );
  expect(container.querySelectorAll(".provider-usage__window")).toHaveLength(1);
  expect(text(summary)).not.toContain("Pro");
  expect(text(summary)).not.toContain("Week 0% left");
  expect(text(container.querySelector(".model-providers__account-limits"))).toContain("Pro");

  mount(
    {
      ...view,
      cards: [
        card({
          profiles,
          usage: {
            ...usage,
            plan: "Admin API",
            windows: [],
            billing: [{ type: "spend", amount: 25, unit: "USD" }],
          },
        }),
      ],
    },
    container,
  );
  expect(text(container.querySelector(".provider-row__limits-pane"))).toContain("$25.00");
  expect(text(summary)).toContain("Admin API");
  const error = "Admin API key required";
  mount(
    {
      ...view,
      cards: [
        card({
          profiles,
          usage: { provider: "openai", displayName: "OpenAI", windows: [], error },
        }),
      ],
    },
    container,
  );
  expect(text(container.querySelector(".provider-row__limits-pane"))).toContain(error);
  expect(text(container.querySelector(".model-providers__account-limits"))).toContain("55% left");
});

it("reports nonrenewable OAuth expiry even when the catalog accepted the account", () => {
  const oauth = {
    profileId: "example:account",
    type: "oauth" as const,
    status: "expiring" as const,
    expiry: { at: 4_000_000, remainingMs: 3_600_000, label: "1h" },
  };
  const providerCard = card({
    id: "example",
    displayName: "Example",
    apiKey: undefined,
    auth: { kind: "expiring", expiryLabel: "1h" },
    profiles: [oauth],
    catalogStatus: "ready",
  });
  const viewProps = props({ cards: [providerCard], configuredModels: [], modelRequired: true });
  const container = mount(viewProps);
  const status = () => text(container.querySelector(".provider-row__status"));
  expect(status()).toBe("Expiring");
  mount({ ...viewProps, cards: [{ ...providerCard, catalogStatus: undefined }] }, container);
  expect(status()).toBe("Expiring");
  mount({ ...viewProps, cards: [{ ...providerCard, catalogStatus: "auth-rejected" }] }, container);
  expect(status()).toBe("Can’t access the provider’s model list");
  mount(
    {
      ...viewProps,
      cards: [
        {
          ...providerCard,
          auth: { kind: "expired" },
          profiles: [
            { ...oauth, status: "expired", reasonCode: "refresh_failed", expiry: undefined },
          ],
        },
      ],
    },
    container,
  );
  expect(status()).toBe("Expired");
  mount(
    {
      ...viewProps,
      cards: [
        {
          ...providerCard,
          auth: { kind: "expired" },
          profiles: [{ ...oauth, status: "expired", reasonCode: "expired", expiry: undefined }],
        },
      ],
    },
    container,
  );
  expect(status()).toBe("Ready");
  mount(
    { ...viewProps, cards: [{ ...providerCard, auth: { kind: "expired" }, profiles: [] }] },
    container,
  );
  expect(status()).toBe("Expired");
  mount(
    {
      ...viewProps,
      cards: [
        {
          ...providerCard,
          profiles: [oauth, { profileId: "example:static", type: "token", status: "expiring" }],
        },
      ],
    },
    container,
  );
  expect(status()).toBe("Expiring");
  mount(
    {
      ...viewProps,
      cards: [
        {
          ...providerCard,
          auth: { kind: "ok" },
          profiles: [
            { ...oauth, status: "ok" },
            {
              profileId: "example:excluded",
              type: "oauth",
              status: "expired",
              reasonCode: "expired",
            },
          ],
        },
      ],
    },
    container,
  );
  expect(status()).toBe("Ready");
});

it("does not prescribe OAuth sign-in for a rejected API key with excluded OAuth inventory", () => {
  const cards = buildModelProviderCards({
    authStatus: {
      ts: 1,
      providers: [
        {
          provider: "example",
          displayName: "Example",
          status: "static",
          profileOrder: ["example:api-key"],
          profiles: [
            { profileId: "example:api-key", type: "api_key", status: "static" },
            {
              profileId: "example:excluded",
              type: "oauth",
              status: "expired",
              reasonCode: "expired",
            },
          ],
        },
      ],
    },
    models: [],
    providerUsage: null,
    providerOutcomes: [
      { provider: "example", profileId: "example:api-key", status: "auth-rejected" },
    ],
  });
  const container = mount(props({ cards, configuredModels: [] }));
  expect(text(container.querySelector(".provider-row__status"))).toBe(
    "Can’t access the provider’s model list",
  );
  const excluded = container.querySelector('[data-profile-id="example:excluded"]');
  expect(text(excluded)).toContain("Refreshing");
  expect(text(excluded)).not.toContain("Sign in again");
});

it.each([
  ["missing_credential", "A credential needs attention"],
  ["refresh_failed", "Access unconfirmed"],
  ["expired", "Refreshing"],
] as const)(
  "preserves selected static-token expiry beside an excluded OAuth %s reason",
  (reasonCode, label) => {
    const cards = buildModelProviderCards({
      authStatus: {
        ts: 1,
        providers: [
          {
            provider: "example",
            displayName: "Example",
            status: "expiring",
            profileOrder: ["example:token"],
            profiles: [
              { profileId: "example:token", type: "token", status: "expiring" },
              {
                profileId: "example:excluded",
                type: "oauth",
                status: reasonCode === "missing_credential" ? "missing" : "expired",
                reasonCode,
              },
            ],
          },
        ],
      },
      models: [],
      providerUsage: null,
    });
    const container = mount(props({ cards, configuredModels: [] }));
    expect(text(container.querySelector(".provider-row__status"))).toBe("Expiring");
    container.querySelector<HTMLButtonElement>(".provider-row__summary")!.click();
    flush();
    expect(text(container.querySelector('[data-profile-id="example:excluded"]'))).toContain(label);
  },
);

it("keeps one signal per state: the row speaks for an only account, not beside other credentials", () => {
  const failing = {
    profileId: "example:failing",
    type: "oauth" as const,
    status: "expired" as const,
    reasonCode: "refresh_failed" as const,
  };
  const rejected = {
    id: "example",
    displayName: "Example",
    apiKey: undefined,
    catalogStatus: "auth-rejected" as const,
  };
  const accountStatus = (id: string, container: HTMLElement) =>
    text(container.querySelector(`[data-profile-id="${id}"] .model-providers__profile-status`));

  const only = mount(props({ cards: [card({ ...rejected, profiles: [failing] })] }));
  expect(text(only.querySelector(".provider-row__status"))).toBe(
    "Can’t access the provider’s model list",
  );
  expect(accountStatus(failing.profileId, only)).toBe("");

  const healthy = { profileId: "example:healthy", type: "oauth" as const, status: "ok" as const };
  const several = mount(props({ cards: [card({ ...rejected, profiles: [healthy, failing] })] }));
  expect(accountStatus(failing.profileId, several)).toBe("Access unconfirmed");
  expect(accountStatus(healthy.profileId, several)).toBe("");

  const besideKey = mount(
    props({ cards: [card({ ...rejected, apiKey: { source: "config" }, profiles: [failing] })] }),
  );
  expect(accountStatus(failing.profileId, besideKey)).toBe("Access unconfirmed");
});

it("counts a provider's only unavailable model in the singular", () => {
  const container = mount(
    props({ cards: [card({ modelCount: 1, availableModelCount: 0 })], configuredModels: [] }),
  );
  expect(text(container.querySelector(".provider-row__meta"))).toContain("0 of 1 model available");
  mount(
    props({ cards: [card({ modelCount: 3, availableModelCount: 2 })], configuredModels: [] }),
    container,
  );
  expect(text(container.querySelector(".provider-row__meta"))).toContain("2 of 3 models available");
});

it.each([
  { availability: [undefined], summary: "1 model · availability unknown" },
  {
    availability: [undefined, undefined, undefined, undefined],
    summary: "4 models · availability unknown",
  },
  {
    availability: [true, false, undefined],
    summary: "3 models · 1 available · 1 unknown",
  },
])("preserves unknown readiness in the provider summary: $summary", ({ availability, summary }) => {
  const models = availability.map((available, index) => ({
    provider: "ollama",
    id: `model-${index}`,
    name: `Model ${index}`,
    available,
  }));
  const cards = buildModelProviderCards({
    authStatus: null,
    models,
    providerUsage: null,
    providerOutcomes: [{ provider: "ollama", status: "ready" }],
  });
  const container = mount(props({ cards, configuredModels: models }));
  expect(text(container.querySelector(".provider-row__meta"))).toContain(summary);
  expect(text(container.querySelector("[data-model-readiness]"))).not.toContain(
    "No models available",
  );
});
