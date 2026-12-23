import { expect, it } from "vitest";
import { isAcpSilentText, mayBecomeAcpSilentText } from "./harness-silent.js";
it.each(["NO_REPLY", "NO_REPLY{% endraw %}", " no_reply {% endraw %}\n"])(
  "holds every split of %s until final suppression",
  (text) => {
    for (let i = 1; i <= text.length; i++) {
      expect(mayBecomeAcpSilentText(text.slice(0, i))).toBe(true);
    }
    expect(isAcpSilentText(text)).toBe(true);
  },
);
it.each([
  "NO_REPLY{% endraw %} is literal.",
  "show NO_REPLY{% endraw %}",
  "NO_REPLY{%endraw%}",
  "NO_{% raw %}REPLY",
])("preserves literal %s", (text) => {
  expect(isAcpSilentText(text)).toBe(false);
  expect(mayBecomeAcpSilentText(text)).toBe(false);
});
