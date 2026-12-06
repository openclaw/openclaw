import {
  applyRedactionEdits,
  composeRedactionEdits,
  rebaseRedactionEdits,
  type RedactionEdit,
} from "../logging/redact-edit-composition.js";
import { MIN_SECRET_VALUE_LENGTH } from "../logging/secret-redaction-registry.js";
import { escapeRegExp } from "../shared/regexp.js";

// Decode one Unicode scalar per percent escape (or one UTF-16 unit per JSON escape).
// Independent escapes are decoded together, and untouched spans keep their original spelling.
const ESCAPE =
  /\\u[\da-f]{4}|%(?:f[0-4](?:%[89ab][\da-f]){3}|e[\da-f](?:%[89ab][\da-f]){2}|[cd][\da-f]%[89ab][\da-f]|[0-7][\da-f])/giu;

function literalMatcher(values: string[]): RegExp {
  const literals = [...new Set(values)].filter(Boolean).toSorted((a, b) => b.length - a.length);
  return new RegExp(
    literals
      .map((value) =>
        value.length < MIN_SECRET_VALUE_LENGTH
          ? "(?<![\\p{L}\\p{N}_])" + escapeRegExp(value) + "(?![\\p{L}\\p{N}_])"
          : escapeRegExp(value),
      )
      .join("|"),
    "gu",
  );
}

/** Search decoded views, but apply only known-secret matches to the original message. */
export function createNormalizedSecretRedactor(values: string[]): (text: string) => string {
  const secrets = [...new Set(values)].filter(Boolean);
  if (!secrets.length) {
    return (text) => text;
  }
  const bytes = secrets.map((v) => Buffer.from(v));
  const literals = literalMatcher([
    ...secrets,
    ...bytes.flatMap((b) => [b.toString("base64"), b.toString("base64url")]),
    ...secrets.map((v) => new URLSearchParams([["v", v]]).toString().slice(2)),
  ]);
  const hexBytes = literalMatcher(bytes.map((b) => b.toString("latin1")));
  return (text) => {
    const masks: RedactionEdit[] = [];
    let view = text;
    // Edits taking the comparison view back to the original, never edits to be published.
    let undo: RedactionEdit[] = [];
    for (let depth = 0; ; depth++) {
      const hits: RedactionEdit[] = [];
      const mask = (start: number, end: number) => hits.push({ start, end, replacement: "***" });
      for (const hit of view.matchAll(literals)) {
        mask(hit.index, hit.index + hit[0].length);
      }
      for (const run of view.matchAll(/(?:[a-f\d]{2}){2,}/giu)) {
        const decoded = Buffer.from(run[0], "hex").toString("latin1");
        for (const hit of decoded.matchAll(hexBytes)) {
          // A short byte sequence inside a longer hex identifier is not a credential field.
          if (hit[0].length >= MIN_SECRET_VALUE_LENGTH || hit[0].length === decoded.length) {
            mask(run.index + 2 * hit.index, run.index + 2 * (hit.index + hit[0].length));
          }
        }
      }
      if (hits.length) {
        for (const hit of rebaseRedactionEdits(undo, hits)) {
          masks.push(hit);
        }
      }
      // Bound normalization work on untrusted peer text. Each pass decodes only valid escapes.
      if (depth === 8 || (!view.includes("%") && !view.includes("\\u"))) {
        break;
      }
      const inverse: RedactionEdit[] = [];
      let shrink = 0;
      const next = view.replace(ESCAPE, (raw: string, index: number) => {
        let decoded: string;
        try {
          decoded =
            raw[0] === "%"
              ? decodeURIComponent(raw)
              : String.fromCharCode(Number.parseInt(raw.slice(2), 16));
        } catch {
          return raw;
        }
        const start = index - shrink;
        inverse.push({ start, end: start + decoded.length, replacement: raw });
        shrink += raw.length - decoded.length;
        return decoded;
      });
      if (!inverse.length) {
        break;
      }
      undo = undo.length ? composeRedactionEdits(next.length, inverse, undo) : inverse;
      view = next;
    }
    return masks.length ? applyRedactionEdits(text, masks) : text;
  };
}
