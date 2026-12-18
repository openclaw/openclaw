import { registerAgentWorkspaceAccess } from "../../agents/workspace-access.js";
import { readWorkspaceSkillSources } from "../loading/workspace-skill-source-reader.js";
import { resolveWorkspaceSkillSourcePlan } from "../loading/workspace-skill-sources.js";

export function registerNodeSkillWorkspace(gatewayWorkspace: string, nodeWorkspace: string) {
  const executionRoots: Array<string | undefined> = [];
  const release = registerAgentWorkspaceAccess(gatewayWorkspace, {
    bridge: {
      readFile: async () => Buffer.alloc(0),
      writeFile: async () => {},
      stat: async () => null,
    } as never,
    loadSkills: async (request) => {
      executionRoots.push(request.executionWorkspaceDir);
      return readWorkspaceSkillSources({
        ...request,
        executionWorkspaceDir: undefined,
        sourcePlan: resolveWorkspaceSkillSourcePlan(nodeWorkspace, { workspaceOnly: true }),
      });
    },
  });
  return { executionRoots, [Symbol.dispose]: release };
}
