import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import "../llm/ai-transport-host.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import {
  createPreparedEmbeddedAgentSettingsManager,
  clearPreparedEmbeddedAgentSettings,
} from "./agent-project-settings.js";
import { resolveAgentDir } from "./agent-scope.js";
import { supportsDictationAudio } from "./dictation-audio.js";
import { makeConfiguredModel } from "./test-helpers/provider-model-fixture.js";

it("uses explicit session transport before inherited Responses transport for dictation", async () => {
  await using workspace = await fs.mkdtempDisposable(path.join(os.tmpdir(), "dictation-settings-"));
  const dir = path.join(workspace.path, ".openclaw");
  await fs.mkdir(dir);
  const file = path.join(dir, "settings.json");
  const supports = async (transport?: string) => {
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
    const sessionId = "dictation-standalone";
    try {
      return await supportsDictationAudio({
        cfg,
        sessionEntry: { sessionId },
        agentId: "main",
        sessionKey: "agent:main:example",
        provider: "fixture",
        model: "audio",
      });
    } finally {
      clearPreparedEmbeddedAgentSettings([sessionId]);
    }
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

it.each(["websocket", "sse"])(
  "uses the prepared %s transport until the session is reset",
  async (transport) => {
    await using workspace = await fs.mkdtempDisposable(
      path.join(os.tmpdir(), "dictation-prepared-"),
    );
    const dir = path.join(workspace.path, ".openclaw");
    await fs.mkdir(dir);
    const file = path.join(dir, "settings.json");
    const sessionId = `dictation-${transport}`;
    const cfg: OpenClawConfig = {
      agents: { entries: { main: { workspace: workspace.path } } },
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
    const supports = () =>
      supportsDictationAudio({
        cfg,
        agentId: "main",
        sessionKey: "agent:main:example",
        sessionEntry: { sessionId },
        provider: "fixture",
        model: "audio",
      });
    await fs.writeFile(file, JSON.stringify({ transport }));
    try {
      const manager = createPreparedEmbeddedAgentSettingsManager({
        sessionId,
        agentId: "main",
        agentDir: resolveAgentDir(cfg, "main"),
        cwd: workspace.path,
        cfg,
      });
      expect(manager.getTransport()).toBe(transport);
      await fs.writeFile(
        file,
        JSON.stringify({ transport: transport === "sse" ? "websocket" : "sse" }),
      );
      expect(await supports()).toBe(transport === "sse");
    } finally {
      clearPreparedEmbeddedAgentSettings([sessionId]);
    }
    try {
      expect(await supports()).toBe(transport !== "sse");
      await fs.writeFile(file, JSON.stringify({ transport }));
      expect(await supports()).toBe(transport !== "sse");
    } finally {
      clearPreparedEmbeddedAgentSettings([sessionId]);
    }
  },
);
