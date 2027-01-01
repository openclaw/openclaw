type StoredRequirement = { version: string; learnedAt: number };

export type ClaudeCodeVersionStore = {
  lookup(key: string): Promise<StoredRequirement | undefined>;
  register(key: string, value: StoredRequirement): Promise<unknown>;
};

const KEY = "anthropic-oauth";

export function parseClaudeCodeVersion(versionOutput: string | undefined): string | undefined {
  return versionOutput?.match(/(?:^|\s)(\d+\.\d+\.\d+)(?=$|\s)/u)?.[1];
}

function newer(a: string | undefined, b: string | undefined): string | undefined {
  const pa = parseClaudeCodeVersion(a)?.split(".").map(Number);
  const pb = parseClaudeCodeVersion(b)?.split(".").map(Number);
  if (!pa || !pb) {
    return pa ? a : pb ? b : undefined;
  }
  for (const [index, part] of pa.entries()) {
    const other = pb[index] ?? 0;
    if (part !== other) {
      return part > other ? a : b;
    }
  }
  return a;
}

export function createClaudeCodeVersionRequirement(params: {
  openStore: () => ClaudeCodeVersionStore;
  resolveInstalledVersion: () => Promise<string | undefined>;
  warn: (message: string) => void;
}) {
  let store: ClaudeCodeVersionStore | undefined;
  const open = () => (store ??= params.openStore());
  let learned: Promise<string | undefined> | undefined;
  const warn = (error: unknown) =>
    params.warn(`anthropic: Claude Code version requirement state: ${String(error)}`);
  const readLearned = () =>
    (learned ??= Promise.resolve()
      .then(() => open().lookup(KEY))
      .then(
        (entry) => entry?.version,
        (error: unknown) => {
          warn(error);
          return undefined;
        },
      ));
  return {
    resolveVersion: async () => newer(await params.resolveInstalledVersion(), await readLearned()),
    record: (version: string) => {
      learned = Promise.resolve(version);
      void Promise.resolve()
        .then(() => open().register(KEY, { version, learnedAt: Date.now() }))
        .catch(warn);
    },
  };
}
