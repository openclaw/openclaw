import type { SpawnInitiation } from "../process/spawn-initiation.js";
import type { ExecToolDetails } from "./bash-tools.exec-result.types.js";
import type { AgentToolResult } from "./runtime/index.js";

export class ExecProcessPreflightError extends Error {
  constructor(readonly result: AgentToolResult<ExecToolDetails>) {
    super("exec denied by final preflight");
  }

  static unwrap(error: unknown): AgentToolResult<ExecToolDetails> {
    if (error instanceof ExecProcessPreflightError) {
      return error.result;
    }
    throw error;
  }
}

export class ExecShellDriftError extends ExecProcessPreflightError {
  readonly guidance: string;

  constructor(target: "shell" | "working directory") {
    const guidance = `Exec denied. The approved ${target} changed. Check the ${target} and submit again for approval.`;
    super({
      content: [{ type: "text", text: guidance }],
      details: {
        status: "failed",
        code: "SYSTEM_RUN_DENIED",
        reason: "not-dispatched",
        exitCode: null,
        timedOut: false,
        durationMs: 0,
        aggregated: guidance,
      },
    });
    this.guidance = guidance;
  }
}

export function createExecLaunchLifecycle(
  initialInitiation?: SpawnInitiation,
  initialRelease?: (reason?: "retry") => void,
) {
  let initiateSpawn = initialInitiation;
  let releaseSpawn = initialRelease;
  let initiated = false;
  const release = (reason?: "retry") => releaseSpawn?.(reason);
  return {
    get initiated() {
      return initiated;
    },
    release,
    async prepare(
      beforeSpawn: (() => Promise<AgentToolResult<ExecToolDetails> | undefined>) | undefined,
    ) {
      const denied = await beforeSpawn?.();
      if (denied) {
        throw new ExecProcessPreflightError(denied);
      }
    },
    dispose() {
      release();
      releaseSpawn = undefined;
      initiateSpawn = undefined;
    },
    wrap(assertCurrent: () => void, assertPolicy?: () => void): SpawnInitiation {
      return (launch, settlement) => {
        assertCurrent();
        assertPolicy?.();
        const initiate = () => {
          initiated = true;
          return launch();
        };
        try {
          return initiateSpawn ? initiateSpawn(initiate, settlement) : initiate();
        } finally {
          if (!settlement) {
            release();
          }
        }
      };
    },
  };
}
