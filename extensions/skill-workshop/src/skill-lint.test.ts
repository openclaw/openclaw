import { describe, expect, it } from "vitest";
import {
  findBlockingSkillLintError,
  findBlockingSkillLintErrorInBundle,
  skillWriteAdvisories,
} from "./skill-lint.js";

const skill = (description: string, body: string) =>
  `---\nname: demo\ndescription: ${description}\n---\n\n${body}\n`;
const CLEAN_DESCRIPTION = "Deploying the web app to staging; runs make deploy and checks health.";
const CLEAN_BODY = "1. Run `make deploy`.\n2. Check `/healthz` returns 200.";

describe("skillWriteAdvisories", () => {
  it.each([
    [
      "description-length",
      /description is 161 bytes/,
      skill("x".repeat(161), CLEAN_BODY),
      skill("x".repeat(160), CLEAN_BODY),
    ],
    [
      "description-identity",
      /opens with "This skill"/,
      skill("This skill deploys staging.", CLEAN_BODY),
      skill("Deploying staging; uses this skill set.", CLEAN_BODY),
    ],
    [
      "sprawl",
      /SKILL\.md body is \d+ lines/,
      skill(CLEAN_DESCRIPTION, "step\n".repeat(251)),
      skill(CLEAN_DESCRIPTION, "step\n".repeat(200)),
    ],
    [
      "no-op",
      /cut no-op emphasis \(Make sure to, IMPORTANT\)/,
      skill(CLEAN_DESCRIPTION, "1. IMPORTANT: Make sure to run the deploy."),
      skill(CLEAN_DESCRIPTION, "1. Run the deploy; `important` flags stay in code."),
    ],
    [
      "negation",
      /3 lines start with Never\/Don't/,
      skill(CLEAN_DESCRIPTION, "- Never push.\n- Don't skip tests.\n1. Do not deploy Fridays."),
      skill(CLEAN_DESCRIPTION, "- Never push.\n- Don't skip tests.\n- Deploy midweek."),
    ],
    [
      "narrative",
      /update note or date/,
      skill(CLEAN_DESCRIPTION, `${CLEAN_BODY}\nUPDATE: health moved to /ready on 2026-09-01.`),
      skill(CLEAN_DESCRIPTION, `${CLEAN_BODY}\nNote: run \`date -d 2026-09-01\` in UTC.`),
    ],
  ])("%s fires only on the bad shape", (_rule, message, bad, good) => {
    expect(skillWriteAdvisories("", bad)).toEqual([expect.stringMatching(message)]);
    expect(skillWriteAdvisories("", good)).toEqual([]);
  });

  it("reports only rules the write introduced, capped at three", () => {
    const sprawling = skill(CLEAN_DESCRIPTION, "step\n".repeat(300));
    expect(skillWriteAdvisories(sprawling, sprawling.replace("step", "IMPORTANT step"))).toEqual([
      expect.stringMatching(/^Advisory \(not blocking\): cut no-op emphasis \(IMPORTANT\)/),
    ]);
    const noisy = skill(
      `This skill is a powerful ${"x".repeat(160)}`,
      "- Never a.\n- Never b.\n- Never c.\nUPDATE: changed.",
    );
    expect(skillWriteAdvisories("", noisy)).toHaveLength(3);
  });

  it("blocks internal harness wrapper identifiers while allowing portable tool names", () => {
    expect(
      findBlockingSkillLintError(
        skill(CLEAN_DESCRIPTION, "1. Call openclaw_direct__node_exec to sign remotely."),
      ),
    ).toMatch(/internal harness wrapper "openclaw_direct__node_exec"/);
    expect(
      findBlockingSkillLintError(
        skill(CLEAN_DESCRIPTION, "1. Pass bytes through functions.exec into the helper."),
      ),
    ).toMatch(/internal harness wrapper "functions\.exec"/);
    expect(
      findBlockingSkillLintError(skill(CLEAN_DESCRIPTION, "1. Run `git commit -S` via exec.")),
    ).toBeUndefined();

    const legacy = skill(
      CLEAN_DESCRIPTION,
      "1. Call openclaw_direct__node_exec.\n2. Retry openclaw_direct__node_exec.",
    );
    expect(
      findBlockingSkillLintError(
        skill(CLEAN_DESCRIPTION, "1. Run git commit -S.\n2. Retry openclaw_direct__node_exec."),
        legacy,
      ),
    ).toBeUndefined();
    expect(findBlockingSkillLintError(`${legacy}3. Call functions.exec too.\n`, legacy)).toMatch(
      /internal harness wrapper "functions\.exec"/,
    );

    const singleLegacy = skill(CLEAN_DESCRIPTION, "1. Call openclaw_direct__node_exec.");
    expect(
      findBlockingSkillLintErrorInBundle(
        [
          skill(CLEAN_DESCRIPTION, "1. See references/legacy.md."),
          "# Legacy\nCall openclaw_direct__node_exec.\n",
        ],
        singleLegacy,
      ),
    ).toBeUndefined();
    expect(
      findBlockingSkillLintErrorInBundle(
        [
          skill(CLEAN_DESCRIPTION, "1. See references/a.md and references/b.md."),
          "# openclaw_direct__node_exec\n",
          "# Legacy\nCall openclaw_direct__node_exec.\n",
        ],
        singleLegacy,
      ),
    ).toMatch(/internal harness wrapper "openclaw_direct__node_exec"/);
  });
});
