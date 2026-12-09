import { createSignal } from "solid-js";
import type { PortalsModel } from "../pages/portals/portals-state.ts";

// Only the standalone page lends its Gateway-backed list to the sidebar. Embedded panes
// have their own selected targets and never replace the page's model.
const [source, setSource] = createSignal<PortalsModel | null>(null);
export const portalsSidebarSource = source;
export function registerPortalsSidebarSource(value: PortalsModel): () => void {
  setSource(value);
  return () => setSource((current) => (current === value ? null : current));
}
