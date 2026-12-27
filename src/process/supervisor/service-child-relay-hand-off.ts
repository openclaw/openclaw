import type { ChildProcess } from "node:child_process";
import { once } from "node:events";
import type { Readable } from "node:stream";
import { raceWithTimeout } from "@openclaw/retry";
import { resolveTimeoutMs } from "../../config/timeout-defaults.js";
import { GRACEFUL_CANCEL_TIMEOUT_MS } from "./cancellation-policy.js";
import type { ServiceChildControlPayload } from "./service-child-protocol.js";
import type { ProcessRelease, ReleasedProcess } from "./types.js";

export function createServiceChildHandOff(
  child: ChildProcess,
  generation: string,
  sendControlMessage: (payload: ServiceChildControlPayload) => Promise<void>,
  params: {
    lineage: Readable | null;
    useLinuxSubreaper: boolean;
    outputs: Array<{ end: () => void }>;
  },
) {
  let receipt: ProcessRelease | undefined;
  return {
    get receipt() {
      return receipt;
    },
    accept(survivors: ReleasedProcess[], receiptSequence: number) {
      receipt = { status: "released", survivors };
      void sendControlMessage({ type: "closing-ack", closingSequence: receiptSequence }).catch(
        () => {},
      );
      params.lineage?.destroy();
      if (!params.useLinuxSubreaper && child.connected) {
        child.send({ type: "release", generation }, () => {});
      }
      child.stdin?.destroy();
      const cutOff = setTimeout(
        () => {
          for (const output of params.outputs) {
            output.end();
          }
          child.stdout?.destroy();
          child.stderr?.destroy();
        },
        resolveTimeoutMs("process.graceful-cancel", GRACEFUL_CANCEL_TIMEOUT_MS),
      );
      cutOff.unref();
      void Promise.all(
        [child.stdout, child.stderr].map((stream) =>
          stream && !stream.destroyed
            ? once(stream, "close").catch(() => undefined)
            : Promise.resolve(undefined),
        ),
      ).then(() => clearTimeout(cutOff));
      if (params.useLinuxSubreaper && child.connected) {
        child.disconnect();
      }
      child.unref();
    },
    async request(active: boolean, settled: Promise<unknown>) {
      if (active) {
        await raceWithTimeout(
          () =>
            sendControlMessage({ type: "release" }).then(
              () => settled,
              () => undefined,
            ),
          resolveTimeoutMs("process.graceful-cancel", GRACEFUL_CANCEL_TIMEOUT_MS),
          () => undefined,
          { ref: false },
        );
      }
      return receipt?.survivors;
    },
  };
}
