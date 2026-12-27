import { describe, expect, it } from "vitest";
import { buildSkillsKeyboard } from "./command-ui.js";
import { parseTelegramNativeCommandCallbackData } from "./native-command-callback-data.js";

describe("parseTelegramNativeCommandCallbackData", () => {
  it("preserves prefixed native commands and rejects malformed command bodies", () => {
    expect(parseTelegramNativeCommandCallbackData("tgcmd:/fast status")).toBe("/fast status");
    expect(parseTelegramNativeCommandCallbackData("tgcmd:/skill")).toBe("/skill");
    const keyboard = buildSkillsKeyboard({
      skills: [
        { name: "skill_creator", label: "skill-creator" },
        { name: "skill_creator_2", label: "skill_creator" },
      ],
      currentPage: 1,
      totalPages: 1,
    });
    for (const [data, expected] of [
      [keyboard[0]![0]!.callback_data, "/skill /skill_creator"],
      ["tgcmd:/skill skill_creator", "/skill /skill_creator"],
      ["tgcmd:/SKILL SKILL_CREATOR", "/SKILL /SKILL_CREATOR"],
      ["tgcmd:/skill skill_creator first\nsecond", "/skill /skill_creator first\nsecond"],
      ["tgcmd:/skill:skill_creator draft", "/skill:/skill_creator draft"],
      ["tgcmd:/skill@sample_bot skill_creator draft", "/skill@sample_bot /skill_creator draft"],
      ["tgcmd:/skill /skill_creator draft", "/skill /skill_creator draft"],
      ["tgcmd:/skill : /skill_creator draft", "/skill : /skill_creator draft"],
    ]) {
      expect(parseTelegramNativeCommandCallbackData(data)).toBe(expected);
    }
    expect(parseTelegramNativeCommandCallbackData(keyboard[0]![1]!.callback_data)).toBe(
      "/skill /skill_creator_2",
    );
    expect(parseTelegramNativeCommandCallbackData("tgcmd:/skill retired_skill")).toBe(
      "/skill /retired_skill",
    );
    expect(parseTelegramNativeCommandCallbackData("tgcmd:/skill pair")).toBe("/skill /pair");
    expect(parseTelegramNativeCommandCallbackData("tgcmd:fast status")).toBeNull();
  });
});
