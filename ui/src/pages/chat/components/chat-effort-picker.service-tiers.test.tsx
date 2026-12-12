import { beforeEach, expect, it, onTestFinished, vi } from "vitest";
import type { ModelCatalogEntry } from "../../../api/types.ts";
import { resolveChatFastModeSelectState } from "../../../lib/chat/model-select-state.ts";
import { resolveChatThinkingSelectState } from "../../../lib/chat/thinking.ts";
import { mountSolid } from "../../../test-helpers/solid-render.tsx";
import { flush, waitForSolid } from "../../../test-helpers/solid-settle.ts";
import { ChatEffortPicker } from "./chat-effort-picker.tsx";

const host = document.createElement("div");
const summary = () => host.querySelector<HTMLElement>("summary")!;
beforeEach(() => {
  document.body.append(host);
  onTestFinished(() => host.remove());
});
async function openPicker() {
  summary().click();
  await waitForSolid(() =>
    expect(host.querySelector(".chat-controls__effort-menu")).not.toBeNull(),
  );
}

it("keeps Ultrafast selectable while showing and clearing a provider downgrade", async () => {
  const onFastModeSelect = vi.fn(async () => undefined);
  const model: ModelCatalogEntry = {
    id: "model",
    name: "Model",
    provider: "openai",
    available: true,
    supportsFastMode: true,
    supportsServiceTierRecovery: true,
    serviceTiers: ["priority", "ultrafast"],
  };
  const options = (
    fastMode: true | "ultrafast",
    serviceTierObservations?: ModelCatalogEntry["serviceTierObservations"],
  ): Parameters<typeof ChatEffortPicker>[0] => ({
    disabled: false,
    thinkingDisabled: false,
    sessionKey: "tier-observation",
    thinking: resolveChatThinkingSelectState({
      catalog: [],
      sessionKey: "tier-observation",
      sessionsResult: null,
    }),
    fastMode: resolveChatFastModeSelectState({
      catalog: [{ ...model, serviceTierObservations }],
      connected: true,
      currentModelOverride: "openai/model",
      fastModeTarget: { model: "model", modelProvider: "openai", fastMode },
      gatewayAvailable: true,
      loading: false,
      sessionsResult: null,
    }),
    onFastModeSelect,
    onThinkingSelect: vi.fn(async () => undefined),
  });
  const view = mountSolid(ChatEffortPicker, options("ultrafast"), host);
  const show = (
    fastMode: true | "ultrafast",
    observations?: ModelCatalogEntry["serviceTierObservations"],
  ) => {
    view.update(options(fastMode, observations));
    return host.querySelector<HTMLButtonElement>('[data-chat-speed-option="ultrafast"]')!;
  };
  const observation = { requestedTier: "ultrafast", responseTier: "priority" };
  await openPicker();
  const ultrafast = show("ultrafast", [observation]);
  expect([ultrafast.disabled, ultrafast.getAttribute("aria-checked")]).toEqual([false, "true"]);
  const downgrade = "Speed: Ultrafast · A recent request used priority instead of Ultrafast.";
  expect(summary().title).toBe(downgrade);
  expect(summary().getAttribute("aria-label")).toBe(downgrade);

  const unconfirmed = show("ultrafast", [{ requestedTier: "ultrafast" }]);
  expect([unconfirmed.disabled, unconfirmed.getAttribute("aria-checked")]).toEqual([false, "true"]);
  const unconfirmedLabel = "Speed: Ultrafast · A recent request didn’t confirm Ultrafast speed.";
  expect(summary().title).toBe(unconfirmedLabel);
  expect(summary().getAttribute("aria-label")).toBe(unconfirmedLabel);

  show(true, [observation]).click();
  expect(onFastModeSelect).toHaveBeenCalledWith("ultrafast", "tier-observation");
  expect(summary().title).toBe("Speed: Fast");

  const independent = [
    { requestedTier: "priority", responseTier: "default" },
    { requestedTier: "ultrafast", responseTier: "fast" },
  ];
  show(true, independent);
  expect(summary().title).toContain("A recent request used default instead of Fast.");
  show("ultrafast", independent);
  expect(summary().title).toContain("A recent request used fast instead of Ultrafast.");

  expect(show("ultrafast").getAttribute("aria-checked")).toBe("true");
  expect(summary().title).toBe("Speed: Ultrafast");
});

it("keeps an uncommitted reasoning preview when other picker props refresh", async () => {
  const media = window.matchMedia("(prefers-reduced-motion: reduce)");
  Object.defineProperty(media, "matches", { value: true });
  vi.spyOn(window, "matchMedia").mockReturnValue(media);
  onTestFinished(() => {
    vi.restoreAllMocks();
  });
  const onThinkingSelect = vi.fn(async () => undefined);
  const options = (active: boolean): Parameters<typeof ChatEffortPicker>[0] => ({
    disabled: false,
    thinkingDisabled: false,
    sessionKey: "reasoning-preview",
    thinking: resolveChatThinkingSelectState({
      catalog: [],
      sessionKey: "reasoning-preview",
      sessionsResult: null,
      session: {
        thinkingDefault: "high",
        thinkingLevels: ["low", "high", "xhigh"].map((id) => ({ id, label: id })),
      },
    }),
    fastMode: {
      active,
      currentOverride: active ? "on" : "off",
      persistedOverride: active ? "on" : "off",
      disabled: false,
      label: active ? "On" : "Off",
      nextValue: active ? "off" : "on",
      supported: true,
    },
    onFastModeSelect: async () => undefined,
    onThinkingSelect,
  });
  const view = mountSolid(ChatEffortPicker, options(false), host);
  await openPicker();
  const slider = host.querySelector<HTMLInputElement>("[data-chat-thinking-slider]")!;
  slider.value = "2";
  slider.dispatchEvent(new Event("input", { bubbles: true }));
  flush();
  expect(slider.getAttribute("aria-valuetext")).toBe("Extra high");
  view.update(options(true));
  expect(host.querySelector("[data-chat-thinking-slider]")).toBe(slider);
  expect([slider.value, slider.getAttribute("aria-valuetext")]).toEqual(["2", "Extra high"]);
  expect(onThinkingSelect).not.toHaveBeenCalled();
  slider.dispatchEvent(new Event("change", { bubbles: true }));
  expect(onThinkingSelect).toHaveBeenCalledExactlyOnceWith("xhigh", "reasoning-preview");
});

it.each([true, "auto"] as const)(
  "names a provider's declined Fast (saved %s) and lets Fast be chosen again to retry",
  async (savedFastMode) => {
    const onFastModeSelect = vi.fn(async () => undefined);
    const model: ModelCatalogEntry = {
      id: "claude-opus-5-5",
      name: "Claude Opus 5.5",
      provider: "anthropic",
      available: true,
      supportsFastMode: true,
    };
    mountSolid(
      ChatEffortPicker,
      {
        disabled: false,
        thinkingDisabled: false,
        sessionKey: "fast-declined",
        thinking: resolveChatThinkingSelectState({
          catalog: [],
          sessionKey: "fast-declined",
          sessionsResult: null,
        }),
        // The Gateway resolves a declined Fast to standard speed and names the reason.
        fastMode: resolveChatFastModeSelectState({
          catalog: [model],
          connected: true,
          currentModelOverride: "anthropic/claude-opus-5-5",
          fastModeTarget: {
            model: "claude-opus-5-5",
            modelProvider: "anthropic",
            fastMode: savedFastMode,
            effectiveFastMode: false,
            fastModeDeclinedReason: "extra_usage_disabled",
          },
          gatewayAvailable: true,
          loading: false,
          sessionsResult: null,
        }),
        onFastModeSelect,
        onThinkingSelect: vi.fn(async () => undefined),
      },
      host,
    );
    const declined =
      "Anthropic declined Fast: usage credits are turned off for this account. Choose Fast to try again.";
    expect(summary().title).toContain(declined);
    await openPicker();
    expect(host.querySelector("[data-chat-fast-declined]")?.textContent).toBe(declined);
    // The effective speed is Standard whatever the saved choice was.
    const standard = host.querySelector<HTMLButtonElement>('[data-chat-speed-option="off"]')!;
    expect(standard.getAttribute("aria-checked")).toBe("true");
    const fast = host.querySelector<HTMLButtonElement>('[data-chat-speed-option="on"]')!;
    expect(fast.getAttribute("aria-checked")).toBe("false");
    fast.click();
    expect(onFastModeSelect).toHaveBeenCalledWith("on", "fast-declined");
  },
);
