export type CodexAppServerParseFailure = {
  byteCount: number;
  charCount?: number;
  fragmentCount: number;
};

export function parseCodexAppServerMessage(
  line: string,
  reportError: (failure: CodexAppServerParseFailure) => void,
): unknown {
  const frame = line.trim();
  if (!frame) {
    return undefined;
  }
  try {
    return JSON.parse(frame);
  } catch {
    reportError({ byteCount: Buffer.byteLength(frame), charCount: frame.length, fragmentCount: 1 });
    return undefined;
  }
}
