// Characters that are invisible or visually reordering when rendered in a
// confirmation dialog. Revealing them keeps the approval preview a faithful
// representation of the content being approved: line and paragraph separators,
// zero-width space (U+200B),
// zero-width no-break space (U+FEFF), bidi marks, embedding/override controls
// (U+202A-U+202E), bidi isolates (U+2066-U+2069), and Unicode tag characters
// (U+E0001, U+E0020-U+E007F). Left untouched: U+200C/U+200D, which join
// legitimate scripts and emoji sequences.
const INVISIBLE_CONFIRM_CHARS_RE =
  /[\u200b\u2028\u2029\p{Bidi_Control}\ufeff\u{e0001}\u{e0020}-\u{e007f}]/gu;

// Input is serialized JSON. Literal backslashes are already escaped by JSON.stringify.
export function revealInvisibleConfirmChars(json: string): string {
  return json.replace(INVISIBLE_CONFIRM_CHARS_RE, (char) => {
    let escaped = "";
    for (let i = 0; i < char.length; i++) {
      escaped += "\\u" + char.charCodeAt(i).toString(16).toUpperCase().padStart(4, "0");
    }
    return escaped;
  });
}

const PAGE_SIZE = 20_000;

export function confirmationPages(json: string) {
  const offsets = [0];
  let start = 0;
  while (json.length - start > PAGE_SIZE) {
    const end = start + PAGE_SIZE;
    const last = json.charCodeAt(end - 1);
    start = last >= 0xd800 && last <= 0xdbff ? end - 1 : end;
    offsets.push(start);
  }
  return {
    count: offsets.length,
    read: (index: number) =>
      revealInvisibleConfirmChars(json.slice(offsets[index], offsets[index + 1])),
  };
}
