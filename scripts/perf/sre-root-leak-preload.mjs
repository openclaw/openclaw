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
  const { begin } = await loadAdmission();
  const leases = [];
  let timer;
  const observations = [];
  let cutoff = Infinity;
  let startedAt;
  const start = (at) => {
    startedAt = at;
    timer = setInterval(() => {
      const at = Date.now();
      const lease = begin(ORIGIN);
      const admitted = lease?.ownsRoot === true;
      if (admitted) leases.push(lease);
      observations.push({ at, admitted });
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
      const held = measured.filter((entry) => entry.admitted).length;
      return {
        everyMs: OPEN_EVERY_MS,
        held,
        refused: measured.length - held,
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
