import type { ExecApprovalsFile } from "../infra/exec-approvals-core.js";

export const v2026_12_7ExecPolicy = {
  version: 1,
  defaults: { security: "allowlist", ask: "on-miss", askFallback: "deny", autoAllowSkills: false },
  agents: {
    "*": {
      security: "allowlist",
      ask: "on-miss",
      askFallback: "deny",
      autoAllowSkills: false,
      allowlist: [
        {
          id: "shared-date",
          pattern: "/usr/bin/date",
          argPattern: "^--utc$",
          lastUsedAt: 1796400000000,
          lastUsedCommand: "date --utc",
          lastResolvedPath: "/usr/bin/date",
        },
      ],
    },
    main: {
      security: "full",
      ask: "off",
      askFallback: "deny",
      autoAllowSkills: false,
      allowlist: [
        {
          id: "main-printf",
          pattern: "/usr/bin/printf",
          argPattern: "^proof$",
          lastUsedAt: 1796400001000,
          lastUsedCommand: "printf proof",
          lastResolvedPath: "/usr/bin/printf",
        },
      ],
      mcpTools: [
        {
          server: "fixture-docs",
          tool: "read_page",
          source: "allow-always",
          addedAt: 1796300000000,
          lastUsedAt: 1796400002000,
        },
      ],
    },
    observer: {
      security: "deny",
      ask: "always",
      askFallback: "deny",
      autoAllowSkills: true,
      allowlist: [{ id: "observer-uname", pattern: "/usr/bin/uname" }],
      mcpTools: [
        {
          server: "fixture-records",
          tool: "read_record",
          source: "allow-always",
          addedAt: 1796300003000,
        },
      ],
    },
  },
} satisfies ExecApprovalsFile;
