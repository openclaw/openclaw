import type {
  OpenClawPluginApi,
  OpenClawPluginToolContext,
} from "openclaw/plugin-sdk/plugin-entry";
import { resolveTimeoutMs } from "openclaw/plugin-sdk/time-runtime";
import { jsonResult } from "openclaw/plugin-sdk/tool-results";
import { researchToolDefinition, researchToolSchema } from "./contract.js";
import type { ResearchJobs } from "./jobs.js";
import { managedClient } from "./managed.js";
import { parseValue } from "./validation.js";

const RESULT_ENVELOPE_BYTES = 24_000;

function capabilitySignal(config: OpenClawPluginApi["config"], caller?: AbortSignal) {
  const timeoutMs = resolveTimeoutMs(
    "plugin.deep-research.capabilities",
    caller ? 0 : 10_000,
    config,
  );
  if (!caller) {
    return AbortSignal.timeout(timeoutMs);
  }
  return timeoutMs ? AbortSignal.any([caller, AbortSignal.timeout(timeoutMs)]) : caller;
}

export function createResearchTool(
  api: OpenClawPluginApi,
  context: OpenClawPluginToolContext<2>,
  jobs: ResearchJobs,
) {
  return {
    ...researchToolDefinition,
    async execute(
      _id: string,
      args: unknown,
      signal?: AbortSignal,
      progress: (message: string, jobId?: string) => void = () => {},
    ) {
      context.assertInvocationCurrent();
      signal?.throwIfAborted();
      const input = parseValue(researchToolSchema, args);
      if (input.action === "capabilities") {
        const describeSignal = capabilitySignal(api.config, signal);
        let managed: unknown;
        try {
          const descriptor = await managedClient(api, context)(
            { version: 1, action: "describe" },
            describeSignal,
          );
          managed = descriptor.ok ? descriptor : { available: false, reason: descriptor.reason };
        } catch {
          context.assertInvocationCurrent();
          signal?.throwIfAborted();
          managed = describeSignal.aborted
            ? {
                available: false,
                retryable: true,
                reason:
                  "Managed research capability check timed out. Retry the capabilities action.",
              }
            : {
                available: false,
                reason: "Google research is not activated for this conversation.",
              };
        }
        return jsonResult({
          version: 1,
          portable: { runtime: "isolated-agent-runtime", nativeFunctionCallingRequired: false },
          managed,
        });
      }
      return jobs.withCurrent(context, async (current) => {
        let job =
          input.action === "start"
            ? await jobs.start(input.request, input.idempotencyKey, current, signal, progress)
            : await jobs.get(input.jobId, current);
        if (input.action === "resume") {
          if (job.state === "paused" && !job.cancelRequested) {
            job = await jobs.requestResume(job, current);
          }
          job = await jobs.run(job, current, signal, progress);
        }
        if (input.action === "cancel") {
          job = await jobs.cancel(job, current, signal);
        }
        current.assertInvocationCurrent();
        signal?.throwIfAborted();
        const status = { version: 1, jobId: job.id, state: job.state, progress: job.progress };
        if (input.action === "result") {
          return jsonResult({ ...status, result: job.result });
        }
        if (input.action !== "start" && input.action !== "resume") {
          return jsonResult(status);
        }
        const hint = 'Call action "result" with this jobId for the complete retained result.';
        const withResult = jsonResult({
          ...status,
          result: compactResult(job.result),
          fullResult: hint,
        });
        return Buffer.byteLength(JSON.stringify(withResult)) <= RESULT_ENVELOPE_BYTES
          ? withResult
          : jsonResult({ ...status, fullResult: hint });
      });
    },
  };
}

function compactResult(result: unknown): unknown {
  if (!result || typeof result !== "object" || !("sources" in result)) {
    return result;
  }
  const sources = Array.isArray(result.sources) ? result.sources : [];
  return {
    ...result,
    sources: sources.map((source: unknown) => {
      if (!source || typeof source !== "object") {
        return source;
      }
      return Object.fromEntries(Object.entries(source).filter(([key]) => key !== "text"));
    }),
  };
}
