// Fault mode "root-pileup" for team-shape-stress.ts: pass with --gateway-preload.
// From the start of the measured window, open one Gateway root work admission every
// 3 s (20 per minute) through the built tryBeginGatewayRootWorkAdmission and never
// release it, the way a holder that never settles would. Open roots then grow with
// time (status: shutdownBudget.activeWork.rootRequests) and a later restart must
// drain or time out on them. Synthetic: it names no real holder (lane 2's SSE client
// variant exercises a real one). Writes sre-root-leak.jsonl into the run's output.
import { appendFileSync, readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { isMainThread } from "node:worker_threads";

const OPEN_EVERY_MS = 3_000;
const ORIGIN = "sre:root-pileup";

async function loadAdmission() {
  const dist = path.dirname(path.resolve(process.argv[1]));
  const names = readdirSync(dist).filter((entry) => /\.m?js$/.test(entry));
  const preferred = names.filter((entry) => entry.includes("work-admission"));
  for (const name of [...preferred, ...names]) {
    const source = readFileSync(path.join(dist, name), "utf8");
    if (!source.includes("function tryBeginGatewayRootWorkAdmission(")) {
      continue;
    }
    const alias = /\btryBeginGatewayRootWorkAdmission as ([\w$]+)/.exec(source)?.[1];
    // Same file URL as the Gateway's own import, so the same admission state.
    const exports = await import(pathToFileURL(path.join(dist, name)).href);
    const begin = exports[alias ?? "tryBeginGatewayRootWorkAdmission"];
    if (typeof begin === "function") {
      return { begin, chunk: name };
    }
  }
  throw new Error("Built tryBeginGatewayRootWorkAdmission was not found");
}

if (isMainThread) {
  const leases = [];
  let timer;
  let started = false;
  let stopped = false;
  let output;
  let refused = 0;
  const record = (phase, extra = {}) =>
    output &&
    appendFileSync(
      path.join(output, "sre-root-leak.jsonl"),
      `${JSON.stringify({ atEpochMs: Date.now(), phase, held: leases.length, refused, ...extra })}\n`,
    );
  process.on("message", (message) => {
    if (message?.channel !== "team-shape-stress") {
      return;
    }
    if (message.action === "start" && !started && !stopped) {
      started = true;
      output = message.output;
      void loadAdmission()
        .then(({ begin, chunk }) => {
          if (stopped) return;
          record("start", { chunk, everyMs: OPEN_EVERY_MS, origin: ORIGIN });
          let ticks = 0;
          timer = setInterval(() => {
            const lease = begin(ORIGIN);
            if (lease) {
              leases.push(lease);
            } else {
              // Admission closed (restart drain or suspension): nothing new opens.
              refused += 1;
            }
            if (++ticks % 20 === 0) {
              record("sample");
            }
          }, OPEN_EVERY_MS);
          timer.unref();
        })
        .catch((/** @type {unknown} */ error) =>
          record("error", { message: error instanceof Error ? error.message : String(error) }),
        );
    } else if (message.action === "stop" && !stopped) {
      stopped = true;
      if (timer) clearInterval(timer);
      record("stop");
    }
  });
}
