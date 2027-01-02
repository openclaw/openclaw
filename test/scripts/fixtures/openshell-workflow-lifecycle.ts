import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdirSync, writeFileSync } from "node:fs";
import { createServer, createConnection, type Socket } from "node:net";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { text } from "node:stream/consumers";

type Reply = { stdout?: string; code?: number; action?: "descendant" | "hold" };
type Command = { command: string; args: string[] };
type Role = "gateway" | "suite" | "descendant";
type Request = { role: Role; pid: number } | (Command & { fixtureRoot: string });

function send(socket: Socket, request: Request) {
  socket.write(JSON.stringify(request) + "\n");
}

async function actor(address: string, command: string, args: string[]) {
  async function hold(role: Role) {
    const socket = createConnection(address);
    process.once("SIGTERM", () => socket.end("term\n"));
    send(socket, { role, pid: process.pid });
    if (role === "descendant") {
      await once(socket, "data");
      assert.ok(typeof process.send === "function");
      process.send("ready");
    }
    socket.resume();
    await once(socket, "close");
  }
  if (command === "descendant") {
    return hold("descendant");
  }
  if (command === "openshell-gateway" && args[0] !== "generate-certs") {
    return hold("gateway");
  }
  const socket = createConnection(address);
  const config = process.env.XDG_CONFIG_HOME;
  assert.ok(config);
  send(socket, { command, args, fixtureRoot: dirname(config) });
  const reply: Reply = JSON.parse(await text(socket));
  if (reply.action === "descendant") {
    const child = spawn(process.execPath, [import.meta.filename, "actor", "descendant"], {
      stdio: ["ignore", "ignore", "inherit", "ipc"],
    });
    const [state] = await Promise.race([once(child, "message"), once(child, "exit")]);
    assert.equal(state, "ready");
    child.disconnect();
    child.unref();
    process.exitCode = 42;
  } else if (reply.action === "hold") {
    await hold("suite");
  } else {
    if (reply.stdout) {
      process.stdout.write(reply.stdout);
    }
    process.exitCode = reply.code ?? 0;
  }
}

function dockerFixture(scenario: string) {
  const name = "openshell-e2e-123-2";
  const sandbox = (namespace: string, owner = "openshell") => [
    "openshell.ai/managed-by=" + owner,
    "openshell.ai/sandbox-namespace=" + namespace,
  ];
  const gateway = "openclaw.ai/openshell-e2e-gateway=" + name;
  const containers = new Map([
    ["aa11", sandbox(name)],
    ["bb22", sandbox(name)],
    ["cc33", sandbox(name + "-other")],
    ["dd44", sandbox(name, "unrelated")],
    ["ee55", [gateway]],
    ["ff66", [gateway + "-other"]],
  ]);
  const networks = new Set([name, name + "-other", "another-network"]);
  function run(args: string[]): Reply {
    if (args[0] === "ps" && args[1] === "-aq") {
      if (scenario === "docker-query-failure") {
        return { code: 17 };
      }
      const labels: string[] = [];
      for (let i = 2; i < args.length; i += 2) {
        assert.equal(args[i], "--filter");
        const filter = args[i + 1];
        assert.ok(filter);
        assert.match(filter, /^label=.+?=.+/u);
        labels.push(filter.slice("label=".length));
      }
      return {
        stdout:
          [...containers]
            .filter(([, actual]) => labels.every((label) => actual.includes(label)))
            .map(([id]) => id)
            .join("\n") + "\n",
      };
    }
    if (args[0] === "rm") {
      assert.deepEqual(args.slice(1, 3), ["-f", "--"]);
      for (const id of args.slice(3)) {
        assert.ok(containers.delete(id));
      }
      return {};
    }
    if (args[0] === "network" && args[1] === "ls") {
      assert.deepEqual(args.slice(2), ["--format", "{{.Name}}"]);
      return { stdout: [...networks].toSorted().join("\n") + "\n" };
    }
    assert.deepEqual(args.slice(0, 2), ["network", "rm"]);
    assert.equal(args.length, 3);
    if (scenario === "docker-mutation-failure") {
      return { code: 19 };
    }
    const network = args[2];
    assert.ok(network && networks.delete(network), "Unexpected fixture network removal");
    return {};
  }
  return { run, containers, networks };
}

async function supervise(root: string, script: string, scenario: string) {
  const { becomeChildSubreaper, isChildSubreaper, inspectChildWaitState, reapChild } =
    await import("@openclaw/proc-safe/reaper");
  const { readProcessIdentity } = await import("@openclaw/proc-safe/identity");
  becomeChildSubreaper();
  assert.ok(isChildSubreaper());
  const docker = dockerFixture(scenario);
  const bin = join(root, "bin");
  const runner = join(root, "runner");
  mkdirSync(bin);
  mkdirSync(runner);
  for (const name of ["openshell-gateway", "openshell", "docker", "fixture-suite", "sleep"]) {
    writeFileSync(
      join(bin, name),
      '#!/bin/sh\nexec "$FIXTURE_NODE" "$FIXTURE_ACTOR" actor ' + name + ' "$@"\n',
      { mode: 0o755 },
    );
  }
  writeFileSync(
    join(bin, "mktemp"),
    '#!/bin/sh\n[ "$#" -eq 2 ] && [ "$1" = -d ] && [ "$2" = /tmp/openshell-e2e.XXXXXX ] || exit 1\ncommand -p mktemp -d "$RUNNER_TEMP/openshell-e2e.XXXXXX"\n',
    { mode: 0o755 },
  );
  const calls: Command[] = [];
  const terminated: Role[] = [];
  const emergency: string[] = [];
  const held = new Map<Socket, Role>();
  const actors = new Map<number, number>();
  let exitCheck: NodeJS.Timeout | undefined;
  const pending = new Map<Socket, "cleanup" | "gateway">();
  const connections = new Set<Socket>();
  const address = "openshell-" + randomUUID();
  let descendant: number | undefined;
  let reapedDescendants = 0;
  let fixtureRoot: string | undefined;
  let failure: Error | undefined;
  let exited = false;
  let gatewayReady = false;
  let firstProbe = true;
  const drained = Promise.withResolvers<void>();

  function reply(socket: Socket, value: Reply = {}) {
    socket.end(JSON.stringify(value));
  }
  function receive(socket: Socket, message: Request) {
    if ("role" in message) {
      const { role } = message;
      held.set(socket, role);
      if (role !== "descendant") {
        const child = readProcessIdentity(message.pid);
        assert.ok(child?.startTimeSinceBootMicros !== undefined && child.parentPid === shell.pid);
        actors.set(child.pid, child.startTimeSinceBootMicros);
      }
      if (role === "descendant") {
        descendant = message.pid;
        socket.write("ready\n");
      } else if (role === "gateway") {
        gatewayReady = true;
      } else {
        assert.equal(scenario, "cancel");
        shell.kill("SIGTERM");
      }
      return;
    }
    const { command, args } = message;
    calls.push({ command, args });
    fixtureRoot ??= message.fixtureRoot;
    assert.equal(fixtureRoot, message.fixtureRoot);
    assert.equal(dirname(fixtureRoot), runner);
    if (command === "docker") {
      reply(socket, docker.run(args));
    } else if (command === "sleep") {
      assert.ok(args.length === 1 && (args[0] === "0.2" || args[0] === "1"));
      if (args[0] === "0.2") {
        pending.set(socket, "cleanup");
      } else {
        reply(socket);
      }
    } else if (command === "openshell-gateway") {
      assert.equal(args[0], "generate-certs");
      mkdirSync(join(fixtureRoot, "pki"));
      reply(socket);
    } else if (command === "fixture-suite") {
      reply(socket, scenario === "cancel" ? { action: "hold" } : {});
    } else {
      assert.equal(command, "openshell");
      if (args[0] === "gateway" && args[1] === "add") {
        pending.set(socket, "gateway");
      } else if (args.at(-1) === "whoami") {
        const fail =
          firstProbe && (scenario === "leader-failure" || scenario === "docker-mutation-failure");
        firstProbe = false;
        reply(socket, fail ? { action: "descendant" } : {});
      } else {
        assert.deepEqual(args.slice(-2), ["sandbox", "list"]);
        reply(socket);
      }
    }
  }
  function actorsExited() {
    if (held.size || descendant !== undefined) {
      return false;
    }
    for (const [pid, birth] of actors) {
      let current;
      try {
        current = readProcessIdentity(pid);
      } catch (error) {
        stop(error);
        return false;
      }
      if (current?.startTimeSinceBootMicros === birth && !current.exited) {
        exitCheck ??= setTimeout(() => {
          exitCheck = undefined;
          settle();
        }, 5);
        return false;
      }
      actors.delete(pid);
    }
    return true;
  }
  function settle() {
    let state = inspectChildWaitState();
    while (state.kind === "exited" && state.pid !== shell.pid) {
      const result = reapChild(state.pid);
      assert.equal(result?.pid, state.pid);
      if (state.pid === descendant) {
        reapedDescendants++;
        descendant = undefined;
      }
      state = inspectChildWaitState();
    }
    if (exited) {
      for (const [socket, role] of held) {
        emergency.push(role);
        held.delete(socket);
        socket.destroy();
      }
    }
    for (const [socket, gate] of pending) {
      if (failure || (gate === "gateway" ? gatewayReady : actorsExited())) {
        reply(socket);
        pending.delete(socket);
      }
    }
    if (exited && state.kind === "none" && connections.size === 0) {
      drained.resolve();
    }
  }

  const server = createServer((socket) => {
    connections.add(socket);
    const input = createInterface({ input: socket });
    input.on("error", stop);
    input.on("line", (line) => {
      try {
        if (line === "term") {
          const role = held.get(socket);
          assert.ok(role);
          terminated.push(role);
        } else {
          receive(socket, JSON.parse(line));
        }
      } catch (error) {
        reply(socket, { code: 1 });
        stop(error);
      }
      settle();
    });
    socket.on("close", () => {
      held.delete(socket);
      connections.delete(socket);
      pending.delete(socket);
      settle();
    });
  });
  server.listen("\0" + address);
  await once(server, "listening");
  const shell = spawn("bash", ["--noprofile", "--norc", script], {
    env: {
      PATH: bin + ":" + process.env.PATH,
      HOME: root,
      RUNNER_TEMP: runner,
      GITHUB_RUN_ID: "123",
      GITHUB_RUN_ATTEMPT: "2",
      OPENSHELL_FIXTURE_SOCKET: address,
      FIXTURE_NODE: process.execPath,
      FIXTURE_ACTOR: import.meta.filename,
    },
    stdio: ["ignore", "inherit", "inherit"],
  });
  function stop(error: unknown) {
    if (failure) {
      return;
    }
    failure = error instanceof Error ? error : new Error(String(error));
    if (!exited) {
      shell.kill("SIGTERM");
    }
    settle();
  }
  function interrupt() {
    stop(new Error("fixture controller was interrupted"));
  }
  process.on("SIGINT", interrupt);
  process.on("SIGTERM", interrupt);
  process.on("SIGCHLD", settle);
  try {
    const [shellStatus] = await once(shell, "exit");
    exited = true;
    settle();
    await drained.promise;
    if (failure) {
      if (scenario === "controller-failure") {
        assert.deepEqual(terminated, ["gateway"]);
      }
      throw failure;
    }
    writeFileSync(
      join(root, "lifecycle.json"),
      JSON.stringify({
        shellStatus,
        calls,
        terminated,
        emergency,
        reapedDescendants,
        fixtureRoot,
        containers: [...docker.containers.keys()].toSorted(),
        networks: [...docker.networks].toSorted(),
      }),
    );
  } finally {
    clearTimeout(exitCheck);
    process.off("SIGCHLD", settle);
    process.off("SIGINT", interrupt);
    process.off("SIGTERM", interrupt);
    for (const socket of connections) {
      socket.destroy();
    }
    server.close();
  }
}

const [mode, arg, ...rest] = process.argv.slice(2);
assert.ok(mode && arg);
if (mode === "actor") {
  await actor("\0" + process.env.OPENSHELL_FIXTURE_SOCKET, arg, rest);
} else {
  const [scenario] = rest;
  assert.ok(scenario);
  await supervise(mode, arg, scenario);
}
