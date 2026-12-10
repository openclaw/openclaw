import { describe, expect, it } from "vitest";
import type { OpenClawConfig } from "../config/config.js";
import type { GroupToolPolicyBySenderConfig } from "../config/types.tools.js";
import { collectSecurityAuditFindings } from "./audit.test-support.js";

const checkId = "tools.toolsBySender.mutable_entries";

describe("security audit toolsBySender", () => {
  it.each(["name:Audit Owner", "username:audit-owner"])(
    "warns for global and every agent's %s key without exposing sender identifiers",
    async (senderKey) => {
      const tools = {
        toolsBySender: {
          [senderKey]: { alsoAllow: ["group:fs", "exec"] },
          "id:12345": { allow: ["read"] },
          "*": { deny: ["exec"] },
        },
      };
      const config: OpenClawConfig = {
        tools,
        agents: { entries: { main: { tools }, other: { tools } } },
      };
      const findings = (await collectSecurityAuditFindings(config)).filter(
        (finding) => finding.checkId === checkId,
      );

      expect(findings).toHaveLength(3);
      for (const scope of ["tools", "agents.entries.main.tools", "agents.entries.other.tools"]) {
        expect(findings).toContainEqual({
          checkId,
          severity: "warn",
          title: `${scope}.toolsBySender uses mutable sender keys`,
          detail: `1 toolsBySender entry in ${scope}.toolsBySender match mutable username:/name: sender attributes. Because group members can change their display names or handles, another sender could select that tool policy override.`,
          remediation:
            "Prefer stable id: keys in toolsBySender, especially for entries that grant extra tools or override group deny rules.",
        });
      }
      expect(JSON.stringify(findings)).not.toContain(senderKey.split(":")[1]);
    },
  );

  it.each<GroupToolPolicyBySenderConfig | undefined>([
    undefined,
    {},
    { "id:12345": { allow: ["read"] } },
    {
      "channel:discord:12345": { allow: ["read"] },
      "e164:+15555550123": { allow: ["read"] },
      "*": { deny: ["exec"] },
    },
  ])("does not warn for absent or stable sender policies: %j", async (toolsBySender) => {
    const tools = { toolsBySender };
    const findings = await collectSecurityAuditFindings({
      tools,
      agents: { entries: { main: { tools } } },
    });

    expect(findings.some((finding) => finding.checkId === checkId)).toBe(false);
  });
});
