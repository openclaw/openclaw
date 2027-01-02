import { createContext, useContext } from "solid-js";

export type SidebarAttentionFocusKind = "control" | "row" | "row-only";
export type SidebarAttentionFocus = {
  add(element: HTMLElement, kind?: SidebarAttentionFocusKind): void;
  ref(kind?: SidebarAttentionFocusKind): (element: HTMLElement) => void;
  rows(): HTMLElement[];
  controls(): HTMLElement[];
  keepRow(target: HTMLElement, work: Promise<unknown>): Promise<void>;
};

export const SidebarAttentionFocusContext = createContext<SidebarAttentionFocus | null>(null);

export function sidebarAttentionFocusRef(kind: SidebarAttentionFocusKind = "control") {
  return useContext(SidebarAttentionFocusContext)?.ref(kind);
}
