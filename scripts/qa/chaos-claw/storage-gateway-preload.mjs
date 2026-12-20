import { fileURLToPath } from "node:url";
// Fixed --import for the explicit direct Linux mock Gateway only. Inherited execArgv is inert
// in Node Workers, loader threads, helper CLIs and exec descendants. No process-wide TS loader.
import { isMainThread } from "node:worker_threads";
const owner = process.env.OPENCLAW_QA_STORAGE_OWNER;
if (
  isMainThread &&
  owner &&
  owner === String(process.ppid) &&
  process.platform === "linux" &&
  process.argv[1] === fileURLToPath(new URL("../../../dist/index.js", import.meta.url)) &&
  process.argv[2] === "gateway" &&
  process.argv[3] === "run" &&
  process.env.OPENCLAW_BUILD_PRIVATE_QA === "1" &&
  process.env.OPENCLAW_NO_RESPAWN === "1" &&
  process.env.OPENCLAW_QA_ORIGINAL_POST
) {
  delete process.env.OPENCLAW_QA_STORAGE_OWNER;
  const key = Symbol.for("openclaw.qa.sr01.gateway.control.preload");
  if (!Object.hasOwn(globalThis, key)) {
    Object.defineProperty(globalThis, key, { value: true });
    const { tsImport } = await import("tsx/esm/api");
    const { attachStoragePeer } = await tsImport("./storage-gateway-peer.ts", {
      parentURL: import.meta.url,
      tsconfig: fileURLToPath(new URL("../../../tsconfig.json", import.meta.url)),
    });
    // Does not wait for HELLO/ARM or depend on sessions.create during Gateway startup.
    attachStoragePeer(JSON.parse(process.env.OPENCLAW_QA_ORIGINAL_POST));
  }
}

const healthyConfig = process.env.OPENCLAW_QA_HEALTHY_ANSWER;
if (
  healthyConfig &&
  isMainThread &&
  process.platform === "linux" &&
  process.env.OPENCLAW_BUILD_PRIVATE_QA === "1" &&
  process.env.OPENCLAW_NO_RESPAWN === "1" &&
  !owner &&
  !process.env.OPENCLAW_QA_ORIGINAL_POST &&
  process.argv[1] === fileURLToPath(new URL("../../../dist/index.js", import.meta.url)) &&
  process.argv[2] === "gateway" &&
  process.argv[3] === "run"
) {
  delete process.env.OPENCLAW_QA_HEALTHY_ANSWER;
  const config = JSON.parse(healthyConfig);
  if (config.parent === process.ppid) {
    const { Socket } = await import("node:net");
    const { createHash } = await import("node:crypto");
    const { tsImport } = await import("tsx/esm/api");
    const options = {
      parentURL: import.meta.url,
      tsconfig: fileURLToPath(new URL("../../../tsconfig.json", import.meta.url)),
    };
    const { srHealthyAnswerCarrier } = await tsImport(
      "../../../src/infra/sqlite-append-witness.ts",
      options,
    );
    const { wire, knownAnswerRefusal } = await tsImport("./storage-gateway-wire.ts", options);
    const pipe = new Socket({ fd: 3, readable: true, writable: true });
    let carrier,
      state = "warm";
    const lost = () => {
      state = "lost";
      try {
        carrier?.close();
      } catch {
        /* unqualified, never change application settlement */
      }
      pipe.destroy();
    };
    try {
      const refuse = (stage, code) => {
        state = "refusing";
        void link.send("refused", { pid: process.pid, stage, code }).then(() => {
          try {
            carrier?.close();
          } catch {
            /* never a successful seal */
          }
          link.end();
        }, lost);
      };
      const link = wire(
        pipe,
        config.attempt,
        (m) => {
          if (state === "warm" && m.kind === "arm") {
            state = "arming";
            void carrier
              .arm(m.session, m.mainFile, m.untilNs, (arm) => {
                if (state !== "arming") throw new Error("arm-ledger-closed");
                if (process.hrtime.bigint() >= BigInt(m.untilNs))
                  throw new Error("arm-work-deadline");
                state = "armed";
                void link
                  .send("armed", {
                    pid: process.pid,
                    session: m.session,
                    mainFile: m.mainFile,
                    untilNs: m.untilNs,
                    key: config.key,
                    digest: config.digest,
                    count: arm.count,
                    source: arm.source,
                    readySlot: arm.readySlot,
                    routeSlot: arm.routeSlot,
                    prefix: arm.prefix,
                    firstCount: arm.firstCount,
                    finalWord: arm.finalWord,
                    cutNs: arm.cutNs,
                    tid: arm.tid,
                    taskBirth: arm.taskBirth,
                    nodeThreadId: arm.nodeThreadId,
                    processBirth: arm.processBirth,
                    boot: arm.boot,
                    pidNs: arm.pidNs,
                    mountNs: arm.mountNs,
                  })
                  .catch(lost);
              })
              .catch((e) => {
                if (state !== "arming") return;
                const code =
                  e instanceof Error &&
                  knownAnswerRefusal(e.message) &&
                  e.message.startsWith("arm-")
                    ? e.message
                    : "arm-unclassified";
                refuse("arm", code);
              });
          } else if (state === "armed" && m.kind === "seal") {
            state = "sealing";
            const packet = carrier.close();
            void (async () => {
              for (const row of packet.rows) await link.send("row", { row });
              await link.send("sealed", {
                complete: packet.complete,
                count: packet.count,
                digest: createHash("sha256").update(JSON.stringify(packet.rows)).digest("hex"),
              });
              state = "done";
            })().catch(lost);
          } else lost();
        },
        lost,
      );
      try {
        carrier = srHealthyAnswerCarrier(config.attempt, config.key, config.digest);
      } catch (e) {
        const code =
          e instanceof Error && e.message === "unavailable healthy witness"
            ? "bootstrap-unavailable"
            : e instanceof Error && e.message === "no healthy Gateway readiness"
              ? "bootstrap-no-host-slot"
              : "bootstrap-unclassified";
        refuse("bootstrap", code);
      }
    } catch {
      lost();
    }
  }
}
