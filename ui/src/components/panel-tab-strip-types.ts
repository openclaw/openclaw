export type PanelTabStripTab<Content = unknown> = {
  id: string;
  domId: string;
  label: string;
  title?: string | null;
  icon?: Content | null;
  audio?: { muted: boolean; audible?: boolean; label: string; toggle: () => Promise<void> };
  statusLabel?: string | null;
  badge?: string | null;
  className?: string;
  closeLabel: string;
  closeDisabled?: boolean;
  closable?: boolean;
  group?: string;
  draggable?: boolean;
  reorderId?: string;
  onActivate?: () => void;
};
