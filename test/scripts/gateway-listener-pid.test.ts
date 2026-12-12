import { spawn } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:net";
import { createInterface } from "node:readline";
import { expect, it } from "vitest";
import { gatewayListenerPid } from "../../scripts/e2e/lib/upgrade-survivor/gateway-listener-pid.mjs";
import { reserveTestPortListener } from "../../src/test-utils/port-claims.js";
import { runQaGatewayFixture } from "../helpers/qa-gateway-cleanup.js";

it.runIf(process.platform === "linux")(
  "requires the supervised Gateway to own every listener even with a private worker",
  async ({ signal }) => {
    const fixture = await reserveTestPortListener({
      offsets: [0],
      createListener: createServer,
      signal,
    });
    const { port } = fixture.claim;
    const worker = spawn("python3", [
      "-u",
      "-c",
      [
        "import ctypes, socket, sys",
        "assert ctypes.CDLL(None).prctl(4, 0, 0, 0, 0) == 0", // PR_SET_DUMPABLE
        "print('ready')",
        "input()",
        "listener = socket.socket()",
        "listener.bind(('127.0.0.2', int(sys.argv[1])))",
        "listener.listen()",
        "print('listening')",
        "input()",
      ].join("\n"),
      String(port),
    ]);
    const lines = createInterface({ input: worker.stdout })[Symbol.asyncIterator]();
    const closed = new Promise<void>((resolve) => {
      worker.once("close", () => resolve());
    });
    await runQaGatewayFixture(
      async () => {
        await once(worker, "spawn");
        expect((await lines.next()).value).toBe("ready");
        expect(gatewayListenerPid(process.pid, port, process.pid)).toBe(process.pid);
        expect(() => gatewayListenerPid(worker.pid, port, process.pid)).toThrow("managed service");
        worker.stdin.write("\n");
        expect((await lines.next()).value).toBe("listening");
        expect(() => gatewayListenerPid(process.pid, port, process.pid)).toThrow("every socket");
      },
      async () => {
        worker.kill();
        await closed;
      },
      fixture.releaseListener,
      fixture.claim.release,
    );
  },
);
