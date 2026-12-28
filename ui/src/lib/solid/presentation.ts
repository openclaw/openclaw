import { createContext, useContext, type Accessor } from "solid-js";
import { readVisibleTime } from "../reactive/visible-clock.ts";

export const ContentPresentation = createContext<Accessor<boolean>>(() => true);

export function usePresentedTime(): typeof readVisibleTime {
  const presented = useContext(ContentPresentation);
  return (intervalMs) => (presented() ? readVisibleTime(intervalMs) : Date.now());
}
