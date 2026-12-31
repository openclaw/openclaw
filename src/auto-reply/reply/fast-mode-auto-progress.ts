import type {
  FastMode,
  FastModeAutoProgressState,
  resolveFastModeForElapsed,
} from "../../shared/fast-mode.js";

export function takeFastModeAutoOff(
  mode: FastMode | undefined,
  state: FastModeAutoProgressState,
  resolveCurrentFastMode: () => ReturnType<typeof resolveFastModeForElapsed>,
) {
  if (mode !== "auto" || state.offAnnounced) {
    return undefined;
  }
  const next = resolveCurrentFastMode();
  if (next.enabled) {
    return undefined;
  }
  state.offAnnounced = true;
  return next;
}

export function takeFastModeAutoReset(
  mode: FastMode | undefined,
  state: FastModeAutoProgressState,
  fastAutoOnSeconds: number,
) {
  if (mode !== "auto" || !state.offAnnounced || state.resetAnnounced) {
    return undefined;
  }
  state.resetAnnounced = true;
  return { enabled: true, elapsedSeconds: 0, fastAutoOnSeconds };
}
