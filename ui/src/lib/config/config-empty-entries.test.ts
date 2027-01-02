// @vitest-environment node
import { expect, it, vi } from "vitest";
import {
  CONFIG_FORM_AUTO_SAVE_DEBOUNCE_MS,
  createConfigCapabilityHarness,
  createConfigServerMock,
} from "./config-test-harness.ts";

it("keeps a new empty map entry through autosave, reload, editing and removal", async () => {
  vi.useFakeTimers();
  const server = createConfigServerMock();
  const { runtimeConfig } = createConfigCapabilityHarness(async (method, params) =>
    method === "config.schema"
      ? {
          schema: {
            type: "object",
            properties: {
              talk: {
                type: "object",
                properties: {
                  providers: {
                    type: "object",
                    additionalProperties: {
                      type: "object",
                      properties: { voiceId: { type: "string", minLength: 1 } },
                    },
                  },
                },
              },
            },
          },
          uiHints: {},
        }
      : server.request(method, params),
  );
  const providers = ["talk", "providers"];
  const entry = [...providers, "custom-1"];
  const withEmpty = { count: 1, talk: { providers: { "custom-1": {} } } };
  const withVoice = {
    count: 1,
    talk: { providers: { "custom-1": { voiceId: "fixture-voice" } } },
  };
  async function autosave() {
    await vi.advanceTimersByTimeAsync(CONFIG_FORM_AUTO_SAVE_DEBOUNCE_MS);
    return server.submissions.map(({ raw }) => JSON.parse(raw));
  }

  try {
    await runtimeConfig.ensureLoaded();
    await runtimeConfig.ensureSchemaLoaded();
    runtimeConfig.patchForm(providers, { "custom-1": {} });
    expect(runtimeConfig.state.configForm).toEqual(withEmpty);
    runtimeConfig.patchForm([...providers, "unfinished", "voiceId"], "");
    expect(await autosave()).toEqual([withEmpty]);
    expect(runtimeConfig.state.configForm).toEqual(withEmpty);
    expect(runtimeConfig.state.configFormDirty).toBe(false);
    expect(runtimeConfig.state.configAutoSaveStatus).toBe("saved");

    const { runtimeConfig: reloaded } = createConfigCapabilityHarness(server.request);
    try {
      await reloaded.ensureLoaded();
      expect(reloaded.state.configForm).toEqual(withEmpty);
    } finally {
      reloaded.dispose();
    }

    runtimeConfig.patchForm([...entry, "voiceId"], "fixture-voice");
    expect(await autosave()).toEqual([withEmpty, withVoice]);
    await runtimeConfig.refresh();
    expect(runtimeConfig.state.configForm).toEqual(withVoice);

    runtimeConfig.removeFormValue(entry);
    const withoutEntry = { count: 1, talk: { providers: {} } };
    expect(await autosave()).toEqual([withEmpty, withVoice, withoutEntry]);
    await runtimeConfig.refresh();
    expect(runtimeConfig.state.configForm).toEqual(withoutEntry);
    expect(runtimeConfig.state.configFormDirty).toBe(false);
  } finally {
    runtimeConfig.dispose();
  }
});
