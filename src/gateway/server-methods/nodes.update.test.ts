import { expectDefined } from "@openclaw/normalization-core";
import { expect, it, vi } from "vitest";
import { NODE_UPDATE_COMMAND } from "../../infra/node-commands.js";
import { VERSION } from "../../version.js";
import { invokePublicNodeRegistry, readNodeUpdateStatus } from "../node-registry-private.js";
import { createClient } from "./devices.test-support.js";
import { NodeEventHarness } from "./nodes.event.test-support.js";
import { expectNodeFailure, invokeNodeRequest } from "./nodes.invoke.test-support.js";
import { nodePairingHandlers } from "./nodes.pairing.js";
import type { GatewayClient } from "./types.js";

const requestUpdate = (h: NodeEventHarness, client: GatewayClient | null = null) =>
  invokeNodeRequest(nodePairingHandlers["node.update"]!, h.context, client, "node.update", {
    nodeId: "node-1",
  });
const connect = (h: NodeEventHarness, connId: string, version: string) =>
  h.register(connId, "node-1", "node-host", "linux", {
    version,
    commands: [NODE_UPDATE_COMMAND],
  });
const status = (h: NodeEventHarness) => readNodeUpdateStatus(h.nodeRegistry, "node-1");

async function startUpdate(h: NodeEventHarness) {
  const client = connect(h, "old", "2026.1.1");
  const send = vi.spyOn(client.socket, "send");
  const pending = requestUpdate(h);
  await vi.waitFor(() => expect(send).toHaveBeenCalled());
  const frame = send.mock.calls
    .map(([data]) => JSON.parse(String(data)))
    .find((message) => message.event === "node.invoke.request");
  const invoke = expectDefined(frame, "update request sent to the node").payload;
  const { targetVersion } = JSON.parse(invoke.paramsJSON);
  const requestId = "request-1";
  expect(invoke.command).toBe(NODE_UPDATE_COMMAND);
  expect(targetVersion).toBe(VERSION);
  h.nodeRegistry.handleInvokeResult({
    id: invoke.id,
    nodeId: "node-1",
    connId: "old",
    ok: true,
    payloadJSON: JSON.stringify({ requestId }),
  });
  expect(await pending).toHaveBeenCalledWith(true, { nodeId: "node-1", requestId }, undefined);
  await h.send(client, { requestId, phase: "restarting", targetVersion }, "node.update.status");
  return { requestId, targetVersion };
}

it("refuses a node that is offline or does not advertise updates", async () => {
  const h = new NodeEventHarness();
  expectNodeFailure(await requestUpdate(h), { message: expect.stringContaining("offline") });
  h.register("legacy");
  expectNodeFailure(await requestUpdate(h), {
    message: expect.stringContaining(
      "stop the node, run openclaw update, then start the node again",
    ),
  });
  expect(status(h)).toBeUndefined();
});

const admin = () => createClient(["operator.admin"]);
const connectOld = (h: NodeEventHarness, connId = "old", version = "2026.1.1") => {
  const client = h.register(connId, "node-1", "node-host", "linux", {
    version,
    commands: ["system.run"],
  });
  Object.assign(expectDefined(h.node(), "registered node"), { deviceFamily: "Linux" });
  h.nodeRegistry.refreshRuntimePolicy({});
  expect(h.node()?.commands).toEqual(["system.run"]);
  return vi.spyOn(client.socket, "send");
};
const sentCommands = (send: ReturnType<typeof connectOld>) =>
  send.mock.calls
    .map(([data]) => JSON.parse(String(data)))
    .filter((message) => message.event === "node.invoke.request")
    .map((message) => message.payload);

it("updates an older node with one fixed command and waits for it to reconnect", async () => {
  const h = new NodeEventHarness();
  const send = connectOld(h);
  expect(await requestUpdate(h, admin())).toHaveBeenCalledWith(
    true,
    { nodeId: "node-1", requestId: expect.any(String) },
    undefined,
  );
  await requestUpdate(h, admin());
  await vi.waitFor(() => expect(sentCommands(send)).toHaveLength(1));
  const [invoke] = sentCommands(send);
  expect(invoke.command).toBe("system.run");
  const { command, approved } = JSON.parse(invoke.paramsJSON);
  expect(command).toEqual([
    "sh",
    "-c",
    expect.stringContaining('"openclaw@$version"'),
    "openclaw-update",
    VERSION,
  ]);
  expect(command[2]).not.toContain(VERSION);
  expect(approved).toBeUndefined();
  expect(status(h)?.phase).toBe("preparing");
  h.nodeRegistry.unregister("old");
  await vi.waitFor(() => expect(status(h)?.phase).toBe("restarting"));
  connectOld(h, "new", VERSION);
  expect(status(h)).toMatchObject({ phase: "done", targetVersion: VERSION });
});

it("shows why the command on an older node failed", async () => {
  const h = new NodeEventHarness();
  const send = connectOld(h);
  await requestUpdate(h, admin());
  await vi.waitFor(() => expect(sentCommands(send)).toHaveLength(1));
  h.nodeRegistry.handleInvokeResult({
    id: sentCommands(send)[0].id,
    nodeId: "node-1",
    connId: "old",
    ok: true,
    payloadJSON: JSON.stringify({
      success: false,
      exitCode: 1,
      stderr: "npm error EACCES\nAuthorization: Bearer sk-abcdefghijklmnopqrstuvwxyz123456\n",
    }),
  });
  await vi.waitFor(() => expect(status(h)?.phase).toBe("failed"));
  expect(status(h)?.reason).toContain("npm error EACCES");
  expect(status(h)?.reason).not.toContain("abcdefghijklmnopqrstuvwxyz");
});

it("does not interrupt a command that is still running on an older node", async () => {
  const h = new NodeEventHarness();
  const send = connectOld(h);
  const running = invokePublicNodeRegistry(h.nodeRegistry, {
    nodeId: "node-1",
    command: "system.run",
    params: { command: ["sleep", "60"] },
  });
  await vi.waitFor(() => expect(sentCommands(send)).toHaveLength(1));
  expectNodeFailure(await requestUpdate(h, admin()), {
    message: expect.stringContaining("still working"),
  });
  expect(sentCommands(send)).toHaveLength(1);
  h.nodeRegistry.unregister("old");
  await running;
});

it("leaves a node that can update itself to its own settings", async () => {
  const h = new NodeEventHarness();
  const send = connectOld(h, "old", "2026.12.24");
  expectNodeFailure(await requestUpdate(h, admin()), {
    message: expect.stringContaining("cannot update itself from here"),
  });
  expect(sentCommands(send)).toEqual([]);
});

it.each([
  ["a caller who is neither an admin nor the device", createClient(["operator.pairing"]), {}],
  [
    "a policy that denies updates",
    admin(),
    { gateway: { nodes: { commands: { deny: [NODE_UPDATE_COMMAND] } } } },
  ],
  [
    "a policy that denies commands",
    admin(),
    { gateway: { nodes: { commands: { deny: ["system.run"] } } } },
  ],
])("sends nothing to an older node for %s", async (_, client, config) => {
  const h = new NodeEventHarness();
  const send = connectOld(h);
  h.nodeRegistry.refreshRuntimePolicy(config);
  expectNodeFailure(await requestUpdate(h, client), {
    message: expect.stringContaining("stop the node, run openclaw update"),
  });
  expect(sentCommands(send)).toEqual([]);
  expect(status(h)).toBeUndefined();
});

it("tells a caller who is not an admin how to update another device", async () => {
  const h = new NodeEventHarness();
  const send = vi.spyOn(connect(h, "old", "2026.1.1").socket, "send");
  send.mockClear();
  const client = createClient(["operator.pairing"], "other-device", { isDeviceTokenAuth: true });
  expectNodeFailure(await requestUpdate(h, client), {
    message:
      "Only an admin can update another device from here. On the device, stop the node, run openclaw update, then start the node again.",
  });
  expect(send).not.toHaveBeenCalled();
});

it("refuses an update that Gateway policy denies without asking the node", async () => {
  const h = new NodeEventHarness();
  const send = vi.spyOn(connect(h, "old", "2026.1.1").socket, "send");
  h.nodeRegistry.refreshRuntimePolicy({
    gateway: { nodes: { commands: { deny: [NODE_UPDATE_COMMAND] } } },
  });
  send.mockClear();
  expectNodeFailure(await requestUpdate(h), {
    message: expect.stringContaining(
      "stop the node, run openclaw update, then start the node again",
    ),
  });
  expect(send.mock.calls.filter(([data]) => String(data).includes(NODE_UPDATE_COMMAND))).toEqual(
    [],
  );
  expect(status(h)).toBeUndefined();
});

it("reports success once the node reconnects on the requested version", async () => {
  const h = new NodeEventHarness();
  const update = await startUpdate(h);
  connect(h, "new", update.targetVersion);
  expect(status(h)).toEqual({ ...update, phase: "done" });
  connect(h, "same", update.targetVersion);
  expect(status(h)).toEqual({ ...update, phase: "done" });
  connect(h, "newer", "2999.1.1");
  expect(status(h)).toBeUndefined();
});

it("keeps an unsaved-update warning until the node runs another version", async () => {
  const h = new NodeEventHarness();
  const update = await startUpdate(h);
  const client = connect(h, "new", update.targetVersion);
  const unsaved = { ...update, phase: "done", reason: "It could not be saved for the next start." };
  await h.send(client, unsaved, "node.update.status");
  connect(h, "same", update.targetVersion);
  expect(status(h)).toEqual(unsaved);
  connect(h, "previous", "2026.1.1");
  expect(status(h)).toBeUndefined();
});

it("replaces the version mismatch with the node's rollback reason after reconnect", async () => {
  const h = new NodeEventHarness();
  const update = await startUpdate(h);
  const client = connect(h, "rolled-back", "2026.1.1");
  expect(status(h)).toMatchObject({
    phase: "failed",
    reason: expect.stringContaining("2026.1.1"),
  });
  const rollback = { ...update, phase: "failed", reason: "The new version exited with code 42." };
  await h.send(client, rollback, "node.update.status");
  expect(status(h)).toEqual(rollback);
  expect(h.changes()).toContainEqual({ nodeId: "node-1" });
  connect(h, "still-old", "2026.1.1");
  expect(status(h)).toEqual(rollback);
  connect(h, "updated-later", update.targetVersion);
  expect(status(h)).toBeUndefined();
});
