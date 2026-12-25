import { withPromiseModalHost } from "../../../components/promise-modal-host.ts";
import type { ChatAttachment } from "../../../lib/chat/chat-types.ts";

export type PrivateComposerDraft = {
  text: string;
  attachments: readonly ChatAttachment[];
  hasGoal: boolean;
  pendingReads: number;
  isCurrent: () => boolean;
  signal: AbortSignal;
  source?: "queue";
};

export const preloadPrivateComposerRecovery = () =>
  import("./private-composer-recovery-content.tsx");

export function reviewPrivateComposerDraft(params: PrivateComposerDraft): Promise<boolean> {
  return withPromiseModalHost(
    { signal: params.signal, value: false },
    async ({ render, finish }) => {
      const { PrivateComposerRecoveryDialog } = await preloadPrivateComposerRecovery();
      if (params.signal.aborted || !params.isCurrent()) {
        finish(false);
        return;
      }
      render(() => <PrivateComposerRecoveryDialog {...params} finish={finish} />);
    },
  );
}
