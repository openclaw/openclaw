export const CATALOG_TERMINAL_READY_TIMEOUT_MS = 30_000;

export type TerminalTabReadinessState = {
  awaitFirstOutput: boolean;
  readyTimer: ReturnType<typeof setTimeout> | null;
};
