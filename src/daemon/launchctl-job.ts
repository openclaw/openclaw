import {
  parseStrictInteger,
  parseStrictNonNegativeInteger,
  parseStrictPositiveInteger,
} from "@openclaw/normalization-core/number-coercion";

export type LaunchctlPrintInfo = {
  state?: string;
  subState?: "idle" | "waiting-for-trigger";
  pid?: number;
  lastExitStatus?: number;
  lastExitReason?: string;
};

/** Parse only the selected job's root fields; nested jobs and environments are not its identity. */
export function parseLaunchctlJob(output: string, serviceTarget: string) {
  if (!output.startsWith(`${serviceTarget} = {\n`)) {
    throw new Error(`Cannot parse launchd job ${serviceTarget}`);
  }
  const fields = new Map<string, string>();
  for (const [, name, value] of output.matchAll(/^\t([^\t\n=]+) = (.+)$/gm)) {
    if (fields.has(name!)) {
      throw new Error(`Duplicate launchd job field ${name}`);
    }
    fields.set(name!, value!);
  }
  let argumentsBlock: string | undefined;
  let demandEvents = false;
  const environments = new Map<string, string>();
  const headers = /^\t(arguments|event triggers|(?:inherited |default )?environment) = \{$/gm;
  for (const header of output.matchAll(headers)) {
    const rest = output.slice(header.index + header[0].length);
    // launchctl prints values verbatim. A tab-indented brace inside a value can
    // end a line, but the block's brace precedes a root field or the end of the job.
    const end = rest.search(/\n\t\}\n+(?:\t[^\t\n=]+ = |\}\s*$)/);
    if (end === -1) {
      continue;
    }
    const body = rest.slice(1, end + 1);
    if (header[1] === "arguments") {
      argumentsBlock = body;
    } else if (header[1] === "event triggers") {
      // PathState implements conditional KeepAlive even when launchctl prints keepalive = 0.
      demandEvents = body
        .split(/(?=^\t\t[^\t\n]+ => \{$)/m)
        .every(
          (event) =>
            !event.startsWith("\t\tcom.apple.launchd.PathState => {") &&
            /^\t\t\tkeepalive = 0$/m.test(event),
        );
    } else {
      environments.set(header[1]!, body);
    }
  }
  const runtime: LaunchctlPrintInfo = {};
  const state = fields.get("state")?.trim();
  if (state) {
    runtime.state = state;
  }
  const pid = parseStrictPositiveInteger(fields.get("pid"));
  if (pid !== undefined) {
    runtime.pid = pid;
  }
  const properties = fields.get("properties")?.split(/[\s|]+/u);
  // Timers and incoming events wait for demand. KeepAlive and its semaphores can respawn a job.
  if (
    state === "not running" &&
    pid === undefined &&
    properties &&
    !properties.includes("keepalive") &&
    !fields.has("semaphores") &&
    (!fields.has("event triggers") || demandEvents)
  ) {
    runtime.subState =
      demandEvents || fields.has("run interval") || fields.has("sockets") || fields.has("endpoints")
        ? "waiting-for-trigger"
        : "idle";
  }
  const status = parseStrictInteger(fields.get("last exit status"));
  if (status !== undefined) {
    runtime.lastExitStatus = status;
  }
  const exitReason = fields.get("last exit reason")?.trim();
  if (exitReason) {
    runtime.lastExitReason = exitReason;
  }
  return {
    fields,
    runs: parseStrictNonNegativeInteger(fields.get("runs")),
    runtime,
    propertyTokens: properties,
    arguments: argumentsBlock
      ?.split("\n")
      .filter((line) => line.startsWith("\t\t"))
      .map((line) => line.slice(2)),
    environment: environments.get("environment"),
    environmentBlocks: [...environments.values()].join("\n"),
  };
}
