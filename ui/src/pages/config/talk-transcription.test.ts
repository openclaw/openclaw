/* @vitest-environment jsdom */

import { afterEach, expect, it, vi } from "vitest";
import type { ApplicationContext } from "../../app/context.ts";
import type { SelectPicker } from "../../components/select-picker.ts";
import { t } from "../../i18n/index.ts";
import { configSettingId } from "../../lib/config-setting-id.ts";
import { cleanupSolid } from "../../test-helpers/mount-solid.ts";
import { flush, waitForSolid } from "../../test-helpers/solid-settle.ts";
import { createTalkMutationHarness } from "./talk.test-support.tsx";

afterEach(() => {
  cleanupSolid();
  document.body.replaceChildren();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

function useSplitMode(page: { configObject: Record<string, unknown> }) {
  page.configObject = { ...page.configObject, talk: { realtime: { mode: "stt-tts" } } };
}

it.each([
  { pluginId: "parakeet", providerWritable: false },
  { pluginId: "openclaw-parakeet", providerWritable: true },
  { pluginId: "parakeet-local", providerWritable: true },
])(
  "opens $pluginId from both Talk and Voice notes (editable: $providerWritable)",
  async ({ pluginId, providerWritable }) => {
    const openPage = vi.fn();
    const plugins = {
      registrations: () => [
        { pluginId, value: { id: "setup" }, host: { navigation: { openPage } } },
      ],
      subscribe: () => () => {},
      revision: 1,
    } as unknown as ApplicationContext["plugins"];
    const { page } = createTalkMutationHarness({
      plugins,
      schema: providerWritable
        ? {
            properties: {
              talk: { properties: { transcription: { properties: { provider: {} } } } },
            },
          }
        : undefined,
      navigate: vi.fn(),
      catalogRequest: (_index, catalog) => ({
        ...catalog,
        transcription: {
          source: "streaming",
          ready: false,
          activeProvider: "parakeet",
          providers: [{ id: "parakeet", label: "Parakeet", configured: false }],
          mediaProviders: [{ id: "parakeet", label: "Parakeet", configured: false }],
        },
      }),
    });
    page.configObject = {
      talk: { realtime: { mode: "stt-tts" } },
      tools: {
        media: {
          models: [{ provider: "parakeet", model: "local", capabilities: ["audio"] }],
          audio: { preferredModel: "parakeet/local" },
        },
      },
    };
    const buttons = await waitForSolid(() => {
      const found = [...page.querySelectorAll("button")].filter(
        (button) => button.textContent === t("talkPage.transcription.setUp"),
      );
      expect(found).toHaveLength(2);
      return found;
    });
    buttons.forEach((button) => button.click());
    expect(openPage).toHaveBeenCalledTimes(2);
    expect(openPage).toHaveBeenCalledWith({ id: "setup" });
  },
);

it("reports the chosen speech-to-text provider as not ready and links to Models", async () => {
  const navigate = vi.fn();
  const { page } = createTalkMutationHarness({
    navigate,
    catalogRequest: (_index, catalog) => ({
      ...catalog,
      transcription: {
        source: "media-understanding",
        ready: true,
        activeProvider: "openai",
        providers: [
          { id: "openai", label: "OpenAI", configured: true },
          { id: "openrouter", label: "OpenRouter", configured: false },
        ],
      },
    }),
  });
  page.configObject = {
    ...page.configObject,
    talk: { ...(page.configObject.talk as object), realtime: { mode: "stt-tts" } },
    tools: {
      media: {
        models: [
          { provider: "openai", model: "gpt-4o-transcribe", capabilities: ["audio"] },
          {
            provider: "openrouter",
            model: "openai/whisper-large-v3-turbo",
            capabilities: ["audio"],
          },
        ],
        audio: { preferredModel: "openrouter/openai/whisper-large-v3-turbo" },
      },
    },
  };
  await waitForSolid(() =>
    expect(page.textContent).toContain(
      t("talkPage.transcription.providerNotReadyDescription", { provider: "OpenRouter" }),
    ),
  );
  const open = [...page.querySelectorAll("button")].find(
    (button) => button.textContent === t("talkPage.transcription.openModels"),
  );
  open!.click();
  expect(navigate).toHaveBeenCalledWith("model-providers", { search: "?provider=openrouter" });
});

it("names the provider Talk falls back to when the preferred model is not ready", async () => {
  const { page } = createTalkMutationHarness({
    navigate: vi.fn(),
    catalogRequest: (_index, catalog) => ({
      ...catalog,
      transcription: {
        source: "media-understanding",
        ready: true,
        activeProvider: "openai",
        providers: [
          { id: "openai", label: "OpenAI", configured: true },
          { id: "openrouter", label: "OpenRouter", configured: false },
        ],
      },
    }),
  });
  page.configObject = {
    ...page.configObject,
    talk: { ...(page.configObject.talk as object), realtime: { mode: "stt-tts" } },
    tools: {
      media: {
        models: [
          { provider: "openai", model: "gpt-4o-transcribe", capabilities: ["audio"] },
          {
            provider: "openrouter",
            model: "openai/whisper-large-v3-turbo",
            capabilities: ["audio"],
          },
        ],
        audio: { preferredModel: "openrouter/openai/whisper-large-v3-turbo" },
      },
    },
  };
  const statusRow = () =>
    [...page.querySelectorAll<HTMLElement>("section.settings-section")]
      .find(
        (section) => section.querySelector("h2")?.textContent === t("talkPage.transcription.title"),
      )
      ?.querySelector<HTMLElement>(".settings-row");
  // Talk runs on the OpenAI fallback, not on the OpenRouter model the picker shows.
  await waitForSolid(() =>
    expect(statusRow()?.textContent).toContain(
      t("talkPage.transcription.talkUsesFallback", { provider: "OpenAI" }),
    ),
  );
  expect(statusRow()?.textContent).not.toContain(t("talkPage.transcription.talkUsesVoiceNotes"));
  expect(statusRow()?.textContent).toContain(t("talkPage.status.ready"));
  expect(page.textContent).toContain(
    t("talkPage.transcription.providerNotReadyDescription", { provider: "OpenRouter" }),
  );
});

it("says Talk uses the voice notes model when that model is the one in use", async () => {
  const { page } = createTalkMutationHarness({
    navigate: vi.fn(),
    catalogRequest: (_index, catalog) => ({
      ...catalog,
      transcription: {
        source: "media-understanding",
        ready: true,
        activeProvider: "openai",
        providers: [{ id: "openai", label: "OpenAI", configured: true }],
      },
    }),
  });
  page.configObject = {
    ...page.configObject,
    talk: { ...(page.configObject.talk as object), realtime: { mode: "stt-tts" } },
    tools: {
      media: {
        models: [{ provider: "openai", model: "gpt-4o-transcribe", capabilities: ["audio"] }],
        audio: { preferredModel: "openai/gpt-4o-transcribe" },
      },
    },
  };
  await waitForSolid(() =>
    expect(page.textContent).toContain(t("talkPage.transcription.talkUsesVoiceNotes")),
  );
});

it("shows the Talk catalog without waiting for Models", async () => {
  const { page } = createTalkMutationHarness({
    navigate: vi.fn(),
    // Models never answers in this run.
    modelAuthStatus: new Promise(() => {}),
    catalogRequest: (_index, catalog) => ({
      ...catalog,
      transcription: {
        source: "streaming",
        ready: true,
        activeProvider: "openai",
        providers: [],
        mediaProviders: [],
      },
    }),
  });
  useSplitMode(page);
  await waitForSolid(() =>
    expect(page.textContent).toContain(
      t("talkPage.transcription.talkVoiceCall", { provider: "OpenAI" }),
    ),
  );
});

it.each([
  { mediaReady: false, warns: true },
  { mediaReady: true, warns: false },
])(
  "checks the picked model against voice-note readiness when Talk streams (media ready: $mediaReady)",
  async ({ mediaReady, warns }) => {
    const { page } = createTalkMutationHarness({
      navigate: vi.fn(),
      catalogRequest: (_index, catalog) => ({
        ...catalog,
        transcription: {
          source: "streaming",
          ready: true,
          activeProvider: "openai",
          // The streaming Deepgram entry's readiness is the opposite of the
          // voice-note one, so only a check against mediaProviders passes.
          providers: [
            { id: "openai", label: "OpenAI", configured: true },
            { id: "deepgram", label: "Deepgram Streaming", configured: !mediaReady },
          ],
          mediaProviders: [{ id: "deepgram", label: "deepgram", configured: mediaReady }],
        },
      }),
    });
    page.configObject = {
      ...page.configObject,
      talk: { realtime: { mode: "stt-tts" } },
      tools: {
        media: {
          models: [{ provider: "deepgram", model: "nova-3", capabilities: ["audio"] }],
          audio: { preferredModel: "deepgram/nova-3" },
        },
      },
    };
    await waitForSolid(() =>
      expect(page.textContent).toContain(
        t("talkPage.transcription.talkVoiceCall", { provider: "OpenAI" }),
      ),
    );
    // The Voice notes row carries the picker, its readiness and the key hint.
    const modelRow = [...page.querySelectorAll<HTMLElement>(".settings-row")].find((row) =>
      row.textContent?.startsWith(t("talkPage.transcription.voiceNotesTitle")),
    );
    expect(modelRow?.textContent).toContain(
      t(warns ? "talkPage.transcription.providerNotReady" : "talkPage.status.ready"),
    );
    expect(
      modelRow?.textContent?.includes(
        t("talkPage.transcription.providerNotReadyDescription", { provider: "Deepgram" }),
      ),
    ).toBe(warns);
    expect(
      [...(modelRow?.querySelectorAll("button") ?? [])].some(
        (button) => button.textContent === t("talkPage.transcription.openModels"),
      ),
    ).toBe(warns);
    expect(page.textContent).not.toContain("Preferred model");
  },
);

it("does not check the picked model against providers of an unreported path", async () => {
  const { page } = createTalkMutationHarness({
    navigate: vi.fn(),
    catalogRequest: (_index, catalog) => ({
      ...catalog,
      // No `source`: the catalog does not say these providers serve voice notes.
      transcription: {
        ready: true,
        activeProvider: "openai",
        providers: [{ id: "deepgram", label: "Deepgram Streaming", configured: false }],
      },
    }),
  });
  page.configObject = {
    ...page.configObject,
    talk: { ...(page.configObject.talk as object), realtime: { mode: "stt-tts" } },
    tools: {
      media: {
        models: [{ provider: "deepgram", model: "nova-3", capabilities: ["audio"] }],
        audio: { preferredModel: "deepgram/nova-3" },
      },
    },
  };
  await waitForSolid(() =>
    expect(page.textContent).toContain(t("talkPage.transcription.voiceNotesTitle")),
  );
  expect(page.textContent).not.toContain(t("talkPage.transcription.providerNotReady"));
});

it("does not call an unavailable speech-to-text provider a missing key", async () => {
  const { page } = createTalkMutationHarness({
    navigate: vi.fn(),
    catalogRequest: (_index, catalog) => ({
      ...catalog,
      transcription: {
        source: "media-understanding",
        ready: false,
        providers: [{ id: "anthropic", label: "Anthropic", configured: false }],
      },
    }),
  });
  page.configObject = {
    ...page.configObject,
    talk: { ...(page.configObject.talk as object), realtime: { mode: "stt-tts" } },
    tools: {
      media: {
        models: [{ provider: "anthropic", model: "claude-opus-5-5", capabilities: ["audio"] }],
        audio: { preferredModel: "anthropic/claude-opus-5-5" },
      },
    },
  };
  await waitForSolid(() =>
    expect(page.textContent).toContain(
      t("talkPage.transcription.providerNotReadyDescription", { provider: "Anthropic" }),
    ),
  );
  expect(page.textContent).not.toContain("No Anthropic key");
});

it("rejects a malformed custom speech-to-text model without changing the preference", async () => {
  const { page, runtimeConfig } = createTalkMutationHarness();
  const picker = await waitForSolid(() => {
    const found = [...page.querySelectorAll<SelectPicker>("openclaw-select-picker")].find(
      (candidate) => candidate.params.label === t("talkPage.transcription.modelTitle"),
    );
    expect(found).toBeDefined();
    return found!;
  });
  picker.params.onChange("openrouter/");
  flush();
  const audioWrites = () =>
    runtimeConfig.patchForm.mock.calls.filter(([path]) => path[0] === "tools");
  expect(audioWrites()).toEqual([]);
  expect(page.textContent).toContain(
    t("talkPage.transcription.invalidModel", { value: "openrouter/" }),
  );

  picker.params.onChange("openrouter/openai/whisper-large-v3-turbo");
  flush();
  expect(audioWrites().map(([path]) => path.join("."))).toEqual([
    "tools.media.models.0",
    "tools.media.audio.preferredModel",
  ]);
  expect(page.textContent).not.toContain(
    t("talkPage.transcription.invalidModel", { value: "openrouter/" }),
  );
});

it("does not report a ready provider-less transcription route as unconfigured", async () => {
  const { page } = createTalkMutationHarness({
    catalogRequest: (_index, catalog) => ({
      ...catalog,
      transcription: { source: "media-understanding", ready: true, providers: [] },
    }),
  });
  page.configObject = {
    ...page.configObject,
    talk: { ...(page.configObject.talk as object), realtime: { mode: "stt-tts" } },
    tools: {
      media: {
        models: [
          {
            type: "cli",
            command: "whisper",
            args: ["{{AttachmentPath}}"],
            capabilities: ["audio"],
          },
        ],
      },
    },
  };
  const statusRow = () =>
    [...page.querySelectorAll<HTMLElement>("section.settings-section")]
      .find(
        (section) => section.querySelector("h2")?.textContent === t("talkPage.transcription.title"),
      )
      ?.querySelector<HTMLElement>(".settings-row");
  await waitForSolid(() => expect(statusRow()?.textContent).toContain(t("talkPage.status.ready")));
  expect(statusRow()?.textContent).toContain(t("talkPage.transcription.talkUsesVoiceNotes"));
});

it.each([
  { source: "streaming", activeProvider: "openai", button: "talkPage.transcription.change" },
  { source: "streaming-auto", activeProvider: "deepgram", button: "talkPage.transcription.change" },
  { source: "streaming-auto", activeProvider: undefined, button: "talkPage.transcription.setUp" },
] as const)(
  "sends the Talk row to Voice Call settings, where every streaming key is read ($source, $activeProvider)",
  async ({ source, activeProvider, button }) => {
    const navigate = vi.fn();
    const { page } = createTalkMutationHarness({
      navigate,
      catalogRequest: (_index, catalog) => ({
        ...catalog,
        transcription: {
          source,
          ready: activeProvider !== undefined,
          ...(activeProvider ? { activeProvider } : {}),
          providers: [],
          mediaProviders: [],
        },
      }),
    });
    useSplitMode(page);
    const talkRow = () =>
      [...page.querySelectorAll<HTMLElement>(".settings-row")].find(
        (row) =>
          row.querySelector(".settings-row__title")?.textContent === t("talkPage.provider.title"),
      );
    const buttons = await waitForSolid(() => {
      const found = [...(talkRow()?.querySelectorAll("button") ?? [])];
      expect(found.map((candidate) => candidate.textContent)).toEqual([t(button)]);
      return found;
    });
    buttons[0]!.click();
    // A Models key cannot enable Deepgram streaming, so the row never links there.
    expect(navigate).toHaveBeenCalledWith("plugin-settings", {
      pathname: "/settings/plugins/voice-call",
      search: "",
      hash: "#configuration",
    });
  },
);

it("does not send a Talk-named provider to Voice Call settings", async () => {
  const { page } = createTalkMutationHarness({
    catalogRequest: (_index, catalog) => ({
      ...catalog,
      transcription: {
        source: "talk",
        ready: true,
        activeProvider: "deepgram",
        providers: [],
        mediaProviders: [],
      },
    }),
  });
  useSplitMode(page);
  const talkRow = () =>
    [...page.querySelectorAll<HTMLElement>(".settings-row")].find(
      (row) =>
        row.querySelector(".settings-row__title")?.textContent === t("talkPage.provider.title"),
    );
  await waitForSolid(() =>
    expect(talkRow()?.textContent).toContain(
      t("talkPage.transcription.talkUses", { provider: "Deepgram" }),
    ),
  );
  expect(talkRow()?.querySelectorAll("button")).toHaveLength(0);
});

it("sends the Talk row to AI Agents settings when the voice model chose its provider", async () => {
  const navigate = vi.fn();
  const { page } = createTalkMutationHarness({
    navigate,
    catalogRequest: (_index, catalog) => ({
      ...catalog,
      transcription: {
        source: "voice-model",
        ready: true,
        activeProvider: "openai",
        providers: [],
      },
    }),
  });
  useSplitMode(page);
  const change = await waitForSolid(() => {
    const found = [...page.querySelectorAll("button")].find(
      (candidate) => candidate.textContent === t("talkPage.transcription.change"),
    );
    expect(found).toBeDefined();
    return found!;
  });
  change.click();
  expect(navigate).toHaveBeenCalledWith("ai-agents", { search: "?section=agents" });
});

it.each([
  { provider: "deepgram", model: "nova-3", label: "Deepgram", inModels: false },
  {
    provider: "openrouter",
    model: "openai/whisper-large-v3-turbo",
    label: "OpenRouter",
    inModels: true,
  },
])(
  "links a voice-notes key to Models only when Models can add it ($provider)",
  async ({ provider, model, label, inModels }) => {
    const { page } = createTalkMutationHarness({
      navigate: vi.fn(),
      // Models lists model providers only; media-only Deepgram has no entry.
      modelAuthStatus: {
        ts: 1,
        providers: [],
        providerCapabilities: [
          { provider: "openai", apiKeySupported: true, quickApiKeySetup: true },
          { provider: "openrouter", apiKeySupported: true, quickApiKeySetup: true },
        ],
      },
      catalogRequest: (_index, catalog) => ({
        ...catalog,
        transcription: {
          source: "streaming",
          ready: true,
          activeProvider: "openai",
          providers: [],
          mediaProviders: [{ id: provider, label: provider, configured: false }],
        },
      }),
    });
    page.configObject = {
      ...page.configObject,
      talk: { realtime: { mode: "stt-tts" } },
      tools: {
        media: {
          models: [{ provider, model, capabilities: ["audio"] }],
          audio: { preferredModel: `${provider}/${model}` },
        },
      },
    };
    const voiceNotesRow = () =>
      [...page.querySelectorAll<HTMLElement>(".settings-row")].find((row) =>
        row.textContent?.startsWith(t("talkPage.transcription.voiceNotesTitle")),
      );
    const hint = inModels
      ? "talkPage.transcription.providerNotReadyDescription"
      : "talkPage.transcription.providerKeyOutsideModels";
    await waitForSolid(() =>
      expect(voiceNotesRow()?.textContent).toContain(t(hint, { provider: label })),
    );
    expect(
      [...(voiceNotesRow()?.querySelectorAll("button") ?? [])].some(
        (button) => button.textContent === t("talkPage.transcription.openModels"),
      ),
    ).toBe(inModels);
  },
);

it("keeps the Talk transcription provider editable when the catalog fails", async () => {
  const { page, runtimeConfig } = createTalkMutationHarness({
    schema: {
      properties: { talk: { properties: { transcription: { properties: { provider: {} } } } } },
    },
    catalogRequest: () => Promise.reject(new Error("catalog unavailable")),
  });
  page.configObject = {
    talk: { realtime: { mode: "stt-tts" }, transcription: { provider: "openai" } },
  };
  const input = () =>
    document
      .getElementById(configSettingId(["talk", "transcription", "provider"])!)
      ?.querySelector("input");
  await waitForSolid(() => expect(input()?.value).toBe("openai"));
  input()!.value = "deepgram";
  input()!.dispatchEvent(new Event("change", { bubbles: true }));
  expect(runtimeConfig.patchForm).toHaveBeenCalledWith(
    ["talk", "transcription", "provider"],
    "deepgram",
  );
});
