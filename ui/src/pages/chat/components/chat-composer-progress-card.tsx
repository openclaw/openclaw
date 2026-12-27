import { SessionProgressCard } from "../../../components/session-progress-card-solid.tsx";
import { projectProgressCardRuntime } from "../chat-progress-card-runtime.ts";
import { isChatRunWorking } from "../chat-run-working.ts";
import type { ChatComposerProps } from "./chat-composer-types.ts";

export function ComposerProgressCard(view: { composer: ChatComposerProps; shown: boolean }) {
  return (
    <SessionProgressCard
      card={view.composer.progressCard}
      placement="composer"
      onDismiss={view.composer.onDismissProgressCard}
      sessionStatus={view.composer.selectedSession?.status}
      startedAt={view.composer.selectedSession?.startedAt}
      endedAt={view.composer.selectedSession?.endedAt}
      hasActiveRun={isChatRunWorking(view.composer)}
      runtime={projectProgressCardRuntime(
        view.composer.selectedSession,
        view.composer,
        view.composer.progressCard!.updatedAt,
        view.composer.connected,
      )}
      collapseComposerByDefault={view.composer.collapseTaskProgress}
      composerDisclosureContext={{
        presented: view.shown,
        gatewayScope: view.composer.gatewayScope,
        sessionIdentity: view.composer.progressCardIdentity,
        cardLifetime: view.composer.progressCardLifetime,
        readingHistory: view.composer.readingHistory,
        getTranscriptElement: view.composer.getTranscriptElement,
        onManipulate: view.composer.onProgressManipulate,
      }}
      refreshAction={
        view.composer.connected && view.composer.canSend
          ? view.composer.progressCardRefresh
          : undefined
      }
      onClearSaved={view.composer.onClearSavedProgressCard}
    />
  );
}
