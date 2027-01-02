const FORMAT_MAX_COMMAND_LINE_BYTES = 24 * 1024;

export function chunkFormatFilesForCommand(
  files: string[],
  prefixArgs: string[],
  maxSize = FORMAT_MAX_COMMAND_LINE_BYTES,
  argumentSize = (value: string) => Buffer.byteLength(value, "utf8") + 3,
) {
  const prefixSize = prefixArgs.reduce((total, arg) => total + argumentSize(arg), 0);
  const chunks: string[][] = [];
  let chunk: string[] = [];
  let chunkSize = prefixSize;

  for (const file of files) {
    const fileSize = argumentSize(file);
    if (chunk.length > 0 && chunkSize + fileSize > maxSize) {
      chunks.push(chunk);
      chunk = [];
      chunkSize = prefixSize;
    }
    chunk.push(file);
    chunkSize += fileSize;
  }

  if (chunk.length > 0) {
    chunks.push(chunk);
  }

  return chunks;
}

export function chunkWindowsFileArguments(files: string[], prefix: string[]) {
  return chunkFormatFilesForCommand(
    files,
    prefix,
    32_767,
    (arg) => arg.length + (/[ \t]/u.test(arg) || !arg ? 3 : 1),
  );
}
