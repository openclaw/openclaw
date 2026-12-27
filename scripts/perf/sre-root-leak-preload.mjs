import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { isMainThread } from "node:worker_threads";
import { installPreloadEvidence } from "./sre-preload-evidence.mjs";

const OPEN_EVERY_MS = 3000;
const ORIGIN = "sre:root-pileup";

async function loadAdmission() {
  const dist = path.dirname(path.resolve(process.argv[1]));
  const names = readdirSync(dist).filter((entry) => /\.m?js$/.test(entry));
  const preferred = names.filter((entry) => entry.includes("work-admission"));
  const found = {};
  for (const name of new Set([...preferred, ...names])) {
    const source = readFileSync(path.join(dist, name), "utf8");
    for (const method of [
      "tryBeginGatewayRootWorkAdmission",
      "captureGatewayRootWorkReleaseObserver",
    ]) {
      if (found[method] || !source.includes(`function ${method}(`)) {
        continue;
      }
      const alias = new RegExp(`\\b${method} as ([\\w$]+)`).exec(source)?.[1];
      const exports = await import(pathToFileURL(path.join(dist, name)).href);
      if (typeof exports[alias ?? method] === "function") {
        found[method] = exports[alias ?? method];
      }
    }
    if (found.tryBeginGatewayRootWorkAdmission && found.captureGatewayRootWorkReleaseObserver) {
      return found;
    }
  }
  throw new Error("Built root admission and release observer were not found");
}

if (isMainThread) {
  const {
    tryBeginGatewayRootWorkAdmission: begin,
    captureGatewayRootWorkReleaseObserver: captureRelease,
  } = await loadAdmission();
  const leases = [];
  let timer;
  const observations = [];
  let cutoff = Infinity;
  let startedAt;
  const start = (at) => {
    startedAt = at;
    timer = setInterval(() => {
      const observation = { at: Date.now(), admitted: false, retiredAt: 0 };
      observations.push(observation);
      const lease = begin(ORIGIN);
      if (lease?.ownsRoot !== true) {
        return;
      }
      leases.push(lease);
      void lease
        .run(async () => {
          const observe = captureRelease();
          if (!observe) {
            return;
          }
          observe(() => {
            observation.retiredAt = Date.now();
          });
          observation.admitted = true;
        })
        .catch(() => {
          observation.admitted = false;
        });
    }, OPEN_EVERY_MS);
    timer.unref();
  };
  installPreloadEvidence(
    "root-pileup",
    new URL(import.meta.url),
    start,
    (end) => {
      cutoff = end;
      clearInterval(timer);
    },
    () => {
      const measured = observations.filter((entry) => entry.at <= cutoff);
      const admitted = measured.filter((entry) => entry.admitted);
      const retired = admitted.filter(
        (entry) => entry.retiredAt > 0 && entry.retiredAt <= cutoff,
      ).length;
      const held = admitted.length - retired;
      return {
        everyMs: OPEN_EVERY_MS,
        held,
        retired,
        refused: measured.length - admitted.length,
        attempts: measured.length,
        first: measured[0]?.at,
        last: measured.at(-1)?.at,
        longestGapMs: measured.reduce(
          (gap, entry, index) => Math.max(gap, entry.at - (measured[index - 1]?.at ?? startedAt)),
          cutoff - (measured.at(-1)?.at ?? startedAt),
        ),
      };
    },
  );
}
