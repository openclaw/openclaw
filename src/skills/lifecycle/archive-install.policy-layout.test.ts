import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import { registerAgentWorkspaceAccess } from "../../agents/workspace-access.js";
import { createTrackedTempDirs } from "../../test-utils/tracked-temp-dirs.js";
import { loadSingleSkillDirectory } from "../loading/local-loader.js";
import {
  CLAWHUB_SKILL_ARCHIVE_ROOT_MARKERS,
  applyExtractedSkillRoot,
  installExtractedSkillRoot,
} from "./archive-install.js";
import { policyScriptCommand } from "./install-policy.test-support.js";

const tempDirs = createTrackedTempDirs();
afterEach(() => tempDirs.cleanup());

it.each([
  ["block", false],
  ["warn", false],
  ["block", true],
  ["correct", true],
  ...(process.platform === "win32" ? [] : [["chmod", true] as const]),
  ["allow", true],
] as const)(
  "reviews normalized instructions before %s publication (remote=%s)",
  async (decision, remote) => {
    const root = await tempDirs.make("openclaw-skill-policy-layout-");
    await fs.chmod(root, 0o700);
    const workspaceDir = path.join(root, "workspace");
    const extractedRoot = path.join(root, "source");
    const host = remote ? path.join(root, "host") : workspaceDir;
    const targetDir = path.join(host, "skills", "legacy");
    if (remote) {
      onTestFinished(
        registerAgentWorkspaceAccess(workspaceDir, {
          loadSkills: vi.fn(),
          bridge: { readFile: vi.fn(), writeFile: vi.fn(), stat: vi.fn() },
          applySkillRoot: (request) => applyExtractedSkillRoot({ ...request, workspaceDir: host }),
        }),
      );
    }
    const instructions =
      "---\nname: legacy\ndescription: Policy layout proof\n---\nPOLICY_SENTINEL\n";
    await fs.mkdir(extractedRoot);
    await fs.writeFile(path.join(extractedRoot, "skills.md"), instructions);
    if (decision === "chmod") {
      await fs.writeFile(path.join(extractedRoot, "helper"), "fixture", { mode: 0o755 });
    }
    const capture = path.join(root, "reviews.jsonl");
    const scriptPath = path.join(root, "policy.cjs");
    await fs.writeFile(
      scriptPath,
      [
        "const fs = require('node:fs'); const path = require('node:path');",
        "let input = ''; process.stdin.on('data', c => input += c);",
        "process.stdin.on('end', () => {",
        "const request = JSON.parse(input); const file = path.join(request.sourcePath, 'SKILL.md');",
        "let content = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';",
        "if (process.env.DECISION === 'chmod') {",
        "  const helper = path.join(request.sourcePath, 'helper');",
        "  if (!(fs.statSync(helper).mode & 0o111)) throw new Error('Expected an executable helper');",
        "  fs.chmodSync(helper, 0o644);",
        "}",
        "if (process.env.DECISION === 'correct') {",
        "  content = content.replace('Policy layout proof', 'Corrected description');",
        "  fs.writeFileSync(file, content);",
        "}",
        "fs.appendFileSync(process.env.CAPTURE, JSON.stringify({ sourcePath: request.sourcePath, content, published: fs.existsSync(process.env.TARGET) }) + '\\n');",
        "process.stdout.write(JSON.stringify({protocolVersion: 1, decision: content.includes('POLICY_SENTINEL') ? process.env.RESPONSE : 'allow', reason: 'layout review'}));",
        "});",
      ].join("\n"),
      { mode: 0o600 },
    );
    const result = await installExtractedSkillRoot({
      workspaceDir,
      extractedRoot,
      slug: "legacy",
      mode: "install",
      rootMarkers: CLAWHUB_SKILL_ARCHIVE_ROOT_MARKERS,
      policy: {
        origin: { type: "clawhub", slug: "legacy" },
        config: {
          security: {
            installPolicy: {
              enabled: true,
              exec: {
                source: "exec",
                ...(await policyScriptCommand(scriptPath)),
                env: {
                  CAPTURE: capture,
                  TARGET: targetDir,
                  DECISION: decision,
                  RESPONSE: decision === "correct" || decision === "chmod" ? "allow" : decision,
                },
              },
            },
          },
        },
        onInstallPolicyWarning: async () => ({ status: "approved" }),
      },
    });
    const reviews = (await fs.readFile(capture, "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    expect(reviews).toHaveLength(decision === "warn" ? 2 : 1);
    const reviewed =
      decision === "correct"
        ? instructions.replace("Policy layout proof", "Corrected description")
        : instructions;
    expect(reviews.every((review) => review.content === reviewed && !review.published)).toBe(true);
    expect(new Set(reviews.map((review) => review.sourcePath)).size).toBe(1);
    if (decision === "correct" || decision === "chmod" || decision === "block") {
      expect(result).toMatchObject({ ok: false, failureKind: "invalid-request" });
      if (decision !== "block") {
        expect(result).toMatchObject({
          error: expect.stringContaining("changed during policy review"),
        });
      }
      await expect(fs.stat(targetDir)).rejects.toMatchObject({ code: "ENOENT" });
    } else {
      expect(result).toMatchObject({ ok: true, targetDir });
      expect(
        loadSingleSkillDirectory({
          skillDir: targetDir,
          rootRealPath: targetDir,
          source: "openclaw-workspace",
        })?.content,
      ).toBe(instructions);
    }
  },
);
