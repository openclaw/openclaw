import type { ChildProcess } from "node:child_process";
import { once } from "node:events";
import type { Readable } from "node:stream";
import { raceWithTimeout } from "@openclaw/retry";
import { GRACEFUL_CANCEL_TIMEOUT_MS } from "./cancellation-policy.js";
import type { ServiceChildControlPayload } from "./service-child-protocol.js";
import type { ProcessRelease, ReleasedProcess } from "./types.js";

/**
 * Host side of a hand-off: the owner exits custody without signalling, and its
 * receipt replaces lineage EOF and group extinction that released processes still hold.
 */
export function createServiceChildHandOff(
  child: ChildProcess,
  generation: string,
  sendControlMessage: (payload: ServiceChildControlPayload) => Promise<void>,
  params: {
    lineage: Readable | null;
    useLinuxSubreaper: boolean;
    /** Host output relays; their output ends at hand-off. */
    outputs: Array<{ end: () => void }>;
  },
) {
  let receipt: ProcessRelease | undefined;
  let requested = false;
  return {
    get requested() {
      return requested;
    },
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
        // The relay otherwise joins group extinction before it exits.
        child.send({ type: "release", generation }, () => {});
      }
      child.stdin?.destroy();
      // Keep reading what the owner already relayed: it ends its outputs right after
      // hand-off. Only a stalled owner is cut off, so no relayed output is lost.
      const cutOff = setTimeout(() => {
        for (const output of params.outputs) {
          output.end();
        }
        child.stdout?.destroy();
        child.stderr?.destroy();
      }, GRACEFUL_CANCEL_TIMEOUT_MS);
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
      // The owner can outlive a one-shot host while it drains a handed-off root.
      child.unref();
    },
    /** Ask a running owner to hand off; undefined means cancellation must stop it instead. */
    async request(active: boolean, settled: Promise<unknown>) {
      if (active) {
        requested = true;
        await raceWithTimeout(
          () =>
            sendControlMessage({ type: "release" }).then(
              () => settled,
              () => undefined,
            ),
          GRACEFUL_CANCEL_TIMEOUT_MS,
          () => undefined,
          { ref: false },
        );
      }
      return receipt?.survivors;
    },
  };
}
