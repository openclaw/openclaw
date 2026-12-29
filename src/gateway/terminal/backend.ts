export type TerminalBackendExit = {
  exitCode?: number;
  signal?: number;
  error?: string;
};

export interface TerminalBackend {
  readonly pid?: number;
  write(data: string): void;
  resize(cols: number, rows: number): void;
  pause(): void;
  resume(): void;
  kill(): void;
  onData(callback: (data: string) => void): void;
  onExit(callback: (exit: TerminalBackendExit) => void): void;
}
