import { expect } from "vitest";
import {
  readAdmittedRunOperatorAuthority,
  type AdmittedRunOperatorAuthority,
} from "../../agents/admitted-run-context.js";
import type { RunEmbeddedAgentParams } from "../../agents/embedded-agent-runner/run/params.js";
import { openEventToolHost } from "./session-event.test-support.js";
export async function attemptRealWrite(
  params: RunEmbeddedAgentParams,
  filePath: string,
  operatorAuthority?: AdmittedRunOperatorAuthority,
) {
  const { admittedRunContext, tools, close } = await openEventToolHost(params, "reply admission");
  try {
    if (operatorAuthority) {
      expect(readAdmittedRunOperatorAuthority(admittedRunContext)?.profileId).toBe(
        "original-guest",
      );
    }
    await tools
      .find((tool) => tool.name === "write")
      ?.execute("readmission-write", { path: filePath, content: "written\n" })
      .catch(() => undefined);
  } finally {
    close();
  }
}
