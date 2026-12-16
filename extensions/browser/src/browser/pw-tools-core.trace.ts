import type { SsrFPolicy } from "openclaw/plugin-sdk/security-runtime";
import { writeExternalFileWithinOutputRoot } from "./output-files.js";
import { DEFAULT_TRACE_DIR } from "./paths.js";
import { ensureContextState, getPageForTargetId } from "./pw-session.js";

export async function traceStartViaPlaywright(opts: {
  cdpUrl: string;
  cdpPolicy: SsrFPolicy;
  targetId?: string;
  screenshots?: boolean;
  snapshots?: boolean;
  sources?: boolean;
}): Promise<void> {
  const page = await getPageForTargetId(opts);
  const context = page.context();
  const ctxState = ensureContextState(context);
  if (ctxState.submissions) {
    throw new Error("Wait for sign-in to finish before recording.");
  }
  if (ctxState.traceActive || ctxState.traceStarting) {
    throw new Error("Trace already running. Stop the current trace before starting a new one.");
  }
  ctxState.traceStarting = true;
  try {
    await context.tracing.start({
      screenshots: opts.screenshots ?? true,
      snapshots: opts.snapshots ?? true,
      sources: opts.sources ?? false,
    });
    ctxState.traceActive = true;
  } finally {
    ctxState.traceStarting = false;
  }
}

export async function traceStopViaPlaywright(opts: {
  cdpUrl: string;
  cdpPolicy: SsrFPolicy;
  targetId?: string;
  path: string;
}): Promise<string> {
  const page = await getPageForTargetId(opts);
  const context = page.context();
  const ctxState = ensureContextState(context);
  if (!ctxState.traceActive) {
    throw new Error("No active trace. Start a trace before stopping it.");
  }
  return await writeExternalFileWithinOutputRoot({
    rootDir: DEFAULT_TRACE_DIR,
    path: opts.path,
    write: async (tempPath) => {
      await context.tracing.stop({ path: tempPath });
      ctxState.traceActive = false;
    },
  });
}
