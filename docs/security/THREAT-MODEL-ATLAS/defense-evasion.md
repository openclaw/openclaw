---
summary: "OpenClaw defense evasion threats (AML.TA0007): T-EVADE-001"
title: "Defense evasion (AML.TA0007)"
read_when:
  - Reviewing defense evasion threats against an OpenClaw deployment
  - Working on mitigations for T-EVADE-001
---

Threats in the defense evasion tactic (AML.TA0007) of [MITRE ATLAS](https://atlas.mitre.org/). The [threat model index](/security/THREAT-MODEL-ATLAS) has the trust boundaries, risk matrix, and recommendations.

## T-EVADE-001: Moderation pattern bypass

| Attribute               | Value                                                                                 |
| ----------------------- | ------------------------------------------------------------------------------------- |
| **ATLAS ID**            | AML.T0043 - Craft Adversarial Data                                                    |
| **Description**         | Attacker crafts skill content to evade ClawHub moderation checks                      |
| **Attack vector**       | Unicode homoglyphs, encoding tricks, dynamic loading                                  |
| **Affected components** | ClawHub moderation/scanning pipeline                                                  |
| **Current mitigations** | Static pattern rules, AST-adjacent code scanning, LLM agentic-risk review, VirusTotal |
| **Residual risk**       | Medium - novel obfuscation can still slip past layered heuristics                     |
| **Recommendations**     | Continue expanding the pattern/behavioral corpus as new evasions are found            |
