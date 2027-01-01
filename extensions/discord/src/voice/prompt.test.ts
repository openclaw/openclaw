import { expect, it } from "vitest";
import { formatVoiceIngressPrompt } from "./prompt.js";

it.each([" speaker-1 ", undefined])("frames the transcript with speaker %s", (label) => {
  const [guidance, input] = formatVoiceIngressPrompt(" hello there ", label).split("\n\n");
  expect(guidance).toBeTruthy();
  expect(input?.split("\n").at(-1)).toBe("hello there");
  if (label) {
    expect(input).toContain(JSON.stringify(label.trim()));
  } else {
    expect(input).toBe("hello there");
  }
});
