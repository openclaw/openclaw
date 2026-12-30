import { createContext } from "solid-js";

export type AccessFocus = {
  heading: (element: HTMLElement) => void;
  row: (key: string, element: HTMLElement) => void;
};

export const AccessFocusContext = createContext<AccessFocus>();

export function trackFocus() {
  const start = document.activeElement;
  return () => {
    const focused = document.activeElement;
    const stayed = focused === start || focused === document.body;
    return () => stayed || !focused?.checkVisibility();
  };
}
