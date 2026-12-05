import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import {
  action,
  createEffect,
  createMemo,
  createOptimistic,
  createSignal,
  Errored,
  lazy,
  onSettled,
  Show,
} from "solid-js";
import type { ApplicationContext } from "../../../app/context.ts";
import { Icon } from "../../../components/solid/icon.tsx";
import { scheduleChatOptionalRead } from "../../../lib/chat/chat-read-scheduling.ts";
import { currentDisplaySpeechConfig } from "../../../lib/config/config-state-model.ts";
import { canCallGatewayMethod } from "../../../lib/gateway-methods.ts";
import { projectGateway } from "../../../lib/reactive/application.ts";
import { useApplication, useOptionalApplication } from "../../../lib/reactive/context.ts";
import { t } from "../../../lib/reactive/i18n.ts";
import { sharedRuntimeConfigProjection } from "../../../lib/reactive/shared-application-projections.ts";
import { GatewaySpeechPlayback, resolveSpeechTextLimit } from "../../../lib/speech-playback.ts";
import { ChatLazyBoundary } from "./chat-lazy-boundary.tsx";

const ReadAloudStatus = lazy(() => import("./chat-read-aloud-status.tsx"));

type ReadAloudProps = {
  text: string;
  sessionKey?: string;
  buttonRef?: (element: HTMLButtonElement) => void;
};

function speechAvailable(context: Pick<ApplicationContext, "gateway" | "runtimeConfig">) {
  return (
    Boolean(asOptionalRecord(currentDisplaySpeechConfig(context.runtimeConfig.state))?.tts) &&
    canCallGatewayMethod(context.gateway.snapshot, "tts.speak", "operator.write")
  );
}

export function ReadAloud(props: ReadAloudProps) {
  const context = useOptionalApplication();
  return (
    <Show when={context}>
      <ReadAloudControl input={props} />
    </Show>
  );
}

function ReadAloudControl(props: { input: ReadAloudProps }) {
  const context = useApplication();
  const gateway = projectGateway(context.gateway);
  const config = sharedRuntimeConfigProjection(context.runtimeConfig);
  const [activated, setActivated] = createSignal(false);
  let stopPlayback: (() => void) | undefined;
  const connection = createMemo(
    () => {
      const { snapshot, connectionRevision } = gateway.read();
      return [
        snapshot.client,
        snapshot.client?.recoveryScope,
        snapshot.client?.offlineRecoveryRetired,
        connectionRevision,
        props.input.text,
        props.input.sessionKey,
        snapshot.phase === "connected" &&
          snapshot.hello !== null &&
          !canCallGatewayMethod(snapshot, "tts.speak", "operator.write"),
      ] as const;
    },
    { equals: (before, after) => before.every((value, index) => value === after[index]) },
  );
  createEffect(connection, () => {
    stopPlayback?.();
    const runtime = currentDisplaySpeechConfig(context.runtimeConfig.state);
    // Missing keys identify older or unavailable bootstrap projections; null is authoritative.
    const { client, hello, phase } = context.gateway.snapshot;
    if (client && phase === "connected" && (!runtime || !Object.hasOwn(runtime, "tts"))) {
      void context.connectionBootstrap.run(
        "chat-speech-config",
        () =>
          scheduleChatOptionalRead(client, async () => {
            const snapshot = context.gateway.snapshot;
            if (
              snapshot.client === client &&
              snapshot.hello === hello &&
              snapshot.phase === "connected"
            ) {
              await context.runtimeConfig.ensureDisplayLoaded();
            }
          }),
        { background: true },
      );
    }
  });
  const available = createMemo(() => {
    config.read();
    gateway.read();
    return speechAvailable(context);
  });
  return (
    // Unconfigured rows need no playback lifecycle. Once used, retain Stop through reconnects.
    <Show when={available() || activated()}>
      <ReadAloudPlayback
        input={props.input}
        available={available()}
        onActivate={() => setActivated(true)}
        onReady={(stop) => (stopPlayback = stop)}
      />
    </Show>
  );
}

function ReadAloudPlayback(props: {
  input: ReadAloudProps;
  available: boolean;
  onActivate: () => void;
  onReady: (stop: (() => void) | undefined) => void;
}) {
  const context = useApplication();
  const playback = new GatewaySpeechPlayback();
  const [playing, setPlaying] = createOptimistic(false);
  const [attempt, setAttempt] = createSignal<{ result: Promise<void> }>();
  // Readiness never hides a usable Stop control; the optimistic flag presents playback.
  const outcome = createMemo(() => attempt()?.result.then(() => null), { loadingValue: undefined });
  let generation = 0;
  let resolving = false;
  const stop = () => {
    generation += 1;
    resolving = false;
    playback.stop();
  };
  onSettled(() => {
    props.onReady(() => {
      stop();
      setAttempt(undefined);
    });
    return () => {
      props.onReady(undefined);
      stop();
    };
  });
  const presentPlayback = action(function* (pending: Promise<void>, isCurrent: () => boolean) {
    if (!isCurrent()) {
      return;
    }
    setPlaying(true);
    yield pending;
  });
  const speak = async () => {
    if (resolving) {
      stop();
      return;
    }
    const client = context.gateway.snapshot.client;
    if (!client || !speechAvailable(context)) {
      return;
    }
    props.onActivate();
    const current = ++generation;
    const connectionGeneration = client.connectionGeneration;
    const isCurrent = () => current === generation && context.gateway.snapshot.client === client;
    resolving = true;
    // Prepare audio during the native gesture, before the presentation action begins.
    const pending = (async () => {
      try {
        await playback.speak(
          client,
          props.input.text,
          "tts.speak",
          () =>
            isCurrent() &&
            speechAvailable(context) &&
            client.connectionGeneration === connectionGeneration,
          resolveSpeechTextLimit(currentDisplaySpeechConfig(context.runtimeConfig.state)),
        );
      } catch (cause) {
        if (isCurrent()) {
          throw cause;
        }
      } finally {
        if (isCurrent()) {
          resolving = false;
        }
      }
    })();
    // Observe rejection even if this message retires before its error slot renders.
    void pending.catch(() => {});
    setAttempt({ result: pending });
    await Promise.resolve();
    await presentPlayback(pending, isCurrent).catch(() => {});
  };
  const label = () => t(playing() ? "chat.messages.stopReading" : "chat.messages.readAloud");
  return (
    <Show when={playing() || props.available}>
      <openclaw-tooltip>
        <span slot="content">{label()}</span>
        <button
          ref={(element) => props.input.buttonRef?.(element)}
          class="chat-read-aloud-btn chat-footer-btn"
          type="button"
          aria-label={label()}
          aria-pressed={playing() ? "true" : "false"}
          onClick={() => void speak()}
        >
          <Icon name={playing() ? "square" : "volume2"} />
        </button>
      </openclaw-tooltip>
      <Show when={!playing()}>
        <Errored
          fallback={(error) => (
            <ChatLazyBoundary>
              <ReadAloudStatus error={error()} sessionKey={props.input.sessionKey} />
            </ChatLazyBoundary>
          )}
        >
          {outcome()}
        </Errored>
      </Show>
    </Show>
  );
}
