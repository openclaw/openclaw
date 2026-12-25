import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { runWithSpawnBroker } from "../process/spawn-broker/context.js";
import { createBrokerExecaAdmissionFailure } from "../process/spawn-broker/execa-protocol.js";
import { SpawnBrokerError } from "../process/spawn-broker/protocol.js";
import * as childRuntime from "./child-runtime-viability.js";
import { resolveGatewayUpdateRefusal } from "./process-respawn.js";

const directories = useAutoCleanupTempDirTracker(afterEach);

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

async function refusalFor(content: string | undefined, name = "node") {
  const directory = directories.make("openclaw-launcher-node-");
  if (content !== undefined) {
    await fs.writeFile(path.join(directory, "node"), content, { mode: 0o755 });
  }
  vi.stubEnv("OPENCLAW_LAUNCHER_IPC", "1");
  vi.stubGlobal(
    "process",
    Object.create(process, { argv0: { value: path.join(directory, name) } }),
  );
  return (await resolveGatewayUpdateRefusal())?.reason;
}

it.skipIf(process.platform === "win32").each([
  ["is missing", undefined],
  ["cannot load a library", "#!/bin/sh\necho 'libnode.so: cannot open' >&2; exit 127\n"],
  ["has lost its loader", "#!/missing/loader\n"],
  ["may not run its loader", "#!/etc/passwd\n"],
  ["is terminated by something else", "#!/bin/sh\nkill -TERM $$\n"],
  ["answers nothing", "#!/bin/sh\nexit 0\n"],
  ["answers something else", "#!/bin/sh\necho hello\n"],
  ["is too old", "#!/bin/sh\necho v22.24.0\n"],
  ["is an unsupported release", "#!/bin/sh\necho v25.9.0\n"],
  ["is a Bun that is too old", "#!/bin/sh\necho 1.3.5\n"],
])("refuses an update when the launcher's Node %s", async (_, content) => {
  expect(await refusalFor(content)).toBe("launcher-node-unavailable");
});

it.skipIf(process.platform === "win32")("refuses a completed launcher Node crash", async () => {
  // A host core-dump handler can delay real SIGILL delivery past the probe deadline.
  using probe = vi.spyOn(childRuntime, "probeChildRuntimeExecutable").mockResolvedValue({
    stdout: "",
    stderr: "",
    status: null,
    signal: "SIGILL",
    inconclusive: false,
  });
  expect(await refusalFor("#!/bin/sh\necho v24.22.1\n")).toBe("launcher-node-unavailable");
  expect(probe).toHaveBeenCalledOnce();
});

it.skipIf(process.platform === "win32")(
  "refuses an update when a file replaced the launcher's Node directory",
  async () => {
    expect(await refusalFor("#!/bin/sh\necho v24.22.1\n", "node/node")).toBe(
      "launcher-node-unavailable",
    );
  },
);

it.skipIf(process.platform === "win32").each([
  ["a release", "echo v24.22.1"],
  ["a release candidate", "echo v27.0.0-rc.1"],
  ["a nightly", "echo v27.0.0-nightly202612240123456789"],
  ["Bun", "echo 1.4.4"],
  ["a Bun canary", "echo 1.4.5-canary.12+0a1b2c3d4"],
  ["this Node", `exec '${process.execPath}' "$@"`],
  ["no answer in time", "exec sleep 30"],
  ["an error after our timeout", "trap 'exit 1' TERM; while :; do sleep 0.1; done"],
])("allows an update when the launcher runtime gives %s", async (_, script) => {
  expect(await refusalFor(`#!/bin/sh\n${script}\n`)).toBeUndefined();
});

it.skipIf(process.platform === "win32").each([
  ["allows", "the spawn broker is full", new SpawnBrokerError("capacity exceeded"), undefined],
  [
    "refuses",
    "the system cannot start Node",
    Object.assign(new Error("spawn EAGAIN"), { code: "EAGAIN" }),
    "launcher-node-unavailable",
  ],
])("%s an update when %s", async (_action, _cause, error, reason) => {
  const broker = {
    spawnExeca: () => ({
      child: { once: () => {}, waitForClose: async () => {} },
      result: Promise.resolve(createBrokerExecaAdmissionFailure(error)),
    }),
  } as unknown as Parameters<typeof runWithSpawnBroker>[0];
  expect(await runWithSpawnBroker(broker, () => refusalFor("#!/bin/sh\necho v24.22.1\n"))).toBe(
    reason,
  );
});
