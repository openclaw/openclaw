import { vi } from "vitest";
import type { PersistedUserTurnMessage } from "../../sessions/user-turn-input.types.js";
import type { UserTurnTranscriptRecorder } from "../../sessions/user-turn-transcript.types.js";

type Recorder = UserTurnTranscriptRecorder;

/** A complete recorder whose members are typed spies; `prepared` is what it resolves to. */
export function createSteeringTestRecorder(
  options: {
    prepared?: PersistedUserTurnMessage;
    withPendingInput?: Recorder["withPendingInput"];
    withPendingInputCurrent?: Recorder["withPendingInputCurrent"];
    getPendingInputMessage?: Recorder["getPendingInputMessage"];
  } = {},
) {
  const { prepared, ...custody } = options;
  return {
    message: undefined,
    resolveMessage: vi.fn<Recorder["resolveMessage"]>(async () => prepared),
    getAdmissionReceipt: vi.fn<Recorder["getAdmissionReceipt"]>(() => undefined),
    markRuntimePersistencePending: vi.fn<Recorder["markRuntimePersistencePending"]>(),
    markRuntimePersisted: vi.fn<Recorder["markRuntimePersisted"]>(),
    markBlocked: vi.fn<Recorder["markBlocked"]>(),
    hasPersisted: vi.fn<Recorder["hasPersisted"]>(() => false),
    isBlocked: vi.fn<Recorder["isBlocked"]>(() => false),
    hasRuntimePersistencePending: vi.fn<Recorder["hasRuntimePersistencePending"]>(() => false),
    waitForRuntimePersistence: vi.fn<Recorder["waitForRuntimePersistence"]>(async () => {}),
    persistApproved: vi.fn<Recorder["persistApproved"]>(async () => undefined),
    persistBlocked: vi.fn<Recorder["persistBlocked"]>(async () => undefined),
    persistFallback: vi.fn<Recorder["persistFallback"]>(async () => undefined),
    ...custody,
  } satisfies Recorder;
}
