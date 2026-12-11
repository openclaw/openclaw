import { request } from "node:http";
import { isAbsolute } from "node:path";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import type { SkillSnapshot } from "../types.js";
import { formatSkillsForPromptCore } from "./skill-contract.js";
import { compactPromptSkills } from "./skill-paths.js";

const MAX_BODY_BYTES = 1024 * 1024;
const MAX_RESULT_BYTES = 4096;
const MAX_RESULTS = 20;

const log = createSubsystemLogger("skills/semantic");
const WARN_AFTER_FAILURES = 3;
let consecutiveFailures = 0;

type FallbackReason =
  | "timeout"
  | "socket-unavailable"
  | "ranker-http-error"
  | "invalid-response"
  | "projection-error"
  | "prompt-budget";

class RankingError extends Error {
  constructor(readonly reason: FallbackReason) {
    super(reason);
  }
}

function reportFallback(reason: FallbackReason) {
  consecutiveFailures = Math.min(consecutiveFailures + 1, WARN_AFTER_FAILURES + 1);
  log.debug("Semantic skill discovery", { status: "fallback", reason });
  if (consecutiveFailures === WARN_AFTER_FAILURES) {
    log.warn("Semantic skill discovery is degraded; using the standard skill prompt", {
      reason,
      consecutiveFailures,
    });
  }
}

function requestRankedIds(socketPath: string, body: string): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const req = request(
      {
        socketPath,
        path: "/v1/rank",
        method: "POST",
        agent: false,
        headers: { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(body) },
      },
      (res) => {
        if (res.statusCode !== 200) {
          req.destroy(new RankingError("ranker-http-error"));
          return;
        }
        let data = "";
        res.setEncoding("utf8");
        res.on("data", (chunk: string) => {
          data += chunk;
          if (Buffer.byteLength(data) > MAX_RESULT_BYTES) {
            req.destroy(new RankingError("invalid-response"));
          }
        });
        res.on("error", () => reject(new RankingError("invalid-response")));
        res.on("aborted", () => reject(new RankingError("invalid-response")));
        res.on("end", () => {
          try {
            resolve(JSON.parse(data));
          } catch {
            reject(new RankingError("invalid-response"));
          }
        });
      },
    );
    const timer = setTimeout(() => req.destroy(new RankingError("timeout")), 250);
    req.on("close", () => clearTimeout(timer));
    req.on("error", (error) => {
      reject(error instanceof RankingError ? error : new RankingError("socket-unavailable"));
    });
    req.end(body);
  });
}

export async function projectSemanticSkillPrompt(params: {
  query: string;
  snapshot?: SkillSnapshot;
  socketPath?: string;
  supported?: boolean;
}): Promise<string | undefined> {
  const { socketPath, snapshot, query } = params;
  const baseline = snapshot?.prompt;
  const catalog = snapshot?.discoverySkills;
  if (!socketPath) {
    log.debug("Semantic skill discovery", { status: "disabled" });
    return baseline;
  }
  if (!isAbsolute(socketPath)) {
    reportFallback("socket-unavailable");
    return baseline;
  }
  if (
    params.supported === false ||
    !baseline ||
    !catalog?.length ||
    catalog.length > 1000 ||
    !query.trim() ||
    query.length > 16000 ||
    query.includes("$") ||
    // A nonstandard prefix may contain a delivery note, not just the catalog.
    !/^(?:⚠️ Skills (?:truncated:|catalog using compact format)[^\n]*\n)?\s*The following skills provide specialized instructions/.test(
      baseline,
    ) ||
    catalog.some((skill) => skill.locationNote || skill.disableModelInvocation)
  ) {
    log.debug("Semantic skill discovery", { status: "skipped", reason: "ineligible-turn" });
    return baseline;
  }

  const byId = new Map(catalog.map((skill, index) => [String(index), skill]));
  const body = JSON.stringify({
    version: 1,
    query,
    catalog: [...byId].map(([id, skill]) => ({
      id,
      name: skill.name,
      description: skill.description,
    })),
  });
  if (Buffer.byteLength(body) > MAX_BODY_BYTES) {
    log.debug("Semantic skill discovery", { status: "skipped", reason: "catalog-size" });
    return baseline;
  }

  const start = performance.now();
  try {
    const result = (await requestRankedIds(socketPath, body)) as {
      version?: unknown;
      ids?: unknown;
    };
    const ids = result?.ids;
    if (
      result?.version !== 1 ||
      !Array.isArray(ids) ||
      !ids.length ||
      ids.length > MAX_RESULTS ||
      new Set(ids).size !== ids.length ||
      ids.some((id) => typeof id !== "string" || !byId.has(id))
    ) {
      reportFallback("invalid-response");
      return baseline;
    }

    const candidates = compactPromptSkills(ids.map((id) => byId.get(id)!));
    // Never exceed the previous prompt size or restore slots removed by the count limit.
    const countLimit = snapshot.resolvedSkills?.length ?? 0;
    const selected: typeof candidates = [];
    let formatted = "";
    for (const candidate of candidates) {
      if (selected.length >= countLimit) {
        break;
      }
      const next = formatSkillsForPromptCore([...selected, candidate]);
      if (next.length <= baseline.length) {
        selected.push(candidate);
        formatted = next;
      }
    }
    if (!formatted) {
      log.debug("Semantic skill discovery", { status: "fallback", reason: "prompt-budget" });
      return baseline;
    }
    if (consecutiveFailures >= WARN_AFTER_FAILURES) {
      log.info("Semantic skill discovery recovered");
    }
    consecutiveFailures = 0;
    log.debug("Semantic skill discovery", {
      status: "applied",
      candidateCount: selected.length,
      durationMs: Math.round(performance.now() - start),
    });
    return formatted;
  } catch (error) {
    reportFallback(error instanceof RankingError ? error.reason : "projection-error");
    return baseline;
  }
}
