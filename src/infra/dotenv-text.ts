export function decodeDotEnvText(content: Buffer): string {
  let text = "";
  let rest = content;
  let utf16 = content[0] === 0xff && content[1] === 0xfe;
  for (let nul = rest.indexOf(0); nul >= 0; nul = rest.indexOf(0)) {
    const start = utf16 && !rest.subarray(0, nul).includes("\n") ? 0 : Math.max(0, nul - 1);
    let end = start;
    while (end < rest.length && (rest[end] !== 0x0a || rest[end + 1] !== 0)) {
      end += 2;
    }
    const tail = end < rest.length ? undefined : rest.subarray(rest.lastIndexOf(0) + 1);
    end = tail?.at(-1) === 0x0a && tail.includes("=") ? rest.length - tail.length : end + 2;
    text += rest.toString("utf8", 0, start) + rest.toString("utf16le", start, end);
    rest = rest.subarray(end);
    utf16 = true;
  }
  return text + rest.toString("utf8");
}
