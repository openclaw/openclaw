// @vitest-environment node
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const styles = readFileSync(path.resolve(import.meta.dirname, "workboard.css"), "utf8");

type Rule = { selectors: string; body: string };

function matchingClose(css: string, open: number): number {
  let depth = 0;
  for (let i = open; i < css.length; i += 1) {
    if (css[i] === "{") {
      depth += 1;
    } else if (css[i] === "}") {
      depth -= 1;
      if (depth === 0) {
        return i;
      }
    }
  }
  return -1;
}

function topLevelStylesRules(css: string): Rule[] {
  const rules: Rule[] = [];
  let i = 0;
  while (i < css.length) {
    const open = css.indexOf("{", i);
    if (open < 0) {
      break;
    }
    const close = matchingClose(css, open);
    if (close < 0) {
      break;
    }
    const prelude = css.slice(i, open).trim();
    if (!prelude.startsWith("@")) {
      rules.push({ selectors: prelude, body: css.slice(open + 1, close) });
    }
    i = close + 1;
  }
  return rules;
}

const rules = topLevelStylesRules(styles);
const scopeSelector =
  ".workboard-agent-filter .workboard-scope .agent-select--compact .agent-select__trigger";
const lightScopeSelector = `:root[data-theme-mode="light"] ${scopeSelector}`;

function normalize(text: string): string {
  return text.replace(/\s+/gu, " ");
}

function ruleWith(selector: string): Rule | undefined {
  return rules.find((rule) => normalize(rule.selectors).split(", ").includes(selector));
}

describe("Workboard scope trigger sizing", () => {
  it("lets the scope trigger grow in light mode with a 26px desktop minimum", () => {
    const lightRule = ruleWith(lightScopeSelector);
    expect(lightRule, "light scope trigger rule").toBeDefined();
    expect(lightRule!.body).toMatch(/height:\s*auto/u);
    expect(lightRule!.body).toMatch(/min-height:\s*26px/u);
  });

  it("keeps the 26px desktop minimum for the base scope trigger", () => {
    const baseRule = ruleWith(scopeSelector);
    expect(baseRule, "base scope trigger rule").toBeDefined();
    expect(baseRule!.body).toMatch(/height:\s*auto/u);
    expect(baseRule!.body).toMatch(/min-height:\s*26px/u);
  });

  it("restores the touch minimum under coarse pointers", () => {
    const coarse = styles.slice(
      styles.indexOf("@media (pointer: coarse) {\n  .workboard-agent-filter"),
    );
    expect(coarse.length).toBeGreaterThan(0);
    const block = coarse.slice(0, matchingClose(coarse, coarse.indexOf("{")) + 1);
    expect(block).toMatch(/min-height:\s*var\(--settings-touch-control-height\)/u);
    expect(normalize(block)).toContain(lightScopeSelector);
  });
});
