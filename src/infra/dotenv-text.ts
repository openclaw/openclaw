// Windows PowerShell 5.1 writes UTF-16LE with `>` and `>>`, so one file can hold both encodings.
const UTF8_LINE =
  /\s{0,20}(?:$|(?:#(?!\S)|#?(?:export\s+)?[\w.-]+(?:\s*=|:\s))[^\0\n]*(?:\n(?!\0)|$))/;
const UTF16_TEXT = new RegExp(
  String.raw`(?:\xff\xfe|[^\0]\0)(?:(?!\r\n|(?:(?<=\n\0)|\n)${UTF8_LINE.source})[^]{2})*`,
  "g",
);

export function decodeDotEnvText(content: Buffer): string {
  const isBigEndian = content[0] === 0xfe;
  if (isBigEndian) {
    return content.toString("utf8");
  }
  const utf8 = content
    .toString("latin1")
    .replace(UTF16_TEXT, (text) =>
      Buffer.from(Buffer.from(text, "latin1").toString("utf16le")).toString("latin1"),
    );
  return Buffer.from(utf8, "latin1").toString("utf8");
}
