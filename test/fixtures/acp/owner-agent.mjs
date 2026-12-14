#!/usr/bin/env node
// Synthetic ACP peer: persists its own conversation so restart tests must really load it.
import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import http from "node:http";
import path from "node:path";
import { Readable, Writable } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { agent, methods, ndJsonStream, PROTOCOL_VERSION } from "@agentclientprotocol/sdk";

const directory = process.argv[2];
const modelControls = process.argv.slice(3).includes("--model-controls");
const loadSession = !process.argv.slice(3).includes("--no-session-load");
const httpMcp = process.argv.slice(3).includes("--http-mcp");
const holdModeControl = process.argv.slice(3).includes("--hold-mode-control");
const holdNewSession = process.argv.slice(3).includes("--hold-new-session");
const holdPromptReply = process.argv.slice(3).includes("--hold-prompt-reply");
const replyOnCancel = process.argv.slice(3).includes("--reply-on-cancel");
const cancelReceived = Promise.withResolvers();
const imagePrompts = process.argv.slice(3).includes("--image-prompts");
const promptGateUrl = process.argv
  .slice(3)
  .find((value) => value.startsWith("--prompt-gate-url="))
  ?.slice("--prompt-gate-url=".length);
const captureWorkerEnv = process.argv.slice(3).includes("--capture-worker-env");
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
    agentCapabilities: {
      loadSession,
      sessionCapabilities: { close: {} },
      ...(imagePrompts ? { promptCapabilities: { image: true } } : {}),
      ...(httpMcp ? { mcpCapabilities: { http: true } } : {}),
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
    state.loadedMcpServers = mcpServers;
    sessions.set(sessionId, state);
    return describe(state);
  })
  .onRequest(methods.agent.session.setMode, async ({ params: { sessionId, modeId } }) => {
    if (holdModeControl && modeId === "review") {
      await holdControl("mode-control", modeId);
    }
    sessions.get(sessionId).mode = modeId;
    await save(sessionId);
    return {};
  })
  .onRequest(
    methods.agent.session.setConfigOption,
    async ({ params: { sessionId, configId, value } }) => {
      const state = sessions.get(sessionId);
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
  .onRequest(methods.agent.session.prompt, async ({ client, params: { sessionId, prompt } }) => {
    const state = sessions.get(sessionId);
    state.history.push(
      prompt
        .filter((block) => block.type === "text")
        .map((block) => block.text)
        .join(""),
    );
    await save(sessionId);
    if (modelControls) {
      const effectsDirectory = path.join(directory, "effects");
      await fs.mkdir(effectsDirectory, { recursive: true });
      await fs.writeFile(path.join(effectsDirectory, `${sessionId}.txt`), state.history.join("\n"));
    }
    await client.notify(methods.client.session.update, {
      sessionId,
      update: {
        sessionUpdate: "agent_message_chunk",
        content: {
          type: "text",
          text:
            holdPromptReply || replyOnCancel
              ? "First chunk"
              : JSON.stringify({ sessionId, ...state }),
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
    if (replyOnCancel) {
      await cancelReceived.promise;
      await client.notify(methods.client.session.update, {
        sessionId,
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "\n\nThe request was cancelled by the client." },
        },
      });
      await fs.writeFile(path.join(directory, "late-chunk"), "sent");
    }
    if (holdPromptReply) {
      await holdControl("prompt-reply", sessionId);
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
    cancelReceived.resolve();
    if (holdPromptReply) {
      receipts?.sendReceipt(path.join(directory, "cancelled"), "received");
    }
  })
  .connect(ndJsonStream(Writable.toWeb(process.stdout), Readable.toWeb(process.stdin)));
