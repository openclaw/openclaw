import type { OpenClawConfig } from "../../../config/types.openclaw.js";
import { bindHarnessReplyMedia } from "../../harness/reply-media.js";
import type { SandboxContext } from "../../sandbox/types.js";
import type { EmbeddedRunAttemptWithReceiptEvidence } from "./attempt-result.js";

export async function preparePlacementReplyMedia(params: {
  attempt: Parameters<typeof bindHarnessReplyMedia>[0]["attempt"];
  config: OpenClawConfig | undefined;
  result: EmbeddedRunAttemptWithReceiptEvidence;
  sandbox: SandboxContext | null | undefined;
  assertCurrent: () => void;
  signal: AbortSignal;
}): Promise<void> {
  const { sandbox, result } = params;
  const bridge = sandbox?.fsBridge;
  if (!sandbox || !bridge || result.terminal.kind === "aborted") {
    return;
  }
  const root = sandbox.workspaceDir;
  const prepare = bindHarnessReplyMedia({
    attempt: { ...params.attempt, workspaceDir: root },
    config: params.config,
    assertActive: params.assertCurrent,
    signal: params.signal,
  });
  const prepared = await prepare?.({
    kind: "attempt",
    attempt: result,
    workspaceRoot: sandbox.containerWorkdir,
    readWorkspaceFile: (filePath, { maxBytes, signal }) =>
      bridge.readFile({ filePath, cwd: root, maxBytes, signal }),
  });
  if (prepared?.kind === "attempt") {
    result.preparedReplyMedia = prepared.preparedMedia;
  }
}
