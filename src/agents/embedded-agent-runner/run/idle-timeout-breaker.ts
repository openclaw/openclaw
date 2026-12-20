export const MAX_CONSECUTIVE_IDLE_TIMEOUTS_BEFORE_OUTPUT = 5;

export type IdleTimeoutBreakerState = {
  consecutiveIdleTimeoutsBeforeOutput: number;
};

export function stepIdleTimeoutBreaker(
  state: IdleTimeoutBreakerState,
  input: { idleTimedOut: boolean; completedModelProgress: boolean },
) {
  if (input.idleTimedOut && !input.completedModelProgress) {
    state.consecutiveIdleTimeoutsBeforeOutput += 1;
  } else if (input.completedModelProgress) {
    state.consecutiveIdleTimeoutsBeforeOutput = 0;
  }

  return {
    consecutive: state.consecutiveIdleTimeoutsBeforeOutput,
    tripped:
      state.consecutiveIdleTimeoutsBeforeOutput >= MAX_CONSECUTIVE_IDLE_TIMEOUTS_BEFORE_OUTPUT,
  };
}
