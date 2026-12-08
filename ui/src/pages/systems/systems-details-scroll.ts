import { listen } from "../../lib/reactive/listener.ts";
import { observeResize } from "../../lib/reactive/observers.ts";
import type { Systems } from "./systems-state.ts";
import { systemMeasurements } from "./systems-telemetry.ts";

type DetailsPosition = { deviceId: string; top: number; measured: boolean };

const positionsBySystem = new WeakMap<Systems, Map<string, DetailsPosition>>();
const DETAILS_HISTORY_LIMIT = 64;

export function forgetSystemsDetailsScroll(owner: Systems) {
  const key = owner.context.historyEntries?.currentKey();
  if (key) {
    positionsBySystem.get(owner)?.delete(key);
  }
}

export function trackSystemsDetailsScroll(
  owner: Systems,
  panel: HTMLElement,
  presented: () => boolean,
): (() => void) | undefined {
  const entries = owner.context.historyEntries;
  const key = entries?.currentKey();
  if (!entries || !key) {
    return undefined;
  }
  const positions = positionsBySystem.get(owner) ?? new Map<string, DetailsPosition>();
  positionsBySystem.set(owner, positions);
  let pending = positions.get(key);
  positions.delete(key);

  let stopWaiting: (() => void) | undefined;
  const cancel = () => {
    pending = undefined;
    stopWaiting?.();
    stopWaiting = undefined;
  };
  const stillSelected = (position: DetailsPosition) =>
    owner.current() && owner.state.showDetails && owner.state.selectedId === position.deviceId;

  const restore = () => {
    if (!pending) {
      return;
    }
    if (!stillSelected(pending)) {
      cancel();
      return;
    }
    const row = owner.selected();
    if (
      !row ||
      (pending.measured && !systemMeasurements(row)) ||
      !presented() ||
      panel.clientHeight === 0 ||
      panel.scrollHeight - panel.clientHeight < pending.top - 1
    ) {
      return;
    }
    panel.scrollTop = pending.top;
    cancel();
  };

  if (pending) {
    let frame = 0;
    const scheduleRestore = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(restore);
    };
    const stops = [
      observeResize([panel], scheduleRestore),
      owner.subscribe(() => {
        if (pending && !stillSelected(pending)) {
          cancel();
        } else {
          scheduleRestore();
        }
      }),
      listen(panel, "wheel", cancel, { passive: true }),
      listen(panel, "pointerdown", cancel, { passive: true }),
      listen(panel, "keydown", cancel),
    ];
    stopWaiting = () => {
      cancelAnimationFrame(frame);
      stops.forEach((stop) => stop());
    };
    restore();
  }

  const stopNavigation = entries.subscribeBeforeNavigation(({ departingKey }) => {
    if (departingKey !== key || !presented() || !owner.current()) {
      return;
    }
    const row = owner.selected();
    if (pending && stillSelected(pending)) {
      positions.set(key, pending);
    } else if (row && panel.scrollTop > 0) {
      positions.set(key, {
        deviceId: row.environment.id,
        top: panel.scrollTop,
        measured: Boolean(systemMeasurements(row)),
      });
    }
    if (positions.size > DETAILS_HISTORY_LIMIT) {
      const oldest = positions.keys().next().value;
      if (oldest !== undefined) {
        positions.delete(oldest);
      }
    }
    cancel();
  });
  return () => {
    stopNavigation();
    cancel();
  };
}
