import emojiData from "emoji-datasource/emoji.json" with { type: "json" };

type EmojiSequence = { unified: string; non_qualified?: string | null };
type EmojiDefinition = EmojiSequence & {
  short_names: readonly string[];
  skin_variations?: Readonly<Record<string, EmojiSequence | undefined>>;
};

const definitions: readonly EmojiDefinition[] = emojiData;
const unicodeSequence = (value: string) =>
  String.fromCodePoint(...value.split("-").map((point) => Number.parseInt(point, 16)));

export function createSlackEmojiNormalizer(): (text: string) => string {
  const names = new Map<string, EmojiDefinition>();
  const presentations = new Map<string, string>();
  for (const definition of definitions) {
    for (const name of definition.short_names) {
      names.set(name, definition);
    }
    for (const sequence of [definition, ...Object.values(definition.skin_variations ?? {})]) {
      if (sequence?.non_qualified) {
        presentations.set(
          unicodeSequence(sequence.non_qualified),
          unicodeSequence(sequence.unified),
        );
      }
    }
  }
  const graphemes = new Intl.Segmenter("en", { granularity: "grapheme" });
  return (text) => {
    const expanded = text.replace(
      /:([a-z0-9_+-]+):((?::skin-tone-[a-z0-9_+-]+:)*)/g,
      (match: string, name: string, modifiers: string) => {
        const definition = names.get(name);
        if (!definition) {
          return match;
        }
        const tones = Array.from(
          modifiers.matchAll(/:skin-tone-([a-z0-9_+-]+):/g),
          (tone) => tone[1] ?? "",
        );
        if (tones.some((tone) => !/^[2-6]$/.test(tone))) {
          return match;
        }
        const key = tones
          .map((tone) => (0x1f3fb + Number(tone) - 2).toString(16).toUpperCase())
          .join("-");
        const sequence = tones.length > 0 ? definition.skin_variations?.[key] : definition;
        return sequence ? unicodeSequence(sequence.unified) : match;
      },
    );
    return Array.from(graphemes.segment(expanded), ({ segment }) => {
      const canonical = presentations.get(segment.replaceAll("\uFE0F", ""));
      if (!canonical) {
        return segment;
      }
      let cursor = 0;
      for (const point of canonical) {
        if (point === "\uFE0F" && segment[cursor] !== point) {
          continue;
        }
        if (!segment.startsWith(point, cursor)) {
          return segment;
        }
        cursor += point.length;
      }
      return cursor === segment.length ? canonical : segment;
    }).join("");
  };
}
