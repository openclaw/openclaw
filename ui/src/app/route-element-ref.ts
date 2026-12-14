import { onSettled } from "solid-js";
import { registerRouteElement } from "./route-elements.ts";

export function createRouteElementRef(key: string): (element: HTMLElement) => void {
  let element: HTMLElement | undefined;
  onSettled(() => element && registerRouteElement(element, key));
  return (next) => {
    element = next;
  };
}
