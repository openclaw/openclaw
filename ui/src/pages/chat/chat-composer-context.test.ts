/* @vitest-environment jsdom */

import { createComponent, createSignal } from "solid-js";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { ChatAccountSelection } from "../../../../packages/gateway-protocol/src/index.ts";
import { contextBudgetStatusFixture } from "../../../../src/config/sessions/context-budget.test-support.js";
import { createDeferred } from "../../../../test/helpers/promise.js";
import type { GatewaySessionRow, ModelAuthStatusProvider } from "../../api/types.ts";
import { mountSolid } from "../../test-helpers/mount-solid.ts";
import { flush, waitForSolid } from "../../test-helpers/solid-settle.ts";
import {
  createComposerControlsFixture,
  renderComposerFixture,
  resetComposerFixture,
} from "./chat-composer.test-support.ts";
import { ChatComposerContextPanel, ContextNotice } from "./components/chat-composer-context.tsx";

type ComposerOverrides = Parameters<typeof renderComposerFixture>[0];

function renderComposer({
  session,
  authProfileId,
  accountSelection,
  ...overrides
}: ComposerOverrides & {
  session?: Partial<GatewaySessionRow>;
  authProfileId?: string | null;
  accountSelection?: ChatAccountSelection;
}) {
  const controls = createComposerControlsFixture();
  controls.model.accountSelection = accountSelection ?? {
    kind: "shared",
    label: "Selected account",
    authProfileId: authProfileId ?? session?.modelProvider ?? "openai",
  };
  if (authProfileId === null) {
    controls.model.accountSelection = { kind: "automatic", label: "Automatic" };
  }
  const container = renderComposerFixture({
    composerControls: controls,
    ...(session ? { selectedSession: sessionRow(session) } : {}),
    ...overrides,
  }).container;
  document.body.append(container);
  container.querySelector<HTMLElement>(".context-usage summary")?.click();
  flush();
  return container;
}

const part = (root: ParentNode, name: string) => root.querySelector(`.context-usage__${name}`);
const contextRingFor = (root: ParentNode) => root.querySelector(".context-ring");
const compactButton = (root: ParentNode) =>
  root.querySelector<HTMLButtonElement>(".context-usage__actions .chat-context__compact");
const statsTitle = (root: ParentNode) =>
  part(root, 'usage [role="cell"][title]')?.getAttribute("title");
const textContents = (root: ParentNode, selector: string) =>
  [...root.querySelectorAll(selector)].map((element) => element.textContent);

function sessionRow(overrides: Partial<GatewaySessionRow>): GatewaySessionRow {
  return {
    key: "main",
    kind: "direct",
    updatedAt: null,
    totalTokens: 1_000,
    contextTokens: 200_000,
    ...overrides,
  };
}

function planProvider(
  provider: string,
  displayName: string,
  windows: [string, number, number?][],
  options: { type?: "oauth" | "token"; usage?: Partial<ModelAuthStatusProvider["usage"]> } = {},
): ModelAuthStatusProvider {
  return {
    provider,
    displayName,
    status: "ok",
    profiles: [{ profileId: provider, type: options.type ?? "oauth", status: "ok" }],
    usage: {
      providerId: provider,
      authProfileId: provider,
      windows: windows.map(([label, usedPercent, resetAt]) => ({ label, usedPercent, resetAt })),
      ...options.usage,
    },
  };
}

const planUsage = (providers: ModelAuthStatusProvider[]) => ({
  modelAuthStatusResult: { ts: Date.now(), providers },
});
const assistant = (overrides: Record<string, unknown>) => ({
  role: "assistant",
  content: "hello",
  provider: "openai",
  ...overrides,
});

const weekly = (provider: string, displayName: string, usedPercent: number) =>
  planProvider(provider, displayName, [["Week", usedPercent]]);

beforeAll(async () => {
  await Promise.all([
    ChatComposerContextPanel.preload(),
    import("./components/chat-composer-quota-metrics.tsx"),
  ]);
});

afterEach(async () => {
  await resetComposerFixture();
});

describe("renderChatComposer context usage", () => {
  it("reads provider costs only while the usage popover is open", () => {
    let costReads = 0;
    const message = (output: number) => ({
      role: "assistant",
      provider: "example",
      get cost() {
        costReads += 1;
        return { output };
      },
    });
    const [messages, setMessages] = createSignal([message(0.01)]);
    const view = mountSolid(() =>
      createComponent(ContextNotice, {
        session: sessionRow({ estimatedCostUsd: 0.03 }),
        get messages() {
          return messages();
        },
      }),
    );
    flush();
    const toggle = () => {
      view.container.querySelector<HTMLElement>(".context-usage summary")!.click();
      flush();
    };
    try {
      expect(costReads).toBe(0);
      toggle();
      expect(view.container.textContent).toContain("$0.03");
      expect(statsTitle(view.container)).toBe("Output $0.01");
      expect(costReads).toBe(1);
      toggle();
      setMessages([message(0.02)]);
      flush();
      expect(costReads).toBe(1);
      toggle();
      expect(view.container.textContent).toContain("$0.03");
      expect(statsTitle(view.container)).toBe("Output $0.02");
      expect(costReads).toBe(2);
    } finally {
      view.unmount();
    }
  });

  it("uses the last-run prompt budget with fresh usage", () => {
    const container = renderComposer({
      session: {
        updatedAt: 2,
        totalTokens: 160_000,
        totalTokensFresh: true,
        contextBudgetStatus: contextBudgetStatusFixture(),
      },
    });
    expect(contextRingFor(container)?.getAttribute("title")).toBe("Context: 89% used");
    expect(part(container, "context-value")?.textContent).toContain("180k");
    expect(part(container, "header .oc-menu-heading__label")?.textContent).toBe("Prompt budget");
    expect(contextRingFor(container)?.classList.contains("context-ring--warning")).toBe(true);
  });

  it("does not reuse a global row owned by another agent", () => {
    const session = sessionRow({
      key: "global",
      kind: "global",
      totalTokens: 46_000,
    });
    const container = renderComposer({
      sessionKey: "global",
      currentAgentId: "work",
      selectedSession: undefined,
      sessions: { sessions: [session], defaults: { contextTokens: 200_000 } } as never,
    });

    expect(contextRingFor(container)?.getAttribute("aria-label") ?? null).toBe(null);
  });

  it.each([false, true])(
    "does not borrow the default model's capacity when session capacity is unknown (plan usage: %s)",
    async (withPlanUsage) => {
      const session = sessionRow({
        modelProvider: "openai",
        model: "selected-model",
        totalTokens: 46_000,
        totalTokensFresh: true,
        contextTokens: undefined,
      });
      const container = renderComposer({
        selectedSession: session,
        sessions: {
          ts: 1,
          path: "",
          count: 1,
          sessions: [session],
          defaults: {
            modelProvider: "openai",
            model: "default-model",
            contextTokens: 200_000,
          },
        },
        providerUsage: withPlanUsage ? planUsage([weekly("openai", "OpenAI", 72)]) : undefined,
      });

      expect(part(container, "context-value")).toBeNull();
      const ring = contextRingFor(container);
      if (withPlanUsage) {
        expect(ring?.getAttribute("aria-label")).toBe("Usage remaining");
        await waitForSolid(() => expect(part(container, "limit")?.textContent).toContain("72%"));
      } else {
        expect(ring).toBeNull();
      }
    },
  );

  it.each(["automatic", "unmeasured", "no-quota", "expired", "mixed"])(
    "hides subscription cost estimates when quota identity is %s",
    (scenario) => {
      const provider = planProvider("anthropic", "Claude", [["Week", 10]]);
      if (scenario === "unmeasured") {
        delete provider.usage?.authProfileId;
      } else if (scenario === "no-quota" || scenario === "expired") {
        delete provider.usage;
      }
      if (scenario === "expired") {
        provider.status = "expired";
        provider.profiles[0]!.status = "expired";
      }
      if (scenario === "mixed") {
        provider.profiles.push({ profileId: "anthropic:api", type: "api_key", status: "static" });
      }
      const container = renderComposer({
        authProfileId: scenario === "automatic" || scenario === "mixed" ? null : "anthropic",
        session: { modelProvider: "anthropic", estimatedCostUsd: 0.02 },
        providerUsage: planUsage([provider]),
      });
      expect(part(container, "usage")?.textContent).not.toContain("Cost");
      expect(part(container, "usage")?.textContent).not.toContain("$0.02");
      if (scenario !== "no-quota" && scenario !== "expired") {
        expect(container.textContent).toContain("Quota account unknown");
      }
    },
  );

  it("deduplicates provider aliases and hides cost estimates for subscriptions", async () => {
    const resetAt = Date.now() + 2 * 3_600_000 + 45_000;
    const windows: [string, number, number?][] = [
      ["5h", 21.6, resetAt],
      ["Week", 25],
      ["Fable", 92],
    ];
    const usage = {
      plan: "Max (20x)",
      billing: [{ type: "budget" as const, used: 157.85, limit: 400, unit: "USD" }],
    };
    const container = renderComposer({
      session: {
        estimatedCostUsd: 0.02,
        model: "claude-fable-5",
        modelProvider: "anthropic",
      },
      messages: [{ role: "user", content: "hi" }],
      providerUsage: planUsage([
        planProvider("anthropic", "Claude", windows, { usage }),
        planProvider("claude-cli", "Claude", windows, {
          usage: { ...usage, providerId: "anthropic" },
        }),
      ]),
    });

    expect(container.querySelectorAll(".context-usage__tray")).toHaveLength(1);
    expect(part(container, "plan-badge")?.textContent).toBe("Max (20x)");
    await waitForSolid(() =>
      expect(container.querySelectorAll('[role="progressbar"]')).toHaveLength(4),
    );
    const limits = [...container.querySelectorAll(".context-usage__limit")];
    expect(textContents(container, ".context-usage__limit-label")).toEqual([
      "5-hour",
      "Weekly",
      "Fable",
      "Usage credits",
    ]);
    expect(textContents(container, ".context-usage__limit-value")).toEqual([
      "22%",
      "25%",
      "92%",
      "$157.85 of $400.00",
    ]);
    expect(
      limits
        .slice(0, 3)
        .every((row) =>
          row
            .querySelector(".context-usage__limit-reset")
            ?.getAttribute("title")
            ?.startsWith("Resets "),
        ),
    ).toBe(true);
    expect(limits[3]?.querySelector(".context-usage__limit-reset")).toBeNull();
    expect(part(container, "usage")).not.toBeNull();
    expect(part(container, "usage")?.textContent).not.toContain("Cost");
  });

  it("keeps distinct subscription accounts separate when selecting a provider", async () => {
    const providers = ["anthropic", "claude-cli"].map((id, index) =>
      planProvider(id, "Claude", [["5h", 10]], {
        usage: {
          providerId: "anthropic",
          accountEmail: ["work@example.com", "personal@example.com"][index],
        },
      }),
    );
    for (const [index, modelProvider] of ["anthropic", "claude-cli"].entries()) {
      const container = renderComposer({
        session: { modelProvider },
        providerUsage: planUsage(providers),
      });
      expect(textContents(container, ".context-usage__account")).toEqual([
        ["work@example.com", "personal@example.com"][index],
      ]);
      await waitForSolid(() =>
        expect(textContents(container, ".context-usage__limit-value")).toEqual(["10%"]),
      );
    }
  });

  it("omits empty or invalid subscription quotas and clamps displayed window usage", async () => {
    const providers = [
      planProvider("anthropic", "Claude", []),
      planProvider("openrouter", "Claude", [], {
        usage: {
          billing: [
            { type: "balance", amount: 10, unit: "USD" },
            { type: "budget", used: 5, limit: 0, unit: "USD" },
          ],
        },
      }),
      planProvider("openai", "Claude", [
        ["  Week  ", 140],
        [" Fractional ", 32.7],
        ["Negative", -10],
      ]),
    ];
    for (const modelProvider of ["anthropic", "openrouter", "openai"]) {
      const container = renderComposer({
        session: { modelProvider },
        providerUsage: planUsage(providers),
      });
      await waitForSolid(() =>
        expect(textContents(container, ".context-usage__limit-value")).toEqual(
          modelProvider === "openai" ? ["100%", "33%", "0%"] : [],
        ),
      );
      expect(textContents(container, ".context-usage__limit-label")).toEqual(
        modelProvider === "openai" ? ["Weekly", "Fractional", "Negative"] : [],
      );
      expect(container.querySelectorAll(".context-usage__tray")).toHaveLength(
        modelProvider === "openai" ? 1 : 0,
      );
    }
  });

  it("does not take a provider from transcript replies", () => {
    const session = sessionRow({
      model: "gateway-injected",
      modelProvider: "openclaw",
      estimatedCostUsd: 0.03,
    });
    const composerProps = {
      messages: [
        { role: "user", content: "hi" },
        assistant({ cost: { input: 0.01, output: 0.02 }, responseModel: "gpt-5.5" }),
      ],
      selectedSession: session,
      providerUsage: planUsage([weekly("anthropic", "Claude", 25), weekly("openai", "OpenAI", 72)]),
    };
    const providerNames = (container: HTMLElement) =>
      [...container.querySelectorAll(".context-usage__identity .provider-brand-icon")].map((row) =>
        row.getAttribute("data-provider-icon"),
      );

    const container = renderComposer(composerProps);

    expect(providerNames(container)).toEqual([]);
    expect(statsTitle(container)).toBe("Input $0.01 · Output $0.02");

    session.modelProvider = undefined;
    expect(providerNames(renderComposer(composerProps))).toEqual([]);
  });

  it("selects the authoritative account regardless of response order", async () => {
    const first = planProvider("openai", "OpenAI", [["Week", 10]], {
      usage: { authProfileId: "openai:one", accountEmail: "first@example.test" },
    });
    const second = planProvider("openai", "OpenAI", [["Week", 80]], {
      usage: { authProfileId: "openai:two", accountEmail: "second@example.test" },
    });
    for (const providers of [
      [first, second],
      [second, first],
    ]) {
      const container = renderComposer({
        session: { modelProvider: "openai" },
        authProfileId: "openai:two",
        providerUsage: planUsage(providers),
      });
      expect(container.textContent).toContain("second@example.test");
      await waitForSolid(() => expect(container.textContent).toContain("80%"));
      expect(container.textContent).not.toContain("first@example.test");
    }
  });

  const nativeClaudeRow = (authProfileId?: string): ModelAuthStatusProvider => ({
    provider: "claude-cli",
    displayName: "Claude CLI",
    status: "ok",
    profiles: [],
    nativeAuth: { kind: "subscription", plan: "Max" },
    usage: {
      providerId: "anthropic",
      ...(authProfileId ? { authProfileId } : {}),
      windows: [{ label: "Week", usedPercent: 42 }],
    },
  });
  const nativeSelection: ChatAccountSelection = {
    kind: "native",
    label: "Claude Code sign-in",
    authProfileId: "anthropic:claude-cli",
  };

  it("shows the native Claude login's quota when the session uses that login", async () => {
    const container = renderComposer({
      session: { modelProvider: "anthropic" },
      accountSelection: nativeSelection,
      providerUsage: planUsage([nativeClaudeRow("anthropic:claude-cli")]),
    });
    await waitForSolid(() => expect(container.textContent).toContain("42%"));
    expect(container.textContent).toContain("Week");
    expect(container.textContent).not.toContain("Quota account unknown");
  });

  it.each([
    ["automatic selection", { kind: "automatic", label: "Automatic" }, "anthropic:claude-cli"],
    ["an unattributed reading", nativeSelection, undefined],
  ] as const)("keeps native Claude quota hidden for %s", (_case, accountSelection, attributed) => {
    const container = renderComposer({
      session: { modelProvider: "anthropic" },
      accountSelection,
      providerUsage: planUsage([nativeClaudeRow(attributed)]),
    });
    expect(container.textContent).not.toContain("42%");
    expect(container.textContent).not.toContain("Quota account unknown");
  });

  it("does not guess a quota account from provider response order", () => {
    const first = planProvider("openai", "OpenAI", [["Week", 10]], {
      usage: { accountEmail: "first@example.test" },
    });
    const second = planProvider("openai", "OpenAI", [["Week", 80]], {
      usage: { accountEmail: "second@example.test" },
    });
    for (const providers of [
      [first, second],
      [second, first],
    ]) {
      const container = renderComposer({
        session: { modelProvider: "openai", contextTokens: 200_000, totalTokens: 10_000 },
        authProfileId: null,
        providerUsage: planUsage(providers),
      });
      expect(container.textContent).toContain("Quota account unknown");
      expect(container.textContent).not.toContain("first@example.test");
      expect(container.textContent).not.toContain("second@example.test");
    }
  });

  it("keeps context, token, and cost details when only unrelated plan usage exists", () => {
    const container = renderComposer({
      session: {
        inputTokens: 800,
        outputTokens: 200,
        totalTokens: 46_000,
        estimatedCostUsd: 0.03,
        modelProvider: "openai",
      },
      providerUsage: planUsage([
        planProvider("github-copilot", "Copilot", [["Day", 41]], { type: "token" }),
      ]),
    });

    const popoverText = part(container, "popover")?.textContent ?? "";
    expect(part(container, "tray")).toBeNull();
    expect(popoverText).not.toContain("Copilot");
    for (const text of ["Context window", "Latest run", "Cost", "$0.03"]) {
      expect(popoverText).toContain(text);
    }
  });

  it("leaves calls without a cache split out of the run cache rate", () => {
    const unmeasured = (state: string) =>
      assistant({
        usage: { input: 1_000, cacheRead: 0, cacheWrite: 0, cacheTelemetry: { state } },
      });
    const run = (...calls: unknown[]) =>
      part(
        renderComposer({
          session: { estimatedCostUsd: 0.01 },
          messages: [{ role: "user", content: "hi" }, ...calls],
        }),
        'usage [data-chat-usage-row="run"]',
      )?.textContent;
    const measured = assistant({ usage: { input: 10, cacheRead: 990, cacheWrite: 0 } });
    const missing = assistant({ usage: { input: 1_000, cacheWrite: 0 } });
    expect(run(missing)).not.toContain("%");
    expect(run(missing, measured)).toContain("99.00%");
    expect(run(measured, unmeasured("available"))).toContain("49.50%");
    expect(run(measured, unmeasured("unavailable"))).toContain("99.00%");
    expect(run(unmeasured("unavailable"))).not.toContain("%");
  });

  it("keeps measured cache hits without borrowing interrupted call costs", () => {
    const messages = [
      { role: "user", content: "hi" },
      assistant({
        usage: { input: 10, cacheRead: 990, cacheWrite: 0 },
        cost: { input: 0.01, output: 0.02 },
      }),
      assistant({
        usage: { input: 1000, usageReport: { state: "unavailable" } },
        cost: { output: 9 },
      }),
    ];
    const selector = '[data-chat-usage-row="run"] [role="cell"]';
    const priced = renderComposer({
      session: { estimatedCostUsd: 0.03 },
      messages,
    });
    expect(textContents(priced, selector)).toEqual(["99.00%", "$0.03"]);
    expect(statsTitle(priced)).toBeUndefined();
    const unknown = renderComposer({ session: {}, messages });
    expect(textContents(unknown, selector)).toEqual(["99.00%"]);
    expect(statsTitle(unknown)).toBeUndefined();
  });

  it("uses measured tokens inside a mixed turn and keeps the most recent cost breakdown", () => {
    const messages = [
      { role: "user", content: "hi" },
      assistant({
        usage: { input: 1000, cacheRead: 0, cacheTelemetry: { state: "unavailable" } },
        cost: { output: 9 },
      }),
      assistant({
        usage: {
          input: 110,
          cacheRead: 90,
          cacheWrite: 0,
          cacheTelemetry: { state: "unavailable" },
          cacheUnmeasuredInput: 100,
          cost: { input: 0.01, output: 1 },
        },
        cost: { output: 0.02 },
      }),
    ];
    const view = renderComposer({ session: { estimatedCostUsd: 0.03 }, messages });
    expect(textContents(view, '[data-chat-usage-row="run"] [role="cell"]')).toEqual([
      "90.00%",
      "$0.03",
    ]);
    expect(statsTitle(view)).toBe("Input $0.01 · Output $0.02");
  });

  it("omits the cost tooltip when every recorded cost is zero", () => {
    const container = renderComposer({
      session: { estimatedCostUsd: 0 },
      messages: [
        { role: "user", content: "hi" },
        assistant({
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          responseModel: "gpt-zero",
        }),
        assistant({
          model: "gateway-injected",
          provider: "openclaw",
          usage: { cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
        }),
      ],
    });

    expect(part(container, 'usage [role="cell"][title]')).toBeNull();
    expect(part(container, "usage")?.textContent).toContain("$0.00");
  });

  it("offers a secondary Compact beside View context in every popover state", () => {
    const onCompact = vi.fn();
    const highUsage = { totalTokens: 190_000 };
    const state = (overrides: ComposerOverrides & { session?: Partial<GatewaySessionRow> }) => {
      const button = compactButton(renderComposer({ session: highUsage, onCompact, ...overrides }));
      return (
        button && {
          label: button.textContent,
          filled: button.classList.contains("chat-context__compact--high"),
          disabled: button.disabled,
          busy: button.getAttribute("aria-busy"),
          title: button.title,
        }
      );
    };
    const ready = {
      label: "Compact",
      filled: false,
      disabled: false,
      busy: null,
      title: "Summarizes older messages to free up space.",
    };

    expect(compactButton(renderComposer({ session: highUsage }))).toBeNull();
    for (const session of [
      { totalTokens: 40_000 },
      highUsage,
      { ...highUsage, totalTokensFresh: false },
    ]) {
      expect(state({ session })).toEqual(ready);
    }
    expect(state({ runActive: true })).toEqual({
      ...ready,
      disabled: true,
      title: "Available after this reply finishes.",
    });
    expect(state({ connected: false })).toEqual({ ...ready, disabled: true });
    expect(
      state({
        runActive: true,
        compactionStatus: { phase: "active", runId: "run-1", startedAt: 1, completedAt: null },
      }),
    ).toEqual({ ...ready, label: "Compacting", disabled: true, busy: "true" });
    expect(onCompact).not.toHaveBeenCalled();
  });

  it("keeps the popover open and busy until the compaction request settles", async () => {
    const pending = createDeferred();
    const onCompact = vi.fn(() => pending.promise);
    const container = renderComposer({
      session: { totalTokens: 190_000 },
      onCompact,
    });
    const details = container.querySelector<HTMLDetailsElement>(".context-usage details")!;
    const button = compactButton(container)!;
    try {
      button.click();
      await waitForSolid(() => {
        expect(button.disabled).toBe(true);
        expect(button.textContent).toBe("Compacting");
      });
      button.click();
      expect(onCompact).toHaveBeenCalledOnce();
      expect(details.open).toBe(true);
    } finally {
      pending.resolve();
    }
    await waitForSolid(() => expect(button.textContent).toBe("Compact"));
    expect(button.disabled).toBe(false);
    expect(details.open).toBe(true);
  });

  it("warns on fresh high usage but keeps stale usage approximate", () => {
    for (const totalTokensFresh of [undefined, false]) {
      const container = renderComposer({
        session: {
          totalTokens: 190_000,
          ...(totalTokensFresh === false ? { totalTokensFresh } : {}),
        },
      });
      const ring = contextRingFor(container);
      expect(ring?.getAttribute("aria-label")).toBe(
        totalTokensFresh === false
          ? "Session context usage: ~190k of 200k (~95%)"
          : "Session context usage: 190k of 200k (95%)",
      );
      expect(ring?.classList.contains("context-ring--warning")).toBe(totalTokensFresh !== false);
      if (totalTokensFresh !== false) {
        expect(container.textContent).not.toContain("Compact");
      }
    }
  });

  it("shows the prompt cache time as a usage row, never beside the ring", () => {
    const now = Date.now();
    const cacheRow = (root: ParentNode) =>
      root.querySelector('.context-usage__usage [data-chat-usage-row="prompt-cache"]');
    const cell = (root: ParentNode) => cacheRow(root)?.querySelector<HTMLElement>('[role="cell"]');

    const warm = renderComposer({ session: { promptCacheExpiresAt: now + 3 * 60_000 + 12_000 } });
    expect(warm.querySelector(".context-usage > :not(details)")).toBeNull();
    expect(cacheRow(warm)?.querySelector('[role="rowheader"]')?.textContent).toBe("Prompt cache");
    expect(cell(warm)?.textContent).toMatch(/^warm for 3:1[12]$/);
    expect(cell(warm)?.tagName).toBe("B");

    const long = renderComposer({ session: { promptCacheExpiresAt: now + 2 * 3_600_000 } });
    expect(cell(long)?.textContent).toMatch(/^warm until \d/);

    for (const [overrides, text] of [
      [{ session: { promptCacheExpiresAt: now - 1 } }, "expired"],
      [{ session: { promptCacheExpiresAt: now + 60_000 }, runActive: true }, "—"],
    ] as const) {
      const container = renderComposer(overrides);
      expect(cell(container)?.textContent).toBe(text);
      expect(cell(container)?.tagName).toBe("SPAN");
    }
    expect(cacheRow(renderComposer({ session: {} }))).toBeNull();
  });
});
