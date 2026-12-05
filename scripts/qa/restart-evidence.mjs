import fs from "node:fs";
import path from "node:path";

// Never copy message text, log lines or raw error prose into this projection.
const isOccurrenceId = (id) =>
  typeof id === "string" && /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/iu.test(id);
const paired = "gateway-restart-multi-live";
const recovery = "gateway-restart-full-access-live";
const knownErrors = new Set([
  "missing-api-key",
  "failover",
  "timeout",
  "codex-app-server",
  "auth",
  "tool-error",
  "scenario-failure",
  "capture-missing",
]);

function read(file, json = false) {
  try {
    const text = fs.readFileSync(file, "utf8");
    return json ? JSON.parse(text) : text;
  } catch {
    // Missing, unfinished or malformed captures are not negative evidence.
    return null;
  }
}

function selected(dir, id) {
  const summary = read(path.join(dir, "qa-suite-summary.json"), true);
  return summary?.run?.status === "completed" &&
    summary.run.scenarioIds?.length === 1 &&
    summary.run.scenarioIds[0] === id &&
    summary.scenarios?.length === 1
    ? summary
    : null;
}

function gatewayRestartCount(log, metrics, id) {
  const samples = metrics?.gatewayProcessRssSamples;
  if (!log || !Array.isArray(samples)) {
    return null;
  }
  const at = (boundary) =>
    Date.parse(samples.find((s) => s?.label === "scenario:" + id + ":" + boundary)?.at);
  const start = at("start"),
    finish = at("finish");
  let baseline = false,
    end = false,
    boots = 0,
    restarting = false;
  for (const line of log.split(/\r?\n/u)) {
    const match = /^(\S+) \[gateway\] (.*)$/u.exec(line);
    if (!match) {
      continue;
    }
    const [, timestamp, message] = match;
    const time = Date.parse(timestamp);
    const listening = message.startsWith("http server listening (");
    if (time < start && listening) {
      baseline = true;
    }
    if (time >= finish && message === "received SIGTERM; shutting down") {
      end = true;
    }
    if (!(start <= time && time <= finish)) {
      continue;
    }
    if (message.startsWith("restart mode:")) {
      if (restarting) {
        return null;
      }
      restarting = true;
    } else if (listening) {
      if (!restarting) {
        return null;
      }
      restarting = false;
      boots++;
    }
  }
  // A request is not a replacement. Require a bounded capture and a new bound listener for each restart.
  return baseline && end && !restarting && !log.includes("[qa-lab] older gateway logs truncated")
    ? boots
    : null;
}

function project(dir, id) {
  const summary = selected(dir, id);
  const parent = summary?.scenarios[0];
  const occurrences = summary?.evidence?.occurrences;
  const occurrence =
    Array.isArray(occurrences) && occurrences.find((o) => o?.id === parent?.evidenceOccurrenceId);
  const comparison = occurrence?.id,
    instance = occurrence?.scenario?.instanceOccurrenceId;
  return (id === paired ? ["openclaw", "codex"] : ["openclaw"]).map((runtime) => {
    const cell = parent?.runtimeParity?.cells?.[runtime];
    const relative =
      id === recovery
        ? "flow"
        : isOccurrenceId(comparison) && isOccurrenceId(instance)
          ? ["flow", "runtime-cells", instance, comparison, runtime].join("/")
          : null;
    const leafDir = relative && path.join(dir, relative);
    const leaf = leafDir && selected(leafDir, id);
    const row = leaf?.scenarios?.[0];
    const linked =
      isOccurrenceId(row?.evidenceOccurrenceId) &&
      (id === recovery
        ? row.evidenceOccurrenceId === parent?.evidenceOccurrenceId
        : Array.isArray(summary?.evidence?.entries) &&
          summary.evidence.entries.some(
            (entry) =>
              entry?.effective &&
              entry.binding?.occurrenceId === row.evidenceOccurrenceId &&
              Array.isArray(entry.execution?.artifacts) &&
              entry.execution.artifacts.some(
                (a) =>
                  a?.kind === "summary" &&
                  typeof a.path === "string" &&
                  a.path.endsWith("/" + relative + "/qa-suite-summary.json"),
              ),
          ));
    const result = linked ? row : id === recovery ? parent : null;
    const status = cell?.status ?? result?.status;
    const steps = Array.isArray(result?.steps) ? result.steps : [];
    const failed = steps.find((s) => s?.status === "fail");
    const message = typeof failed?.details === "string" ? failed.details.split("\n", 1)[0] : "";
    const action = result?.restartTrace?.failedAction;
    const checkpoint =
      /^Pending restart checkpoint not observed; checkpoint=([123]) nativeWait=(matched|unconfirmed|not-recorded|unknown)$/u.exec(
        message,
      );
    const count = gatewayRestartCount(
      linked ? read(path.join(leafDir, "artifacts/gateway-runtime/gateway.stdout.log")) : null,
      linked ? leaf.metrics : null,
      id,
    );
    const witness = result?.restartTrace?.turn;
    let source = "capture-missing";
    let occurred = null;
    if (witness === "before-inbound") {
      source = witness;
      occurred = false;
    } else if (witness === "pending-checkpoint" || witness === "session-model-output") {
      source = witness;
      occurred = true;
    } else if (
      Array.isArray(cell?.toolCalls) &&
      cell.toolCalls.some((t) => t?.tool === "qa_restart_wait")
    ) {
      source = "checkpoint-tool-call";
      occurred = true;
    } else if (
      id === recovery &&
      steps.some(
        (s) =>
          s?.status === "pass" &&
          s.name === "preserves full access through an ambiguous interrupted call",
      )
    ) {
      source = "passed-checkpoint-flow";
      occurred = true;
    } else if (witness === "unknown") {
      source = "no-model-witness";
    }
    return {
      scenario: id,
      runtime,
      occurrence: isOccurrenceId(result?.evidenceOccurrenceId) ? result.evidenceOccurrenceId : null,
      status: ["pass", "fail", "skip"].includes(status) ? status : "unknown",
      firstFailure: failed
        ? {
            step: steps.indexOf(failed) + 1,
            action:
              typeof action?.id === "string" &&
              /^[1-9]\d{0,2}(?:\.[1-9]\d{0,2}){1,4}$/u.test(action.id)
                ? action.id
                : null,
            class:
              action?.kind === "assertion"
                ? "assertion"
                : checkpoint
                  ? "checkpoint-not-observed"
                  : knownErrors.has(cell?.runtimeErrorClass)
                    ? cell.runtimeErrorClass
                    : "step-failure",
            ...(checkpoint ? { checkpoint: Number(checkpoint[1]), nativeWait: checkpoint[2] } : {}),
          }
        : null,
      turn: { occurred, source },
      gatewayRestarts: {
        count,
        source: count === null ? null : "scenario-window-restart-and-listen",
      },
    };
  });
}

const [pinnedDir, recoveryDir] = process.argv.slice(2);
if (!pinnedDir || !recoveryDir) {
  throw new Error("Usage: restart-evidence.mjs PINNED_SUITE_DIR FULL_ACCESS_SUITE_DIR");
}
console.log(
  JSON.stringify([...project(pinnedDir, paired), ...project(recoveryDir, recovery)], null, 2),
);
