import "../../../components/modal-dialog.tsx";
import { withPromiseModalHost } from "../../../components/promise-modal-host.ts";
import type { PrivateComposerDraft } from "../../../lib/chat/private-composer-recovery-types.ts";
import { PrivateComposerRecoveryDialog } from "./private-composer-recovery-content.tsx";

export function reviewPrivateComposerDraft(params: PrivateComposerDraft): Promise<boolean> {
  return withPromiseModalHost({ signal: params.signal, value: false }, ({ render, finish }) => {
    if (params.signal.aborted || !params.isCurrent()) {
      finish(false);
      return;
    }
    render(() => <PrivateComposerRecoveryDialog {...params} finish={finish} />);
  });
}
