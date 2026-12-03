import assert from "node:assert/strict";
import test from "node:test";
import {
  decideUnityDesktop,
  launchAndWaitBlockReason,
  offscreenEditorsForProject,
  pickDesktopNode,
  projectPathFromUnityCommand,
  unityCommandKind,
  unityWaitBlockReason,
  unityWaitExhaustedNote,
  withDesktopNode,
  type DesktopSnapshot,
} from "./desktop.ts";

const desktop: DesktopSnapshot = {
  consoleSessionId: 3,
  gatewaySessionId: 0,
  processes: [
    {
      pid: 32020,
      sessionId: 0,
      commandLine: '"Unity.exe" -projectpath "D:\\Projects\\Project 2"',
      windowTitle: "",
    },
  ],
};

test("unity open and status waits are classified, other commands are not", () => {
  assert.equal(unityCommandKind('unity projects open "D:\\Projects\\Project 2"'), "launch");
  assert.equal(unityCommandKind("unity open D:\\Projects\\Project2"), "launch");
  assert.equal(
    unityCommandKind('unity status --until-ready --project-path "D:\\Projects\\Project 2"'),
    "wait",
  );
  assert.equal(
    unityCommandKind('unity projects open "D:\\Projects\\Project 2" --until-ready'),
    "launch-and-wait",
  );
  assert.equal(unityCommandKind("unity projects --help"), null);
  assert.equal(unityCommandKind("unity command console status --project-path D:\\game"), null);
  assert.equal(
    projectPathFromUnityCommand('unity projects open "D:\\Projects\\Project 2"'),
    "D:\\Projects\\Project 2",
  );
  assert.equal(
    projectPathFromUnityCommand("unity status --until-ready --project-path D:\\Projects\\Project2"),
    "D:\\Projects\\Project2",
  );
});

test("a wait is refused when the only editor is off the desktop", () => {
  const reason = unityWaitBlockReason(desktop, "D:\\Projects\\Project 2");
  assert.match(reason ?? "", /off the desktop/);
  assert.match(reason ?? "", /32020/);
  assert.match(reason ?? "", /will not help/);
  assert.equal(
    unityWaitBlockReason(
      {
        ...desktop,
        processes: [
          {
            pid: 9,
            sessionId: 3,
            commandLine: "Unity.exe -projectpath D:\\Projects\\Project 2",
            windowTitle: "Project 2",
          },
        ],
      },
      "D:\\Projects\\Project 2",
    ),
    null,
  );
});

test("a desktop dialog stops the wait and a missing project path does too", () => {
  const reason = unityWaitBlockReason(
    {
      ...desktop,
      processes: [
        {
          pid: 11,
          sessionId: 3,
          commandLine: "Unity.exe -projectpath D:\\Projects\\Project 2",
          windowTitle: "Welcome to 2D URP Project",
        },
      ],
    },
    "D:\\Projects\\Project 2",
  );
  assert.match(reason ?? "", /dialog/);
  assert.match(unityWaitBlockReason(desktop, undefined) ?? "", /project path/);
});

test("an off-screen editor is selected only for its own project", () => {
  assert.equal(offscreenEditorsForProject(desktop, "D:\\Projects\\Project 2")[0]?.pid, 32020);
  assert.equal(offscreenEditorsForProject(desktop, "D:\\Projects\\Other").length, 0);
});

test("the desktop node is a connected local windows node, preferring a Unity name", () => {
  const picked = pickDesktopNode([
    {
      nodeId: "remote",
      connected: true,
      platform: "win32",
      remoteIp: "10.0.0.8",
      commands: ["system.run"],
      displayName: "Local-Unity-QA-User",
      connectedAtMs: 50,
    },
    {
      nodeId: "other",
      connected: true,
      platform: "win32",
      remoteIp: "127.0.0.1",
      commands: ["system.run"],
      displayName: "builder",
      connectedAtMs: 20,
    },
    {
      nodeId: "desk",
      connected: true,
      platform: "win32",
      remoteIp: "127.0.0.1",
      commands: ["system.run"],
      displayName: "Local-Unity-QA-User",
      connectedAtMs: 10,
    },
  ]);
  assert.deepEqual(picked, { nodeId: "desk" });
  assert.match(pickDesktopNode([])?.error ?? "", /No desktop node/);
});

test("opening from session 0 is moved to the node and the off-screen editor is stopped", async () => {
  const stopped: number[][] = [];
  const decision = await decideUnityDesktop({
    command: 'unity projects open "D:\\Projects\\Project 2"',
    toolName: "exec",
    params: { command: 'unity projects open "D:\\Projects\\Project 2"' },
    readDesktop: async () => desktop,
    listNodes: async () => [
      {
        nodeId: "desk",
        connected: true,
        platform: "win32",
        remoteIp: "127.0.0.1",
        commands: ["system.run"],
        displayName: "Local-Unity-QA-User",
      },
    ],
    stopOffscreen: async (pids) => {
      stopped.push(pids);
    },
  });
  assert.deepEqual(stopped, [[32020]]);
  assert.deepEqual(decision.params, { host: "node", node: "desk" });
  assert.equal(decision.blockReason, undefined);
});

test("a combined open and wait is blocked before anything starts", async () => {
  const decision = await decideUnityDesktop({
    command: 'unity projects open "D:\\Projects\\Project 2" --until-ready',
    toolName: "dispatch_action",
    params: { id: "exec", args: { command: "unity projects open" } },
    readDesktop: async () => desktop,
    listNodes: async () => [],
    stopOffscreen: async () => {
      throw new Error("should not stop");
    },
  });
  assert.equal(decision.blockReason, launchAndWaitBlockReason());
});

test("dispatch args keep the original command when the host is added", () => {
  const params = withDesktopNode(
    "dispatch_action",
    { id: "exec", args: { command: "unity projects open D:\\game" } },
    "desk",
  );
  assert.deepEqual(params, {
    args: { command: "unity projects open D:\\game", host: "node", node: "desk" },
  });
});

test("an empty status completion tells the agent not to wait again", () => {
  const empty = "Exec completed (gentle-o, code 1, 5m2s):\nport\tstate\tproject\tversion\tpid\n";
  assert.match(unityWaitExhaustedNote(empty) ?? "", /will not help/);
  assert.equal(
    unityWaitExhaustedNote(
      "Exec completed (gentle-o, code 0, 4s):\nport\tstate\tproject\tversion\tpid\n6400\tready\tD:\\Projects\\Project 2\t6000\t23032\n",
    ),
    null,
  );
  assert.match(
    unityWaitExhaustedNote(
      'Exec completed (x, code 1):\n{"errors":[{"code":"STATUS_NO_INSTANCES"}]}',
    ) ?? "",
    /will not help/,
  );
});
