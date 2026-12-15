// Characters that are invisible or visually reordering when rendered in a
// confirmation dialog. Revealing them keeps the approval preview a faithful
// representation of the content being approved: zero-width space (U+200B),
// zero-width no-break space (U+FEFF), bidi embedding/override controls
// (U+202A-U+202E), bidi isolates (U+2066-U+2069), and Unicode tag characters
// (U+E0001, U+E0020-U+E007F). Left untouched: U+200C/U+200D, which join
// legitimate scripts and emoji sequences.
const INVISIBLE_CONFIRM_CHARS_RE =
  /[\u200b\u202a-\u202e\u2066-\u2069\ufeff\u{e0001}\u{e0020}-\u{e007f}]/gu;

export function revealInvisibleConfirmChars(text: string): string {
  return text.replace(INVISIBLE_CONFIRM_CHARS_RE, (char) => {
    const code = char.codePointAt(0) ?? 0;
    return `[U+${code.toString(16).toUpperCase().padStart(4, "0")}]`;
  });
}
