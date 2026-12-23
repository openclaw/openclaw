// Windows PowerShell 5.1 writes UTF-16LE with `>` and appends UTF-16LE to a UTF-8 file with `>>`.
export function decodeDotEnvText(content: Buffer): string {
  const hasUtf16Bom = content[0] === 0xff && content[1] === 0xfe;
  const utf16End = hasUtf16Bom ? content.lastIndexOf(0) + 1 : 0;
  return (
    content.toString("utf16le", 0, utf16End) +
    content.toString("utf8", utf16End).replaceAll("\0", "")
  );
}
