import { expect, it } from "vitest";
import { prepareReplyToolAuthority } from "../../auto-reply/reply/reply-tool-authority.js";
import { setRuntimeConfigSnapshot } from "../../config/runtime-snapshot.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import {
  createOperationalRunInstanceRef,
  prepareAgentRunAdmission,
} from "../admitted-run-context.js";
import { withPreparedEmbeddedRunToolAuthority } from "./tool-authority.runtime.js";

// The admitted attempt and reply owners must produce matching fingerprints for the same
// execution restrictions. Narrowing the reply's permissions must change its fingerprint.
it.each([{ level: "off" }, { level: "on" }, { level: "ask" }, { level: "full" }] as const)(
  "captures the admitted $level execution restrictions",
  async ({ level }) => {
    await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
      const runId = `execution-level-${level}`;
      const bashElevated = { enabled: true, allowed: true, defaultLevel: level };
      const attempt = {
        sessionId: `session-${level}`,
        sessionKey: "agent:main:execution-level",
        runId,
        agentId: "main",
        config: {},
        sessionFile: state.path("execution-level.jsonl"),
        workspaceDir: state.workspaceDir,
        provider: "openai",
        modelId: "synthetic-model",
        senderIsOwner: true,
        messageProvider: "webchat",
        traceAuthorized: false,
        bashElevated,
      };
      setRuntimeConfigSnapshot(attempt.config);
      const admission = prepareAgentRunAdmission({
        cfg: attempt.config,
        operationalRunInstance: createOperationalRunInstanceRef(runId),
        facts: {
          agentId: "main",
          runId,
          ingress: { kind: "system", state: "present", boundary: "execution-level-test" },
        },
      });
      try {
        const admittedRunContext = await admission.admit("embedded", "execution-level-test");
        await withPreparedEmbeddedRunToolAuthority(
          { admittedRunContext },
          attempt,
          undefined,
          async (prepared) => {
            const input = {
              run: { ...attempt, model: attempt.modelId, elevatedLevel: level },
            };
            const matching = prepareReplyToolAuthority(input);
            const narrowed = prepareReplyToolAuthority({
              run: { ...input.run, bashElevated: { ...bashElevated, allowed: false } },
            });
            try {
              expect(prepared.toolAuthorityFingerprint).toBe(await matching.fingerprintAsync());
              expect(prepared.toolAuthorityFingerprint).not.toBe(await narrowed.fingerprintAsync());
            } finally {
              matching.close();
              narrowed.close();
            }
          },
        );
      } finally {
        admission.close();
      }
    });
  },
);
