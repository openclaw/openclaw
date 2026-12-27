import { createContext } from "solid-js";

export type AccessFocus = {
  heading: (element: HTMLElement) => void;
  row: (key: string, element: HTMLElement) => void;
};

export const AccessFocusContext = createContext<AccessFocus>();

/**
 * Remembers where focus is when an action starts. Call the result when the action ends, before the
 * page changes; what that returns says, after the change, whether focus may move to the outcome.
 * It may if the person stayed where they were, or if the control they moved to is gone.
 */
export function trackFocus() {
  const start = document.activeElement;
  return () => {
    const focused = document.activeElement;
    const stayed = focused === start || focused === document.body;
    return () => stayed || !focused?.checkVisibility();
  };
}
