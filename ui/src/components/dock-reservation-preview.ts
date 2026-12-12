import { createSignal } from "solid-js";
import { inlineStyles } from "../lib/reactive/inline-styles.ts";

/**
 * Live dock reservation while a dock divider is dragged.
 *
 * Docks publish their reserved edges as `--oc-<prefix>-reserve-*` on <html>. Changing
 * one of these inherited custom properties restyles every element on the page. During
 * a drag, the live value goes only to the elements whose own rules read it, through
 * non-inherited properties or a custom property on a small host. <html> receives the
 * value once, when the drag ends (dock-layout.ts finishResize).
 *
 * Every consumer binds one of the readers below. A missing reader lags until release.
 */
export type DockReservationSide = "bottom" | "right";

// `.shell` sums these into --shell-dock-reserve-* (layout.css). Custom properties are
// resolved where they are declared, so a descendant cannot change the sum by setting an
// `--oc-*` property: readers below `.shell` get the sum itself.
const SHELL_RESERVE_PREFIXES = ["terminal", "browser", "link-reader", "assistant"];

type Reservation = {
  prefix: string;
  side: DockReservationSide;
  px: number;
  /** The `.shell` sum, or undefined when this dock is not part of it. */
  shellTotal?: string;
};

// One pointer drives at most one dock drag at a time.
const [reservation, setReservation] = createSignal<Reservation>();

export type DockReservationPreview = {
  apply(side: DockReservationSide, px: number): void;
  clear(): void;
};

export function startDockReservationPreview(prefix: string): DockReservationPreview {
  const inShell = SHELL_RESERVE_PREFIXES.includes(prefix);
  // Home and Ask reserve a CSS expression that can change with the viewport.
  const others = SHELL_RESERVE_PREFIXES.filter((name) => name !== prefix);
  return {
    apply(side, px) {
      setReservation({
        prefix,
        side,
        px,
        shellTotal: inShell
          ? `calc(${px}px + ${others.map((name) => `var(--oc-${name}-reserve-${side}, 0px)`).join(" + ")})`
          : undefined,
      });
    },
    clear() {
      setReservation(undefined);
    },
  };
}

/** Ref for a dock panel whose own position rules read other docks' `--oc-*` reserves. */
export function dockPanelReservationReader(reads: readonly string[]) {
  return inlineStyles(() => {
    const current = reservation();
    return current && reads.includes(current.prefix)
      ? { [`--oc-${current.prefix}-reserve-${current.side}`]: `${current.px}px` }
      : undefined;
  });
}

/**
 * Ref for an element below `.shell` that reads the summed reservation.
 * `style` maps the side and the sum to the properties its own rules use.
 */
export function shellDockReservationReader(
  style: (side: DockReservationSide, total: string) => Readonly<Record<string, string>> | undefined,
) {
  return inlineStyles(() => {
    const current = reservation();
    return current?.shellTotal === undefined ? undefined : style(current.side, current.shellTotal);
  });
}
