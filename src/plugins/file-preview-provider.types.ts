/** An explicitly enabled code plugin's passive reader for otherwise unsupported file formats. */
export type FilePreviewProvider = {
  /** Lowercase extensions including the dot (for example, ".docx"). */
  extensions: readonly string[];
  /** Produces plain text only; return undefined to leave the original download available. */
  render: (
    file: { filename: string; mimeType?: string; bytes: Uint8Array },
    signal: AbortSignal,
  ) => string | undefined | Promise<string | undefined>;
};
