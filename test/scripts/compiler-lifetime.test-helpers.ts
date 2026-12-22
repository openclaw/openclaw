import type { API as CompilerApi, CreateSnapshotParams } from "typescript/sync";

function emptyStats() {
  return { snapshots: 0, created: 0, disposed: 0, live: 0, peak: 0, closed: 0 };
}

export function createCompilerTracker() {
  const stats = emptyStats();
  const nativeApis = new Set<CompilerApi>();

  function track(API: typeof CompilerApi) {
    return class {
      private readonly native: CompilerApi;
      constructor(options: ConstructorParameters<typeof API>[0]) {
        this.native = new API(options);
        nativeApis.add(this.native);
      }
      createSnapshot(options: CreateSnapshotParams) {
        stats.snapshots++;
        return this.native.createSnapshot(options);
      }
      createSourceFile(fileName: string, content: string) {
        const source = this.native.createSourceFile(fileName, content);
        stats.created++;
        stats.live++;
        stats.peak = Math.max(stats.peak, stats.live);
        return {
          sourceFile: source.sourceFile,
          [Symbol.dispose]() {
            source[Symbol.dispose]();
            stats.disposed++;
            stats.live--;
          },
        };
      }
      close() {
        this.native.close();
        nativeApis.delete(this.native);
        stats.closed++;
      }
    };
  }

  return {
    stats,
    track,
    reset: () => {
      Object.assign(stats, emptyStats());
    },
    close: () => {
      for (const api of nativeApis) {
        api.close();
      }
      nativeApis.clear();
    },
  };
}
