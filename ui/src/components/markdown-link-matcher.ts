import { LinkifyIt } from "linkify-it";

const githubBeforeCjk =
  /\/\/(?:www\.)?github\.com(?::\d+)?\/[\w-]+(?:\/[\w.-]+(?:\/(?:(?:issues|pull)\/\d+|commit\/[\da-f]+)\/?)?)?(?=[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\u30FC\uFF01-\uFF60])/iuy;

export function configureMarkdownLinks(linkify: LinkifyIt) {
  linkify.set({ fuzzyLink: false });

  for (const schema of ["http:", "https:"]) {
    linkify.add(schema, {
      validate(text, pos, self) {
        const pattern = self.re.get_http_validator();
        const quote = text.indexOf('"', pos);
        pattern.lastIndex = pos;
        const match = pattern.exec(quote < 0 ? text : text.slice(0, quote))?.[0] ?? "";
        githubBeforeCjk.lastIndex = 0;
        return githubBeforeCjk.exec(match)?.[0].length ?? match.length;
      },
    });
  }

  linkify.add("www", {
    validate(text, pos) {
      const tail = text.slice(pos);
      const match = tail.match(
        /^\.(?:[a-zA-Z0-9-]+\.?)+[^\s<\u2E80-\u2FFF\u3000-\u303F\u3040-\u309F\u30A0-\u30FF\u3400-\u4DBF\u4E00-\u9FFF\uAC00-\uD7AF\uF900-\uFAFF\uFF01-\uFF60]*/,
      );
      if (!match) {
        return 0;
      }
      let length = match[0].length;

      const balancePairs: Record<string, string> = {
        ")": "(",
        "]": "[",
        "}": "{",
        '"': '"',
        "'": "'",
      };

      const counts: Record<string, number> = {};
      for (const character of match[0]) {
        counts[character] = (counts[character] ?? 0) + 1;
      }

      while (length > 0) {
        const character = tail.charAt(length - 1);
        if (/[?!.,:*_~]/.test(character)) {
          length--;
          continue;
        }
        if (character === ";") {
          const index = tail.lastIndexOf("&", length - 1);
          if (/^&[a-zA-Z0-9]+;$/.test(tail.slice(index, length))) {
            length = index;
            continue;
          }
          break;
        }
        const open = balancePairs[character];
        if (
          open !== undefined &&
          (open === character
            ? counts[character]! % 2 !== 0
            : counts[character]! > (counts[open] ?? 0))
        ) {
          counts[character]!--;
          length--;
          continue;
        }
        break;
      }
      return length;
    },
    normalize(match) {
      match.url = "http://" + match.url;
    },
  });

  return linkify;
}

let draftMatcher: LinkifyIt | undefined;

export function matchMarkdownHttpLinks(source: string, destinations?: ReadonlyMap<number, number>) {
  const matcher = (draftMatcher ??= configureMarkdownLinks(new LinkifyIt()));
  return (matcher.match(source) ?? [])
    .filter((match) => match.schema === "https:" || match.schema === "http:")
    .map(({ index, lastIndex, raw }) => ({
      index,
      lastIndex,
      raw,
      sourceEnd: destinations?.get(index) ?? lastIndex,
    }));
}
