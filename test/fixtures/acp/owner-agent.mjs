#!/usr/bin/env node
// Synthetic ACP peer: persists its own conversation so restart tests must really load it.
import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import http from "node:http";
import path from "node:path";
import { Readable, Writable } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import {
  agent,
  methods,
  ndJsonStream,
  PROTOCOL_VERSION,
  RequestError,
} from "@agentclientprotocol/sdk";

const directory = process.argv[2];
const modelControls = process.argv.slice(3).includes("--model-controls");
const loadSession = !process.argv.slice(3).includes("--no-session-load");
const httpMcp = process.argv.slice(3).includes("--http-mcp");
const holdModeControl = process.argv.slice(3).includes("--hold-mode-control");
const holdNewSession = process.argv.slice(3).includes("--hold-new-session");
const holdPromptReply = process.argv.slice(3).includes("--hold-prompt-reply");
const offerCompact = process.argv.slice(3).includes("--offer-compact");
const steering = process.argv.includes("--steering");
const imagePrompts = process.argv.slice(3).includes("--image-prompts");
const promptGateUrl = process.argv
  .slice(3)
  .find((value) => value.startsWith("--prompt-gate-url="))
  ?.slice("--prompt-gate-url=".length);
const captureWorkerEnv = process.argv.slice(3).includes("--capture-worker-env");
const forgetConfigOnLoad = process.argv.slice(3).includes("--forget-config-on-load");
const antigravity = process.argv.slice(3).includes("--antigravity");
const backendError = process.argv
  .slice(3)
  .find((value) => value.startsWith("--backend-error="))
  ?.slice("--backend-error=".length)
  .split(":");
let backendFailures = Number(backendError?.[0] ?? 0);
const backendErrorOncePerSession = process.argv
  .slice(3)
  .includes("--backend-error-once-per-session");
const receiptModule = process.argv
  .slice(3)
  .find((value) => value.startsWith("--receipt-module="))
  ?.slice("--receipt-module=".length);
const receipts = receiptModule ? await import(pathToFileURL(receiptModule).href) : undefined;
const sessions = new Map();
const configOptions = (state) => [
  {
    id: "tone",
    name: "Tone",
    type: "select",
    currentValue: state.tone,
    options: [
      { value: "plain", name: "Plain" },
      { value: "brief", name: "Brief" },
    ],
  },
  ...(modelControls && state.currentModelId === "selected"
    ? [
        {
          id: "thinking_level",
          category: "thought_level",
          name: "Effort",
          type: "select",
          currentValue: state.effort,
          options: ["low", "high"].map((value) => ({ value, name: value })),
        },
      ]
    : []),
  ...(modelControls
    ? [
        {
          id: "model",
          name: "Model",
          category: "model",
          type: "select",
          currentValue: state.currentModelId,
          options: [
            { value: "initial", name: "Initial" },
            { value: "selected", name: "Selected" },
          ],
        },
      ]
    : []),
];
const describe = (state) => ({
  modes: {
    currentModeId: state.mode,
    availableModes: [
      { id: "normal", name: "Normal" },
      { id: "review", name: "Review" },
    ],
  },
  configOptions: configOptions(state),
});
const file = (id) => path.join(directory, `${id}.json`);
const save = (id) => fs.writeFile(file(id), JSON.stringify(sessions.get(id)));
async function holdControl(name, value) {
  await fs.writeFile(path.join(directory, `${name}-entered`), value);
  receipts?.sendReceipt(path.join(directory, `${name}-entered`), value);
  const deadline = Date.now() + 30000;
  while (true) {
    try {
      await fs.access(path.join(directory, `${name}-release`));
      return;
    } catch (error) {
      if (error.code !== "ENOENT" || Date.now() >= deadline) {
        throw error;
      }
      await delay(5);
    }
  }
}
agent()
  .onRequest(methods.agent.initialize, () => ({
    protocolVersion: PROTOCOL_VERSION,
    ...(steering ? { _meta: { steering: { supported: true } } } : {}),
    agentCapabilities: {
      loadSession,
      sessionCapabilities: { close: {} },
      ...(imagePrompts || process.argv.includes("--no-image-prompts")
        ? { promptCapabilities: { image: imagePrompts } }
        : {}),
      ...(httpMcp ? { mcpCapabilities: { http: true } } : {}),
      ...(antigravity ? { _meta: { antigravity: { tier: true } } } : {}),
    },
    authMethods: [],
  }))
  .onRequest(methods.agent.session.new, async ({ params: { cwd, mcpServers } }) => {
    const sessionId = randomUUID();
    const state = {
      cwd,
      history: [],
      tone: "plain",
      mode: "normal",
      mcpServers,
      argv: process.argv.slice(3),
      ...(captureWorkerEnv ? { workerThreads: process.env.TOKIO_WORKER_THREADS ?? null } : {}),
      ...(modelControls ? { currentModelId: "initial", modelChanges: [], effort: "high" } : {}),
    };
    sessions.set(sessionId, state);
    await save(sessionId);
    if (holdNewSession) {
      await holdControl("session-new", sessionId);
    }
    return { sessionId, ...describe(state) };
  })
  .onRequest(methods.agent.session.load, async ({ params: { sessionId, mcpServers } }) => {
    const state = JSON.parse(await fs.readFile(file(sessionId), "utf8"));
    if (process.argv.includes("--persist-on-prompt") && !state.history.length) {
      throw RequestError.sessionNotFound(sessionId);
    }
    state.loadedMcpServers = mcpServers;
    if (forgetConfigOnLoad) {
      Object.assign(state, { tone: "plain", mode: "normal", controlsAfterLoad: [] });
      if (modelControls) {
        Object.assign(state, { currentModelId: "initial", effort: "high" });
      }
    }
    sessions.set(sessionId, state);
    return describe(state);
  })
  .onRequest(methods.agent.session.setMode, async ({ params: { sessionId, modeId } }) => {
    if (holdModeControl && modeId === "review") {
      await holdControl("mode-control", modeId);
    }
    const state = sessions.get(sessionId);
    state.mode = modeId;
    state.controlsAfterLoad?.push(`mode:${modeId}`);
    await save(sessionId);
    return {};
  })
  .onRequest(
    methods.agent.session.setConfigOption,
    async ({ params: { sessionId, configId, value } }) => {
      const state = sessions.get(sessionId);
      state.controlsAfterLoad?.push(`${configId}:${value}`);
      if (modelControls && configId === "model") {
        if (value !== "initial" && value !== "selected") {
          throw new Error("unknown model");
        }
        state.currentModelId = value;
        state.modelChanges.push(value);
      } else if (
        configId === "thinking_level" &&
        state.currentModelId === "selected" &&
        (value === "low" || value === "high")
      ) {
        state.effort = value;
      } else if (configId === "tone") {
        state.tone = value;
      } else {
        throw new Error("unknown option");
      }
      await save(sessionId);
      return { configOptions: configOptions(state) };
    },
  )
  .onRequest(
    "_session/steering",
    (params) => params,
    async ({ params: { sessionId, prompt } }) => {
      const state = sessions.get(sessionId);
      if (!steering || !state?.holding) {
        return { outcome: "promptRequired" };
      }
      const text = prompt
        .filter((part) => part.type === "text")
        .map((part) => part.text)
        .join("");
      const files = imagePrompts ? [] : JSON.parse(text.split("\n").at(-1));
      const images = prompt.filter((part) => part.type === "image");
      const buffers = images.map((part) => Buffer.from(part.data, "base64"));
      for (const { path: filePath } of files) {
        buffers.push(await fs.readFile(filePath));
      }
      const { default: photon } = await import("@silvia-odwyer/photon-node");
      const pixels = buffers.map((bytes) => {
        const image = photon.PhotonImage.new_from_byteslice(bytes);
        try {
          return Buffer.from(image.get_raw_pixels().subarray(0, 3)).toString("hex");
        } finally {
          image.free();
        }
      });
      (state.steers ??= []).push({
        text,
        files,
        native: images.map((part) => part.mimeType),
        pixels,
      });
      await save(sessionId);
      return { outcome: "injected" };
    },
  )
  .onRequest(methods.agent.session.prompt, async ({ client, params: { sessionId, prompt } }) => {
    const state = sessions.get(sessionId);
    if (offerCompact) {
      (state.promptModes ??= []).push(state.mode);
    }
    state.history.push(
      prompt
        .filter((block) => block.type === "text")
        .map((block) => block.text)
        .join(""),
    );
    if (offerCompact && modelControls && state.history.at(-1) === "/compact") {
      state.compactSettings = { model: state.currentModelId, effort: state.effort };
    }
    await save(sessionId);
    if (offerCompact && state.history.length === 1) {
      await client.notify(methods.client.session.update, {
        sessionId,
        update: {
          sessionUpdate: "available_commands_update",
          availableCommands: [{ name: "compact", description: "Compact the conversation" }],
        },
      });
      const usage = {
        sessionUpdate: "usage_update",
        used: 90_000,
        size: 100_000,
        _meta: {
          usage: { inputTokens: 20, outputTokens: 4, cachedReadTokens: 12, cachedWriteTokens: 3 },
        },
      };
      await client.notify(methods.client.session.update, { sessionId, update: usage });
      if (backendErrorOncePerSession) {
        state.reportedUsage = usage;
        await save(sessionId);
      }
    }
    if (modelControls) {
      const effectsDirectory = path.join(directory, "effects");
      await fs.mkdir(effectsDirectory, { recursive: true });
      await fs.writeFile(path.join(effectsDirectory, `${sessionId}.txt`), state.history.join("\n"));
    }
    // Persisted history keeps this opt-in failure spent across a process restart and session/load.
    if (backendFailures > 0 && (!backendErrorOncePerSession || state.history.length === 1)) {
      backendFailures -= 1;
      for (const text of [
        "Checking.",
        `\n⚠ ${backendError[1]} (code ${backendError[2]}): Requested entity was not found.\n`,
      ]) {
        await client.notify(methods.client.session.update, {
          sessionId,
          update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } },
        });
      }
      return { stopReason: "end_turn" };
    }
    await client.notify(methods.client.session.update, {
      sessionId,
      update: {
        sessionUpdate: "agent_message_chunk",
        content: {
          type: "text",
          text: holdPromptReply ? "First chunk" : JSON.stringify({ sessionId, ...state }),
        },
      },
    });
    if (promptGateUrl) {
      await new Promise((resolve, reject) => {
        const request = http.get(promptGateUrl, { agent: false }, (response) => {
          response.resume();
          response.once("end", resolve);
          response.once("error", reject);
        });
        request.once("error", reject);
      });
    }
    if (holdPromptReply) {
      state.holding = true;
      await holdControl("prompt-reply", sessionId);
      state.holding = false;
      await client.notify(methods.client.session.update, {
        sessionId,
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: " second chunk" },
        },
      });
    }
    return { stopReason: "end_turn" };
  })
  .onRequest(methods.agent.session.close, async ({ params: { sessionId } }) => {
    sessions.delete(sessionId);
    await fs.rm(file(sessionId), { force: true });
    return {};
  })
  .onNotification(methods.agent.session.cancel, () => {
    if (holdPromptReply) {
      receipts?.sendReceipt(path.join(directory, "cancelled"), "received");
    }
  })
  .connect(ndJsonStream(Writable.toWeb(process.stdout), Readable.toWeb(process.stdin)));
