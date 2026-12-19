// Control UI stylesheet hygiene. Error-class rules only — oxfmt owns formatting.
import selectorIndexingAllowances from "./stylelint-selector-indexing-baseline.json" with { type: "json" };

const selectorFunction = String.raw`\((?:[^()]|\((?:[^()]|\([^()]*\))*\))*\)`;
const selectorTail = String.raw`(?:[^([]|${selectorFunction}|\[[^\]]*\])*`;
const selectorCompound = String.raw`(?:[^\s>+~(),[\]]|${selectorFunction}|\[[^\]]*\])*`;
const appAncestor = String.raw`(?:\.(?:shell|content|chat-thread|chat-split-view)(?:--[\w-]+)?|:root|(?<![.#\w-])(?:html|body))(?![\w-])`;
const ancestorHas = String.raw`(?::(?:not|is|where)\(\s*)*:has`;
const selectorList = String.raw`(?:[^()[\]]|${selectorFunction}|\[[^\]]*\])*`;
const listSubject = (subject) =>
  String.raw`:(?:is|where)\(${selectorList}${subject}${selectorCompound}\s*(?:,${selectorList})?\)`;
// One nesting level covers forms such as :is(:where(html, body), .other).
const ancestorSelectorList = listSubject(`(?:${appAncestor}|${listSubject(appAncestor)})`);
const appAncestorSubject = String.raw`(?:${appAncestor}|${ancestorSelectorList})`;

export default {
  extends: "stylelint-config-recommended",
  plugins: ["./stylelint-selector-indexing.mjs"],
  rules: {
    "openclaw/no-unindexed-selector-list": [true, { allowances: selectorIndexingAllowances }],
    // Chromium builds one invalidation set for every non-subject :has(). A universal
    // selector or pseudo-element after one widens it to whole subtrees (~9 ms per
    // insertion with 534 messages), ::placeholder on the :has() compound cost ~8 ms, and
    // a tick after a sibling-relative :has() restyled every position-rail tick per
    // transcript row. Style the element directly, or set a state class or custom
    // property on the :has() subject. Functional arguments and attributes are skipped;
    // split lists keep safe branches independent.
    "selector-disallowed-list": [
      [
        new RegExp(
          `:has${selectorFunction}${selectorTail}[\\s>+~](?:${selectorTail}[\\s>+~(])?\\*`,
          "i",
        ),
        new RegExp(`:has${selectorFunction}${selectorTail}[\\s>+~]${selectorTail}::`, "i"),
        new RegExp(`:has${selectorFunction}${selectorTail}::placeholder(?![\\w-])`, "i"),
        new RegExp(`:has(?=\\(\\s*[+~])${selectorFunction}${selectorTail}[\\s>+~]`, "i"),
        // An ancestor subject, including :is()/:where() lists, restyles on every insertion
        // below it. The rule sees raw selectors; nested & forms remain policy-owned.
        new RegExp(`${appAncestorSubject}${selectorCompound}${ancestorHas}\\(`, "i"),
        new RegExp(
          `${ancestorHas}${selectorFunction}\\)*${selectorCompound}${appAncestorSubject}`,
          "i",
        ),
      ],
      { splitList: true },
    ],
    // Cascade-order advice, not an error class; 400+ intentional hits in the
    // existing token/override cascade make it pure noise here.
    "no-descending-specificity": null,
    // `clip` survives only inside the standard sr-only fallback pattern.
    "property-no-deprecated": [true, { ignoreProperties: ["clip"] }],
    // `word-break: break-word` is deprecated but swapping it for overflow-wrap
    // changes min-content sizing in flex/grid text containers.
    "declaration-property-value-keyword-no-deprecated": [true, { ignoreKeywords: ["break-word"] }],
  },
  overrides: [
    {
      files: ["**/*.css"],
      rules: {
        "color-no-hex": true,
        // Control UI max-width breakpoints use one ladder: 400, 560, 640,
        // 768, 900, 1100, and 1320px. Round thresholds up to the next rung
        // so compact layouts engage before desktop layouts become cramped.
        "media-feature-name-value-allowed-list": {
          "max-width": ["400px", "560px", "640px", "768px", "900px", "1100px", "1320px", "932px"],
          "max-height": ["500px"],
          "min-width": ["769px", "933px", "1121px", "1400px", "1600px"],
        },
      },
    },
    {
      // Theme token definitions are the one source of stylesheet hex colors.
      files: ["../ui/src/styles/theme-colors.css", "../ui/public/themes/*.css"],
      rules: {
        "color-no-hex": null,
      },
    },
    {
      // Lobster sprite artwork owns a fixed illustration palette, not UI theme colors.
      files: ["../ui/src/styles/lobster-pet.css"],
      rules: {
        "color-no-hex": null,
      },
    },
  ],
};
