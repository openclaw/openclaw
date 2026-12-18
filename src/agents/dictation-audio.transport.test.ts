import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expect, it, onTestFinished } from "vitest";
import "../llm/ai-transport-host.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import {
  createPreparedEmbeddedAgentSettingsManager,
  clearPreparedEmbeddedAgentSettings,
} from "./agent-project-settings.js";
import { resolveAgentDir } from "./agent-scope.js";
import { supportsDictationAudio } from "./dictation-audio.js";
import { makeConfiguredModel } from "./test-helpers/provider-model-fixture.js";

async function transportFixture(sessionId: string) {
  const workspace = await fs.mkdtempDisposable(path.join(os.tmpdir(), "dictation-settings-"));
  onTestFinished(async () => {
    clearPreparedEmbeddedAgentSettings([sessionId]);
    await workspace.remove();
  });
  const dir = path.join(workspace.path, ".openclaw");
  await fs.mkdir(dir);
  const configure = (transport?: string): OpenClawConfig => ({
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
  });
  const cfg = configure();
  return {
    file: path.join(dir, "settings.json"),
    cfg,
    cwd: workspace.path,
    supports: (transport?: string) =>
      supportsDictationAudio({
        cfg: transport ? configure(transport) : cfg,
        sessionEntry: { sessionId },
        agentId: "main",
        sessionKey: "agent:main:example",
        provider: "fixture",
        model: "audio",
      }),
    reset: () => clearPreparedEmbeddedAgentSettings([sessionId]),
  };
}

it("uses explicit session transport before inherited Responses transport for dictation", async () => {
  const fixture = await transportFixture("dictation-standalone");
  const { file } = fixture;
  const supports = (transport?: string) => {
    fixture.reset();
    return fixture.supports(transport);
  };
  expect(await supports()).toStrictEqual({});
  await fs.writeFile(file, JSON.stringify({ transport: "websocket" }));
  expect(await supports()).toBe(false);
  expect(await supports("sse")).toBe(false);
  await fs.writeFile(file, JSON.stringify({ transport: "sse" }));
  expect(await supports("websocket")).toStrictEqual({});
  await fs.writeFile(file, "{}");
  expect(await supports("websocket")).toBe(false);
  expect(await supports("sse")).toStrictEqual({});
});

it.each(["websocket", "sse"])(
  "uses the prepared %s transport until the session is reset",
  async (transport) => {
    const sessionId = `dictation-${transport}`;
    const { file, cfg, cwd, supports, reset } = await transportFixture(sessionId);
    await fs.writeFile(file, JSON.stringify({ transport }));
    const manager = createPreparedEmbeddedAgentSettingsManager({
      sessionId,
      agentId: "main",
      agentDir: resolveAgentDir(cfg, "main"),
      cwd,
      cfg,
    });
    expect(manager.getTransport()).toBe(transport);
    await fs.writeFile(
      file,
      JSON.stringify({ transport: transport === "sse" ? "websocket" : "sse" }),
    );
    expect(await supports()).toStrictEqual(transport === "sse" ? {} : false);
    reset();
    expect(await supports()).toStrictEqual(transport !== "sse" ? {} : false);
    await fs.writeFile(file, JSON.stringify({ transport }));
    expect(await supports()).toStrictEqual(transport !== "sse" ? {} : false);
  },
);
