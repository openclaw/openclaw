import type { GatewayBrowserClient } from "../../api/gateway.ts";
import type {
  ComposerDictationRefinement,
  ComposerPunctuationCapture,
  ComposerRefinementScope,
} from "./composer-dictation-refinement.ts";
import {
  ComposerDictationCommits,
  ComposerDictationSession,
} from "./composer-dictation-session.ts";
import type {
  ComposerDictationOwner,
  ComposerDictationOwnerOptions,
} from "./composer-dictation.ts";

export { describeDictationStartError } from "./composer-dictation-session.ts";

/** Media sessions and their final transcripts only exist after a gesture admits capture. */
export class ComposerDictationRecording {
  readonly commits = new ComposerDictationCommits();
  session: ComposerDictationSession | null = null;
  refinement: ComposerDictationRefinement | undefined;

  constructor(
    private readonly host: {
      owner: ComposerDictationOwner;
      options: () => ComposerDictationOwnerOptions;
      isDisposed: () => boolean;
      releasePlayback: (force?: boolean) => void;
      readScope: (punctuation: boolean) => ComposerRefinementScope;
      changed: () => void;
      ready: () => void;
      stop: (commit: boolean) => Promise<boolean>;
    },
  ) {}

  async start(
    client: GatewayBrowserClient,
    sessionKey: string | undefined,
    scope: ComposerRefinementScope | undefined,
    punctuation: ComposerPunctuationCapture | undefined,
    isCurrent: () => boolean,
  ): Promise<void> {
    if (scope) {
      const { ComposerDictationRefinement } = await import("./composer-dictation-refinement.ts");
      if (!isCurrent()) {
        return;
      }
      this.refinement ??= new ComposerDictationRefinement({
        readScope: this.host.readScope,
        readTarget: () => this.host.options().readRefinementTarget?.(),
        changed: this.host.changed,
        commit: (text, reviewed) =>
          reviewed
            ? this.host.options().onCommit(text, undefined, undefined, reviewed)
            : this.host.options().onCommit(text, true),
      });
      this.refinement.begin(scope, punctuation);
      this.refinement.reconcile();
      if (!isCurrent()) {
        return;
      }
      if (this.refinement.phase !== "recording") {
        await this.host.stop(false);
        return;
      }
    }
    const session = new ComposerDictationSession(
      client,
      {
        onError: (message, preservesText) => {
          if (this.session !== session && !this.commits.has(session)) {
            return;
          }
          try {
            this.host.options().onError(message, { kind: "interrupted", preservesText });
          } finally {
            if (this.session === session) {
              void this.host.stop(true);
            } else if (this.commits.has(session)) {
              this.host.changed();
            }
          }
        },
        onTranscriptChange: this.host.changed,
        onReady: () => {
          if (this.session === session && isCurrent()) {
            this.host.ready();
          }
        },
      },
      { sessionKey },
    );
    this.session = session;
    await session.start();
  }

  finish(
    session: ComposerDictationSession,
    commit: boolean,
    reviewRequired: boolean,
    wasActive: boolean,
  ): Promise<boolean> {
    if (!commit) {
      if (this.refinement?.phase === "recording") {
        this.refinement.cancel();
      }
      this.host.releasePlayback();
      void session.cancel().catch(() => undefined);
      return Promise.resolve(false);
    }
    if (reviewRequired) {
      this.host.releasePlayback(true);
      // A review-required Stop never becomes an ordinary insertion if its capture was cancelled.
      return this.refinement ? this.refinement.finish(session) : session.cancel().then(() => false);
    }
    // Capture and typing unlock immediately. Stopped recordings retain ownership
    // and commit in capture order, even when a later provider finishes first.
    const committed = this.commits.add(session, (lateTranscript) => {
      this.host.releasePlayback();
      this.host.changed();
      const options = this.host.options();
      if (
        !lateTranscript ||
        !wasActive ||
        this.host.isDisposed() ||
        !options.enabled ||
        options.realtimeTalkActive
      ) {
        return false;
      }
      if (this.host.owner.active) {
        options.onCommit(lateTranscript, true, true);
      } else {
        options.onCommit(lateTranscript, true);
      }
      this.host.owner.dispatchEvent(new Event("change"));
      return true;
    });
    this.host.changed();
    return committed;
  }
}
