#!/usr/bin/env node
import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { Readable, Writable } from "node:stream";
import { agent, methods, ndJsonStream, PROTOCOL_VERSION } from "@agentclientprotocol/sdk";

const workspaces = new Map();
const describe = () => ({
  configOptions: [
    {
      id: "model",
      name: "Model",
      category: "model",
      type: "select",
      currentValue: "selected",
      options: [{ value: "selected", name: "Selected" }],
    },
  ],
});

agent()
  .onRequest(methods.agent.initialize, () => ({
    protocolVersion: PROTOCOL_VERSION,
    agentCapabilities: { loadSession: true, sessionCapabilities: { close: {} } },
    authMethods: [],
  }))
  .onRequest(methods.agent.session.new, ({ params: { cwd } }) => {
    const sessionId = randomUUID();
    workspaces.set(sessionId, cwd);
    return { sessionId, ...describe() };
  })
  .onRequest(methods.agent.session.load, ({ params: { sessionId, cwd } }) => {
    workspaces.set(sessionId, cwd);
    return describe();
  })
  .onRequest(methods.agent.session.prompt, async ({ client, params: { sessionId } }) => {
    const effectPath = path.join(workspaces.get(sessionId), "agent-owned-effect.txt");
    const permission = await client.request(methods.client.session.requestPermission, {
      sessionId,
      toolCall: {
        toolCallId: `exec-${randomUUID()}`,
        title: "Run harmless command",
        kind: "execute",
        status: "pending",
        rawInput: { CommandLine: "printf approved" },
      },
      options: [
        { kind: "allow_always", name: "Allow Always", optionId: "allow_always" },
        { kind: "allow_once", name: "Allow", optionId: "allow" },
        { kind: "reject_once", name: "Deny", optionId: "deny" },
      ],
    });
    const ran =
      permission.outcome.outcome === "selected" && permission.outcome.optionId === "allow";
    if (ran) {
      await fs.writeFile(effectPath, "approved-once\n", "utf8");
    }
    await client.notify(methods.client.session.update, {
      sessionId,
      update: {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: ran ? "RAN_ONCE" : "DENIED_NO_RUN" },
      },
    });
    return { stopReason: "end_turn" };
  })
  .onRequest(methods.agent.session.close, () => ({}))
  .onNotification(methods.agent.session.cancel, () => {})
  .connect(ndJsonStream(Writable.toWeb(process.stdout), Readable.toWeb(process.stdin)));
