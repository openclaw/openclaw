export declare function createMeasurementOutput(): {
  stop: AbortController;
  writeSample: (line: string) => Promise<void>;
};
export declare function createPodmanMeasurement(
  engine?: string[],
  interruptGrace?: number,
): {
  stop: AbortController;
  writeSample: (line: string) => Promise<void>;
  captured: ReadonlySet<string>;
  removeCaptured: () => Promise<void>;
  run: (argv: string[], cpu?: { user: number; system: number }) => Promise<string>;
  host: (...argv: string[]) => Promise<string>;
  readonly maxRssKiB: number;
};
export declare function measurementFailed(name: string, error: unknown, status?: number): void;
