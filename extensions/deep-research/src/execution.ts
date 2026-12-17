import type { PluginServiceSessionWorkV1 } from "openclaw/plugin-sdk/plugin-entry";

export type ResearchExecution = {
  agentId?: string;
  sessionKey?: string;
  sessionId?: string;
  lifecycleRevision?: string;
  nativeWebSearch?: true;
  workId?: string;
  signal?: AbortSignal;
  assertInvocationCurrent: () => void;
};

export async function withResearchExecution<T>(
  sessionWork: PluginServiceSessionWorkV1 | undefined,
  context: ResearchExecution,
  work: (current: ResearchExecution) => Promise<T>,
): Promise<T> {
  context.assertInvocationCurrent();
  const { agentId, sessionKey, sessionId, workId } = context;
  if (!sessionWork || !agentId || !sessionKey || !sessionId) {
    throw new Error("Research requires the current Gateway conversation authority.");
  }
  return sessionWork.withCurrent(
    { agentId, sessionKey, toolName: "deep_research", workId },
    (current) => {
      const assertInvocationCurrent = () => {
        context.assertInvocationCurrent();
        current.assertCurrent();
        if (current.target.sessionId !== sessionId) {
          throw new Error("Research conversation changed during invocation.");
        }
      };
      assertInvocationCurrent();
      return work({
        ...current.target,
        nativeWebSearch: current.nativeWebSearch,
        signal: current.signal,
        assertInvocationCurrent,
      });
    },
  );
}
