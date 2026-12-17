import { randomUUID } from "node:crypto";
import path from "node:path";
import type { SsrFPolicy } from "openclaw/plugin-sdk/security-runtime";
import type { BrowserContext } from "playwright-core";
import { getOptionalBrowserStateRuntime } from "../browser-runtime-state.js";
import { writeExternalFileWithinOutputRoot } from "./output-files.js";
import { DEFAULT_TRACE_DIR } from "./paths.js";
import { pageTargetId } from "./pw-session-page-target.js";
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
  const requests = getOptionalBrowserStateRuntime()?.loginRequests;
  if (requests?.size) {
    const targets = await Promise.all(context.pages().map(pageTargetId));
    if (targets.some((id) => !id || requests.has(id))) {
      throw new Error("Wait for sign-in to finish before recording.");
    }
  }
  if (ctxState.submissions) {
    throw new Error("Wait for sign-in to finish before recording.");
  }
  if (ctxState.traceActive || ctxState.traceStarting || ctxState.traceStopping) {
    throw new Error("Trace already running. Stop the current trace before starting a new one.");
  }
  ctxState.traceStarting = context.tracing.start({
    screenshots: opts.screenshots ?? true,
    snapshots: opts.snapshots ?? true,
    sources: opts.sources ?? false,
  });
  try {
    await ctxState.traceStarting;
    ctxState.traceActive = true;
    ctxState.stoppedTrace = undefined;
  } finally {
    ctxState.traceStarting = undefined;
  }
}

async function stopTrace(context: BrowserContext, destination: string) {
  const state = ensureContextState(context);
  state.traceStopping = writeExternalFileWithinOutputRoot({
    rootDir: DEFAULT_TRACE_DIR,
    path: destination,
    write: async (tempPath) => {
      await context.tracing.stop({ path: tempPath });
      state.traceActive = false;
    },
  });
  try {
    return await state.traceStopping;
  } finally {
    state.traceStopping = undefined;
  }
}

export async function stopTraceForPrivateEntry(context: BrowserContext) {
  const state = ensureContextState(context);
  await state.traceStarting;
  if (state.traceStopping) {
    await state.traceStopping;
  } else if (state.traceActive) {
    state.stoppedTrace = await stopTrace(
      context,
      path.join(DEFAULT_TRACE_DIR, `browser-trace-${randomUUID()}.zip`),
    );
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
  if (ctxState.traceStopping) {
    return await ctxState.traceStopping;
  }
  if (ctxState.stoppedTrace) {
    const saved = ctxState.stoppedTrace;
    ctxState.stoppedTrace = undefined;
    return saved;
  }
  if (!ctxState.traceActive) {
    throw new Error("No active trace. Start a trace before stopping it.");
  }
  return await stopTrace(context, opts.path);
}
