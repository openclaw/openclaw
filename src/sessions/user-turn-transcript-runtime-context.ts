import type { AgentMessage } from "../../packages/agent-core/src/types.js";
import type { PersistedUserTurnMessage } from "./user-turn-input.types.js";
import { prepareUserTurnMessageCommit } from "./user-turn-transcript-admission.js";
import type { UserTurnTranscriptRecorder } from "./user-turn-transcript.types.js";

const RUNTIME_USER_TURN_TRANSCRIPT_CONTEXT = Symbol.for(
  "openclaw.runtimeUserTurnTranscriptContext",
);
const RUNTIME_USER_TURN_TRANSCRIPT_RECORDER = Symbol.for(
  "openclaw.runtimeUserTurnTranscriptRecorder",
);

type RuntimeUserTurnTranscriptContext = {
  message: PersistedUserTurnMessage;
  recorder: UserTurnTranscriptRecorder;
};

type RuntimeUserTurnMessage = AgentMessage & {
  [RUNTIME_USER_TURN_TRANSCRIPT_CONTEXT]?: RuntimeUserTurnTranscriptContext;
  [RUNTIME_USER_TURN_TRANSCRIPT_RECORDER]?: UserTurnTranscriptRecorder;
};

export async function withCurrentUserTurnInput<T>(
  recorder: UserTurnTranscriptRecorder | undefined,
  run: () => T,
): Promise<Awaited<T>> {
  return await (recorder?.withPendingInputCurrent
    ? recorder.withPendingInputCurrent(run)
    : recorder?.withPendingInput
      ? recorder.withPendingInput(run)
      : run());
}

export function bindUserTurnInput(
  recorder: UserTurnTranscriptRecorder | undefined,
  assertCallerCurrent: () => void,
) {
  const assertNativeCurrent = () => {
    assertCallerCurrent();
    recorder?.withPendingInput?.(() => {});
  };
  return {
    assertNativeCurrent,
    assertLifetimeCurrent: () => {
      assertCallerCurrent();
      if (recorder?.assertPendingInputLifetimeCurrent) {
        recorder.assertPendingInputLifetimeCurrent();
      } else {
        recorder?.withPendingInput?.(() => {});
      }
    },
    withCurrent: async <T>(run: () => T): Promise<Awaited<T>> => {
      assertCallerCurrent();
      return await withCurrentUserTurnInput(recorder, () => {
        assertCallerCurrent();
        return run();
      });
    },
  };
}

export function attachRuntimeUserTurnTranscriptContext(
  runtimeMessage: PersistedUserTurnMessage,
  context: RuntimeUserTurnTranscriptContext,
): PersistedUserTurnMessage {
  Object.defineProperty(runtimeMessage, RUNTIME_USER_TURN_TRANSCRIPT_CONTEXT, {
    configurable: true,
    value: context,
  });
  return runtimeMessage;
}

export function refreshSteeringMessage(message: Extract<RuntimeUserTurnMessage, { role: "user" }>) {
  const context = message[RUNTIME_USER_TURN_TRANSCRIPT_CONTEXT];
  const first = Array.isArray(message.content) ? message.content[0] : undefined;
  if (!context?.recorder.refreshQueuedMessage || first?.type !== "text") {
    return undefined;
  }
  return context.recorder.refreshQueuedMessage(first.text).then((edit) => {
    if (edit) {
      context.message = edit.message;
      first.text = edit.prompt;
    }
  });
}

export function takeRuntimeUserTurnTranscriptContext(
  runtimeMessage: RuntimeUserTurnMessage,
): RuntimeUserTurnTranscriptContext | undefined {
  const context = runtimeMessage[RUNTIME_USER_TURN_TRANSCRIPT_CONTEXT];
  if (context) {
    Reflect.deleteProperty(runtimeMessage, RUNTIME_USER_TURN_TRANSCRIPT_CONTEXT);
  }
  return context;
}

export function attachRuntimeUserTurnTranscriptRecorder(
  runtimeMessage: AgentMessage,
  recorder: UserTurnTranscriptRecorder,
): AgentMessage {
  Object.defineProperty(runtimeMessage, RUNTIME_USER_TURN_TRANSCRIPT_RECORDER, {
    configurable: true,
    value: recorder,
  });
  return runtimeMessage;
}

function readRuntimeUserTurnTranscriptRecorder(
  runtimeMessage: RuntimeUserTurnMessage,
): UserTurnTranscriptRecorder | undefined {
  return runtimeMessage[RUNTIME_USER_TURN_TRANSCRIPT_RECORDER];
}

export function withRuntimeUserTurnTranscriptRecorder<T>(
  runtimeMessage: AgentMessage,
  append: (beforeFreshMessageCommit?: () => void) => T,
): T {
  const recorder = readRuntimeUserTurnTranscriptRecorder(runtimeMessage);
  const assertCurrent = prepareUserTurnMessageCommit(recorder, runtimeMessage);
  const persist = () => append(assertCurrent);
  return recorder?.withPendingInput ? recorder.withPendingInput(persist) : persist();
}

export async function withCurrentRuntimeUserTurnTranscriptRecorder<T>(
  runtimeMessage: AgentMessage,
  append: (beforeFreshMessageCommit?: () => void) => T,
): Promise<Awaited<T>> {
  const recorder = readRuntimeUserTurnTranscriptRecorder(runtimeMessage);
  return await withCurrentUserTurnInput(recorder, () =>
    withRuntimeUserTurnTranscriptRecorder(runtimeMessage, append),
  );
}

export function takeRuntimeUserTurnTranscriptRecorder(
  runtimeMessage: RuntimeUserTurnMessage,
): UserTurnTranscriptRecorder | undefined {
  const recorder = readRuntimeUserTurnTranscriptRecorder(runtimeMessage);
  if (recorder) {
    Reflect.deleteProperty(runtimeMessage, RUNTIME_USER_TURN_TRANSCRIPT_RECORDER);
  }
  return recorder;
}
