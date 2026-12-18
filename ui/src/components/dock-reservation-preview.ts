import { createSignal } from "solid-js";
import { inlineStyles } from "../lib/reactive/inline-styles.ts";

export type DockReservationSide = "bottom" | "right";

const SHELL_RESERVE_PREFIXES = ["terminal", "browser", "link-reader", "assistant"];

function shellReserve(side: DockReservationSide, active?: { prefix: string; px: number }) {
  const terms = SHELL_RESERVE_PREFIXES.map((name) =>
    name === active?.prefix ? `${active.px}px` : `var(--oc-${name}-reserve-${side}, 0px)`,
  );
  return `calc(${terms.join(" + ")})`;
}

export const shellDockReservations = {
  "--shell-dock-reserve-bottom": shellReserve("bottom"),
  "--shell-dock-reserve-right": shellReserve("right"),
};

type Reservation = {
  prefix: string;
  side: DockReservationSide;
  px: number;
  shellTotal?: string;
};

const [reservation, setReservation] = createSignal<Reservation>();

export type DockReservationPreview = {
  apply(side: DockReservationSide, px: number): void;
  clear(): void;
};

export function startDockReservationPreview(prefix: string): DockReservationPreview {
  const inShell = SHELL_RESERVE_PREFIXES.includes(prefix);
  return {
    apply(side, px) {
      setReservation({
        prefix,
        side,
        px,
        shellTotal: inShell ? shellReserve(side, { prefix, px }) : undefined,
      });
    },
    clear() {
      setReservation(undefined);
    },
  };
}

export function dockPanelReservationReader(reads: readonly string[]) {
  return inlineStyles(() => {
    const current = reservation();
    return current && reads.includes(current.prefix)
      ? { [`--oc-${current.prefix}-reserve-${current.side}`]: `${current.px}px` }
      : undefined;
  });
}

export function shellDockReservationReader(
  style: (side: DockReservationSide, total: string) => Readonly<Record<string, string>> | undefined,
) {
  return inlineStyles(() => {
    const current = reservation();
    return current?.shellTotal === undefined ? undefined : style(current.side, current.shellTotal);
  });
}
