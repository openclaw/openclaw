import type { JSX } from "@solidjs/web";

export const PANEL_HOSTED_TABS_CHANGE_EVENT = "openclaw:panel-hosted-tabs-change";

const hostedTabsChangeKeys = new WeakMap<HTMLElement, string>();

export function notifyPanelHostedTabsChanged(
  element: HTMLElement,
  facts: readonly unknown[],
): void {
  const key = JSON.stringify(facts);
  if (hostedTabsChangeKeys.get(element) !== key) {
    hostedTabsChangeKeys.set(element, key);
    element.dispatchEvent(
      new CustomEvent(PANEL_HOSTED_TABS_CHANGE_EVENT, { bubbles: true, composed: true }),
    );
  }
}

export type PanelHostedTab = {
  id: string;
  label: string;
  /** Page URL used for hostname favicon lookup when no explicit favicon is available. */
  url?: string;
  /** A URL overrides the tab icon; null keeps the icon without a hostname lookup. */
  favicon?: string | null;
  icon?: JSX.Element;
  title?: string | null;
  statusLabel?: string | null;
  badge?: string | null;
  className?: string;
  closeDisabled?: boolean;
  /** Explicit click/Enter/Space action, separate from automatic tab selection. */
  onActivate?: () => void;
};

export type PanelHostedTabsElement = HTMLElement & {
  readonly hostedTabs: PanelHostedTab[];
  readonly activeHostedTabId: string | null;
  /** Header actions while this panel is the active side panel; rendered by the host in light DOM. */
  readonly hostedActions?: HTMLElement;
  selectHostedTab(id: string, event?: MouseEvent | KeyboardEvent): void;
  closeHostedTab(id: string): Promise<void>;
};

export function readPanelHostedTabs(
  element: Element | null | undefined,
): PanelHostedTabsElement | null {
  // SAFETY: Probe an optional contract shape; its array and methods are checked below.
  const panel = element as Partial<PanelHostedTabsElement> | null | undefined;
  return panel &&
    Array.isArray(panel.hostedTabs) &&
    typeof panel.selectHostedTab === "function" &&
    typeof panel.closeHostedTab === "function"
    ? (panel as PanelHostedTabsElement) // SAFETY: The array and action checks identify the panel contract.
    : null;
}
