/* @vitest-environment jsdom */

import { afterEach, expect, it, vi } from "vitest";
import type { SelectPicker } from "../../components/select-picker.ts";
import { t } from "../../i18n/index.ts";
import { configSettingId } from "../../lib/config-setting-id.ts";
import { invalidateModelAuthStatusRequests } from "../../lib/model-auth-request-state.ts";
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

function keyEditor(provider: string) {
  return {
    ts: 1,
    providers: [],
    providerCapabilities: [{ provider, apiKeySupported: true, quickApiKeySetup: true }],
  };
}

function mountTalkWithTranscriptionFallback() {
  const navigate = vi.fn();
  const { page } = createTalkMutationHarness({
    modelAuthStatus: keyEditor("openrouter"),
    navigate,
    catalogRequest: (_index, catalog) => ({
      ...catalog,
      transcription: {
        source: "media-understanding",
        keyOwnerAgentId: "ops",
        mediaOwnerAgentId: "writer",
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
  return { page, navigate };
}

it("reports the chosen speech-to-text provider as not ready and links to Models", async () => {
  const { page, navigate } = mountTalkWithTranscriptionFallback();
  await waitForSolid(() =>
    expect(page.textContent).toContain(
      t("talkPage.transcription.providerNotReadyDescription", { provider: "OpenRouter" }),
    ),
  );
  const open = [...page.querySelectorAll("button")].find(
    (button) => button.textContent === t("talkPage.transcription.openModels"),
  );
  page.configObject = {
    ...page.configObject,
    talk: { realtime: { mode: "stt-tts" }, agentId: "research" },
  };
  await waitForSolid(() => expect(page.configObject.talk).toMatchObject({ agentId: "research" }));
  open!.click();
  expect(page.context.settingsAgentSelection.set).toHaveBeenCalledWith("writer");
  expect(navigate).toHaveBeenCalledWith("model-providers", {
    search: "?provider=openrouter&connect=1",
  });
});

it("names the provider Talk falls back to when the preferred model is not ready", async () => {
  const { page } = mountTalkWithTranscriptionFallback();
  const statusRow = () =>
    [...page.querySelectorAll<HTMLElement>("section.settings-section")]
      .find(
        (section) => section.querySelector("h2")?.textContent === t("talkPage.transcription.title"),
      )
      ?.querySelector<HTMLElement>(".settings-row");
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

it("retries voice notes without clearing a working dictation action for another agent", async () => {
  const harness = createTalkMutationHarness({
    navigate: vi.fn(),
    schema: {
      properties: { talk: { properties: { transcription: { properties: { provider: {} } } } } },
    },
    catalogRequest: (_, catalog) => ({
      ...catalog,
      transcription: {
        source: "talk",
        keyOwnerAgentId: "ops",
        mediaOwnerAgentId: "writer",
        activeProvider: "openai",
        ready: false,
        providers: [{ id: "openai", label: "OpenAI", configured: false, authRoute: "api-key" }],
        mediaProviders: [{ id: "openrouter", label: "OpenRouter", configured: false }],
      },
    }),
  });
  const { page } = harness;
  const client = page.context.gateway.snapshot.client!;
  const original = client.request.bind(client);
  const calls: string[] = [];
  let release: () => void = () => {};
  const pending = new Promise<void>((resolve) => {
    release = resolve;
  });
  let retry = false;
  vi.spyOn(client, "request").mockImplementation(async (method, params) => {
    if (method !== "models.authStatus") {
      return original(method, params);
    }
    const id = (params as { agentId: string }).agentId;
    calls.push(id);
    if (id === "ops") {
      return keyEditor("openai");
    }
    if (!retry) {
      throw new Error("unavailable");
    }
    await pending;
    return keyEditor("openrouter");
  });
  page.configObject = {
    talk: { realtime: { mode: "stt-tts" }, transcription: { provider: "openai" } },
    tools: { media: { audio: { preferredModel: "openrouter/whisper" } } },
  };
  const buttons = (key: string) =>
    [...page.querySelectorAll("button")].filter((b) => b.textContent === key);
  const open = () => buttons(t("talkPage.transcription.openModels"));
  const retryButton = () => buttons(t("talkPage.transcription.retryVoiceNotes"))[0];
  await waitForSolid(() => expect(retryButton()).toBeDefined());
  expect(open()).toHaveLength(1);
  calls.length = 0;
  retry = true;
  retryButton()!.click();
  try {
    await waitForSolid(() => expect(calls).toEqual(["writer"]));
    expect(open()).toHaveLength(1);
  } finally {
    release();
  }
  await waitForSolid(() => expect(open()).toHaveLength(2));
});

it("keeps the working setup action during a delayed and failed same-agent focus refresh", async () => {
  const { page } = mountTalkWithTranscriptionFallback();
  const action = () =>
    [...page.querySelectorAll("button")].find(
      (button) => button.textContent === t("talkPage.transcription.openModels"),
    );
  await waitForSolid(() => expect(action()).toBeDefined());
  const client = page.context.gateway.snapshot.client!;
  invalidateModelAuthStatusRequests(client, "writer");
  const original = client.request.bind(client);
  let fail: () => void = () => {};
  const pending = new Promise<never>((_, reject) => {
    fail = () => reject(new Error("unavailable"));
  });
  const lookup = vi.fn(() => pending);
  vi.spyOn(client, "request").mockImplementation((method, params) =>
    method === "models.authStatus" && (params as { agentId: string }).agentId === "writer"
      ? lookup()
      : original(method, params),
  );
  window.dispatchEvent(new Event("focus"));
  await waitForSolid(() => expect(lookup).toHaveBeenCalledOnce());
  expect(action()).toBeDefined();
  fail();
  await pending.catch(() => undefined);
  await new Promise<void>((resolve) => {
    setTimeout(resolve, 0);
  });
  flush();
  expect(action()).toBeDefined();
});

it("shows the Talk catalog without waiting for Models", async () => {
  const { page } = createTalkMutationHarness({
    navigate: vi.fn(),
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
      modelAuthStatus: keyEditor("deepgram"),
      navigate: vi.fn(),
      catalogRequest: (_index, catalog) => ({
        ...catalog,
        transcription: {
          source: "streaming",
          ready: true,
          activeProvider: "openai",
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
    modelAuthStatus: keyEditor("anthropic"),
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
  { provider: "xai", model: "grok", label: "xAI", inModels: true },
  {
    provider: "openrouter",
    model: "openai/whisper-large-v3-turbo",
    label: "OpenRouter",
    inModels: true,
  },
])(
  "links voice notes to Models only for interactive setup ($provider)",
  async ({ provider, model, label, inModels }) => {
    const { page } = createTalkMutationHarness({
      navigate: vi.fn(),
      modelAuthStatus: {
        ts: 1,
        providers: [],
        providerCapabilities: [
          { provider: "deepgram", apiKeySupported: true, quickApiKeySetup: false },
          { provider: "xai", apiKeySupported: false, loginOptions: [{ id: "oauth" }] },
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
    const hint =
      provider === "xai"
        ? "talkPage.transcription.providerSignIn"
        : inModels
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
  expect(input()?.classList.contains("settings-input")).toBe(true);
  input()!.value = "deepgram";
  input()!.dispatchEvent(new Event("change", { bubbles: true }));
  expect(runtimeConfig.patchForm).toHaveBeenCalledWith(
    ["talk", "transcription", "provider"],
    "deepgram",
  );
});
