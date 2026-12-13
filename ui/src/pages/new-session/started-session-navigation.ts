import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { selectApplicationSession } from "../../app/agent-selection.ts";
import type { ApplicationContext } from "../../app/context.ts";
import { gatewayPresentationScope } from "../../app/gateway-presentation-scope.ts";
import { navigateWithRouteTransition } from "../../app/route-transition.ts";
import { formatUiError } from "../../lib/format-error.ts";
import type { SessionCreateOutcome } from "../../lib/sessions/create.ts";
import { prepareSessionNavigationHandoff } from "../../lib/sessions/navigation-handoff.ts";
import { sessionNavigationTarget } from "../../lib/sessions/route-navigation.ts";
import { areUiSessionKeysEquivalent, normalizeAgentId } from "../../lib/sessions/session-key.ts";
import type { GatewaySpeechPlayback } from "../../lib/speech-playback.ts";
import { buildLocalUserMessage } from "../chat/user-message-content.ts";

type StartedSession = {
  client: NonNullable<ApplicationContext["gateway"]["snapshot"]["client"]>;
  hello: ApplicationContext["gateway"]["snapshot"]["hello"];
  key: string;
  agentId: string;
  entry?: SessionCreateOutcome["entry"];
  talkPlayback?: GatewaySpeechPlayback;
};

/** Capture display identity without retaining a draft or navigation callback. */
function captureSessionDisplayOwner(gateway: ApplicationContext["gateway"]) {
  const owner = gatewayPresentationScope(gateway);
  const gatewayUrl = gateway.connection.gatewayUrl;
  let recoveryScope =
    gateway.snapshot.hello?.auth?.recoveryScope ??
    (gateway.snapshot.client?.recoveryScopeReady
      ? gateway.snapshot.client.recoveryScope
      : undefined);
  return () => {
    const snapshot = gateway.snapshot;
    const scope =
      snapshot.hello?.auth?.recoveryScope ??
      (snapshot.client?.recoveryScopeReady ? snapshot.client.recoveryScope : undefined);
    recoveryScope ??= scope;
    return (
      gatewayPresentationScope(gateway) === owner &&
      gateway.connection.gatewayUrl === gatewayUrl &&
      (!scope || scope === recoveryScope)
    );
  };
}

/** A committed create is retried as navigation, never as a second create. */
export class StartedSessionNavigation {
  current: StartedSession | null = null;
  private submitted: {
    context: ApplicationContext;
    message: NonNullable<ReturnType<typeof buildLocalUserMessage>>;
    key: string;
    agentId: string;
    error?: string;
    canDisplay: () => boolean;
  } | null = null;

  captureSubmission(
    context: ApplicationContext,
    agentId: string,
    message: ReturnType<typeof buildLocalUserMessage>,
    isCurrent: () => boolean = () => true,
  ) {
    const canDisplay = captureSessionDisplayOwner(context.gateway);
    return (key: string, error?: string) => {
      if (message && isCurrent() && canDisplay()) {
        this.submitted = { context, message, key, agentId, error, canDisplay };
      }
    };
  }

  submission(context: ApplicationContext | undefined) {
    const submitted = this.submitted;
    return submitted && submitted.context === context && submitted.canDisplay() ? submitted : null;
  }

  messageForTurn(
    context: ApplicationContext,
    agentId: string,
    turn: Parameters<typeof buildLocalUserMessage>[0],
  ) {
    return (
      buildLocalUserMessage(turn, "available") ??
      (this.isCurrent(context, agentId) ? (this.submission(context)?.message ?? null) : null)
    );
  }

  async openSubmission(
    context: ApplicationContext | undefined,
    submission: ReturnType<StartedSessionNavigation["submission"]>,
    presentation: {
      capture: () => () => boolean;
      publish: (message: ReturnType<typeof buildLocalUserMessage>, error?: string | null) => void;
    },
  ) {
    const client = context?.gateway.snapshot.client;
    if (
      !submission ||
      !context ||
      !client ||
      context.gateway.snapshot.phase !== "connected" ||
      this.submission(context) !== submission
    ) {
      return;
    }
    const isCurrent = presentation.capture();
    presentation.publish(submission.message, null);
    let failure: string | undefined;
    try {
      await this.navigate(context, { client, key: submission.key, agentId: submission.agentId });
    } catch (error) {
      if (isCurrent() && submission.canDisplay()) {
        failure = formatUiError(error);
      }
    } finally {
      if (isCurrent()) {
        presentation.publish(null, failure);
      }
    }
  }

  clearSubmission() {
    this.submitted = null;
  }

  isCurrent(context: ApplicationContext | undefined, agentId: string): boolean {
    const started = this.current;
    const snapshot = context?.gateway.snapshot;
    return Boolean(
      started &&
      snapshot?.phase === "connected" &&
      snapshot.client === started.client &&
      snapshot.hello === started.hello &&
      snapshot.sessionKey === started.key &&
      normalizeAgentId(agentId) === started.agentId,
    );
  }

  async navigate(
    context: ApplicationContext,
    started: Omit<StartedSession, "hello">,
    commitRoute?: () => boolean,
  ): Promise<void> {
    const current = { ...started, hello: context.gateway.snapshot.hello };
    this.current = current;
    selectApplicationSession({
      selection: context.agentSelection,
      gateway: context.gateway,
      sessionKey: started.key,
      agentId: started.agentId,
    });
    const options = sessionNavigationTarget({
      context,
      face: "chat",
      sessionKey: started.key,
      agentId: started.agentId,
      focusComposer: !started.talkPlayback,
      navigationKey: started.key,
    }).options;
    await navigateWithRouteTransition({
      document,
      getOutlet: () => context.routeOutlet,
      // The instant-thread handoff already shows Chat; animating it again on
      // create acceptance would bump the visible transcript.
      from: context.router.getState().matches[0]?.routeId,
      to: "chat",
      router: context.router,
      signal: context.lifecycleAbortSignal,
      prefersReducedMotion:
        globalThis.matchMedia?.("(prefers-reduced-motion: reduce)").matches ?? false,
      navigate: () => {
        if (this.current !== current || !this.isCurrent(context, started.agentId)) {
          throw new DOMException("Session navigation interrupted", "AbortError");
        }
        // Release a transient start only at the synchronous committed-navigation
        // boundary, after the create owner validates pending-route readiness.
        if (commitRoute && !commitRoute()) {
          throw new DOMException("Session navigation superseded", "AbortError");
        }
        context.chatSubmissions.acceptCreate({
          creation: { sessionKey: started.key, admitted: true },
          // An accepted key is not a title. Keep the placeholder until the named row arrives.
          displayName:
            normalizeOptionalString(started.entry?.label) ??
            normalizeOptionalString(started.entry?.displayName),
          category: normalizeOptionalString(started.entry?.category),
          canDisplay: captureSessionDisplayOwner(context.gateway),
        });
        // Carry the confirmed key through the same connection's short route;
        // neither the background roster nor another lookup needs to finish.
        prepareSessionNavigationHandoff(context.gateway, options.pathname, started.key);
        return context.navigateAndWait("chat", options);
      },
    });
    if (this.current === current) {
      this.current = null;
    }
    // Committing Chat disposes the New Session draft. Only the committed
    // destination and original Gateway connection can accept this gesture.
    const route = context.router.getState();
    const snapshot = context.gateway.snapshot;
    if (
      current.talkPlayback &&
      !context.lifecycleAbortSignal?.aborted &&
      snapshot.phase === "connected" &&
      snapshot.client === current.client &&
      snapshot.hello === current.hello &&
      route.pendingMatches.length === 0 &&
      route.matches[0]?.routeId === "chat"
    ) {
      const outlet = context.routeOutlet;
      const page = outlet?.renderedElement?.("openclaw-chat-page");
      outlet
        ?.renderedElements?.("openclaw-chat-pane")
        .find(
          (pane) =>
            pane.active &&
            page?.contains(pane) &&
            areUiSessionKeysEquivalent(pane.sessionKey, current.key),
        )
        ?.startRealtimeTalk(current.talkPlayback);
    }
  }
}
