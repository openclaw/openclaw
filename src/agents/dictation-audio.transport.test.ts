import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import "../llm/ai-transport-host.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { supportsDictationAudio } from "./dictation-audio.js";
import { makeConfiguredModel } from "./test-helpers/provider-model-fixture.js";

it("uses explicit session transport before inherited Responses transport for dictation", async () => {
  await using workspace = await fs.mkdtempDisposable(path.join(os.tmpdir(), "dictation-settings-"));
  const dir = path.join(workspace.path, ".openclaw");
  await fs.mkdir(dir);
  const file = path.join(dir, "settings.json");
  const supports = (transport?: string) => {
    const cfg: OpenClawConfig = {
      agents: {
        entries: { main: { workspace: workspace.path } },
        defaults: { models: { "fixture/audio": { params: { transport } } } },
      },
      models: {
        providers: {
          fixture: {
            api: "openai-responses",
            baseUrl: "https://fixture.example/v1",
            models: [{ ...makeConfiguredModel(), id: "audio", input: ["text", "audio"] }],
          },
        },
      },
    };
    return supportsDictationAudio({
      cfg,
      agentId: "main",
      sessionKey: "agent:main:example",
      provider: "fixture",
      model: "audio",
    });
  };
  expect(await supports()).toBe(true);
  await fs.writeFile(file, JSON.stringify({ transport: "websocket" }));
  expect(await supports()).toBe(false);
  expect(await supports("sse")).toBe(false);
  await fs.writeFile(file, JSON.stringify({ transport: "sse" }));
  expect(await supports("websocket")).toBe(true);
  await fs.writeFile(file, "{}");
  expect(await supports("websocket")).toBe(false);
  expect(await supports("sse")).toBe(true);
});
