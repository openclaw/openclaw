export type Spring = {
  readonly duration: number;
  readonly bounce: number;
};

export const SHEET_SPRING: Spring = { duration: 0.3, bounce: 0 };

const SETTLE_EPSILON = 0.001;
const MAX_SETTLE_SECONDS = 2;
const EASING_TOLERANCE = 0.003;

function springCoefficients(spring: Spring): { stiffness: number; damping: number } {
  const stiffness = ((2 * Math.PI) / spring.duration) ** 2;
  const damping =
    spring.bounce >= 0
      ? (4 * Math.PI * (1 - spring.bounce)) / spring.duration
      : (4 * Math.PI) / (spring.duration * (1 + spring.bounce));
  return { stiffness, damping };
}

function springValue(spring: Spring, time: number, velocity = 0): number {
  const { stiffness, damping } = springCoefficients(spring);
  const omega = Math.sqrt(stiffness);
  const zeta = damping / (2 * omega);
  if (Math.abs(zeta - 1) < 1e-9) {
    return 1 + (-1 + (velocity - omega) * time) * Math.exp(-omega * time);
  }
  if (zeta < 1) {
    const damped = omega * Math.sqrt(1 - zeta * zeta);
    const sine = (velocity - zeta * omega) / damped;
    return (
      1 +
      Math.exp(-zeta * omega * time) * (-Math.cos(damped * time) + sine * Math.sin(damped * time))
    );
  }
  const root = omega * Math.sqrt(zeta * zeta - 1);
  const slow = -zeta * omega + root;
  const fast = -zeta * omega - root;
  const fastWeight = (velocity + slow) / (fast - slow);
  return 1 + (-1 - fastWeight) * Math.exp(slow * time) + fastWeight * Math.exp(fast * time);
}

function springSettleTime(spring: Spring, velocity = 0): number {
  let settled = 0;
  for (let ms = 0; ms <= MAX_SETTLE_SECONDS * 1000; ms += 1) {
    if (Math.abs(1 - springValue(spring, ms / 1000, velocity)) > SETTLE_EPSILON) {
      settled = (ms + 1) / 1000;
    }
  }
  return settled;
}

export function springEasing(spring: Spring, velocity = 0): { easing: string; durationMs: number } {
  const durationMs = Math.max(1, Math.round(springSettleTime(spring, velocity) * 1000));
  const samples = Array.from({ length: durationMs + 1 }, (_, ms) =>
    ms === durationMs ? 1 : springValue(spring, ms / 1000, velocity),
  );
  const fits = (from: number, to: number) => {
    for (let ms = from + 1; ms < to; ms += 1) {
      const line = samples[from]! + ((samples[to]! - samples[from]!) * (ms - from)) / (to - from);
      if (Math.abs(line - samples[ms]!) > EASING_TOLERANCE) {
        return false;
      }
    }
    return true;
  };
  const stops = ["0"];
  for (let from = 0; from < durationMs;) {
    let to = from + 1;
    while (to < durationMs && fits(from, to + 1)) {
      to += 1;
    }
    stops.push(
      to === durationMs
        ? "1"
        : `${Math.round(samples[to]! * 1000) / 1000} ${Math.round((to / durationMs) * 1000) / 10}%`,
    );
    from = to;
  }
  return { easing: `linear(${stops.join(", ")})`, durationMs };
}
