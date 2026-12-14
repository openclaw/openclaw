export type DecodeTextPrefixOptions = {
  encoding?: string;
  truncated?: boolean;
};

export function decodeTextPrefix(bytes: Uint8Array, options: DecodeTextPrefixOptions = {}): string {
  const decoder = new TextDecoder(options.encoding);
  return decoder.decode(bytes, options.truncated ? { stream: true } : undefined);
}
