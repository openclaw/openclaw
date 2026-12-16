import "../../../components/modal-dialog.tsx";
import { withPromiseModalHost } from "../../../components/promise-modal-host.ts";
import type { ChatAttachment } from "../../../lib/chat/chat-types.ts";
import { PrivateComposerRecoveryDialog } from "./private-composer-recovery-content.tsx";

export type PrivateComposerDraft = {
  text: string;
  attachments: readonly ChatAttachment[];
  hasGoal: boolean;
  pendingReads: number;
  isCurrent: () => boolean;
  signal: AbortSignal;
  labels?: { title: string; description: string; text: string; discard: string };
};

export function reviewPrivateComposerDraft(params: PrivateComposerDraft): Promise<boolean> {
  return withPromiseModalHost(
    { signal: params.signal, value: false },
    ({ render, finish }) => {
      if (params.signal.aborted || !params.isCurrent()) {
        finish(false);
        return;
      }
      render(() => <PrivateComposerRecoveryDialog {...params} finish={finish} />);
    },
  );
}
