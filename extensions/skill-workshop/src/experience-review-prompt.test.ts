import { describe, expect, it } from "vitest";
import { buildSkillExperienceReviewPrompt } from "./experience-review-prompt.js";
import { SKILL_LEARNING_METHOD_PROMPT } from "./skill-authoring-standards.js";

describe("buildSkillExperienceReviewPrompt", () => {
  it("combines the shared learning method with the silent-turn sentinel", () => {
    const prompt = buildSkillExperienceReviewPrompt({});

    expect(prompt).toContain(SKILL_LEARNING_METHOD_PROMPT);
    expect(prompt).toContain("NO_REPLY");
  });
});
