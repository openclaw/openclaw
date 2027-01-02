import { createMemo, createSignal, lazy, onSettled } from "solid-js";
import { hasStoredComposerDrafts } from "../../lib/chat/control-ui-database.runtime.ts";
import {
  storageTargetForComposer,
  subscribeStoredChatOutboxChanges,
} from "../../lib/chat/outbox-store.ts";
import { getSafeSessionStorage } from "../../local-storage.ts";
import "../../styles/chat/outbox-recovery.css";
import { ChatLazyBoundary } from "./components/chat-lazy-boundary.tsx";

const Recovery = lazy(() => import("./chat-outbox-recovery.tsx"), { export: "PaneOutboxRecovery" });

export function PaneOutboxRecovery(props: Parameters<typeof Recovery>[0]) {
  const [changed, wake] = createSignal(false);
  onSettled(() => subscribeStoredChatOutboxChanges(() => wake(true)));
  const source = createMemo(() => {
    const target = storageTargetForComposer(props.state);
    if (!props.identity || !target.recoveryScope || props.state.selectedChatSessionIncognito) {
      return false;
    }
    try {
      const storage = getSafeSessionStorage();
      const keys = [target.key, target.unscopedKey];
      if (!storage || changed() || keys.some((id) => storage.getItem(id) !== null)) {
        return true;
      }
      return props.identity;
    } catch {
      return true;
    }
  });
  const needed = createMemo(() => {
    const available = source();
    return typeof available === "string" ? hasStoredComposerDrafts() : available;
  });
  return <ChatLazyBoundary>{needed() && <Recovery {...props} />}</ChatLazyBoundary>;
}
