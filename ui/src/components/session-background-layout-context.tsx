import type { JSX } from "@solidjs/web";
import { createContext, createSignal, useContext } from "solid-js";
import { elementRef } from "../lib/reactive/element-ref.ts";

export type SessionBackgroundLayoutTarget = {
  kind: "composer" | "welcome" | "scroll";
  element: HTMLElement;
};

export const SessionBackgroundLayoutContext = createContext<{
  targets: () => readonly SessionBackgroundLayoutTarget[];
  register: (target: SessionBackgroundLayoutTarget) => () => void;
} | null>(null);

/** Each draft owns the geometry used by its background. */
export function SessionBackgroundLayoutScope(props: { children: JSX.Element }) {
  // Geometry consumers read immutable registrations outside reactive computations. A draft's
  // teardown releases its registration from an owned cleanup.
  const [targets, setTargets] = createSignal<readonly SessionBackgroundLayoutTarget[]>([], {
    ownedWrite: true,
  });
  const scope = {
    targets,
    register(target: SessionBackgroundLayoutTarget) {
      setTargets((current) => [...current, target]);
      return () => setTargets((current) => current.filter((entry) => entry !== target));
    },
  };
  return (
    <SessionBackgroundLayoutContext value={scope}>{props.children}</SessionBackgroundLayoutContext>
  );
}

/** Capture the scope during setup; attach the actual element through its renderer ref. */
export function createBackgroundLayoutRef(kind: SessionBackgroundLayoutTarget["kind"]) {
  const scope = useContext(SessionBackgroundLayoutContext);
  return elementRef((element: HTMLElement) => scope?.register({ kind, element }));
}
