import { resolveControlUiSessionLinkBase } from "../config/control-ui-link-base.js";
import type { OpenClawConfig } from "../config/types.js";
import { createGatewayProtectedCommandGate } from "./protected-command-approval.js";
import { createProtectedCommandRunner } from "./protected-command-runner.js";
import type { createProtectedCommandSubmissions } from "./protected-command-submission.js";

type GateOptions = Parameters<typeof createGatewayProtectedCommandGate>[0];

export async function offerProtectedCommandInput(
  options: Omit<GateOptions, "openApprovedStdin"> & {
    cfg: OpenClawConfig;
    submissions: ReturnType<typeof createProtectedCommandSubmissions>;
    send: (text: string) => Promise<void>;
    revalidate?: () => Promise<void>;
    observeExit?: (result: Promise<number | null>) => void;
    signal?: AbortSignal;
  },
) {
  const base = resolveControlUiSessionLinkBase(options.cfg);
  const approval = options.manager.getLocalSnapshot(options.approved.approvalId);
  if (!base?.startsWith("https://") || approval?.decision !== "allow-once") {
    return null;
  }
  const gate = createGatewayProtectedCommandGate({
    ...options,
    openApprovedStdin: createProtectedCommandRunner(
      undefined,
      options.revalidate,
      options.observeExit,
      options.signal,
    ),
  });
  if (!gate) {
    return null;
  }
  const release = options.manager.retainForHandoff(approval.id);
  if (!release) {
    return null;
  }
  const prompt = options.submissions.issue({
    binding: options.approved,
    gate,
    expiresAtMs: approval.expiresAtMs,
  });
  if (!prompt) {
    release();
    return null;
  }
  const timer = setTimeout(prompt.cancel, Math.max(0, approval.expiresAtMs - Date.now()));
  timer.unref();
  options.signal?.addEventListener("abort", prompt.cancel, { once: true });
  void prompt.result.then(() => {
    release();
    clearTimeout(timer);
    options.signal?.removeEventListener("abort", prompt.cancel);
  });
  if (options.signal?.aborted) {
    prompt.cancel();
    return null;
  }
  try {
    await options.send(
      `Enter the one-time command value in OpenClaw: <${base}/ask/${prompt.id}>. Do not reply with the value.`,
    );
    return prompt;
  } catch {
    prompt.cancel();
    return prompt;
  }
}
