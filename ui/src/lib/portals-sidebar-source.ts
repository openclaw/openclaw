import { createSignal } from "solid-js";
import type { PortalsModel } from "../pages/portals/portals-state.ts";

const [source, setSource] = createSignal<PortalsModel | null>(null);
export const portalsSidebarSource = source;
export function registerPortalsSidebarSource(value: PortalsModel): () => void {
  setSource(value);
  return () => setSource((current) => (current === value ? null : current));
}
