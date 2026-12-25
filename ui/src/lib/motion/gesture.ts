const DECELERATION_RATE = 0.998;
const RUBBER_BAND_COEFFICIENT = 0.55;
const VELOCITY_WINDOW_MS = 100;

export function projectDistance(velocity: number): number {
  return ((velocity / 1000) * DECELERATION_RATE) / (1 - DECELERATION_RATE);
}

export function rubberBand(overflow: number, dimension: number): number {
  if (overflow <= 0 || dimension <= 0) {
    return 0;
  }
  return (1 - 1 / ((overflow * RUBBER_BAND_COEFFICIENT) / dimension + 1)) * dimension;
}

export function createVelocityTracker() {
  let samples: { time: number; position: number }[] = [];
  return {
    add(time: number, position: number) {
      samples.push({ time, position });
      samples = samples.filter((sample) => time - sample.time <= VELOCITY_WINDOW_MS);
    },
    velocity(now: number): number {
      const recent = samples.filter((sample) => now - sample.time <= VELOCITY_WINDOW_MS);
      const first = recent[0];
      const last = recent.at(-1);
      if (!first || !last || last.time - first.time < 8) {
        return 0;
      }
      return ((last.position - first.position) / (last.time - first.time)) * 1000;
    },
  };
}
