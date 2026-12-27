import { createContext } from "solid-js";

export type AccessFocus = {
  heading: (element: HTMLElement) => void;
  row: (key: string, element: HTMLElement) => void;
};

export const AccessFocusContext = createContext<AccessFocus>();
