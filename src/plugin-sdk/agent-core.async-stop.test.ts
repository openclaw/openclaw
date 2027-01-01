import { existsSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import path from "node:path";
import { setImmediate } from "node:timers/promises";
import { expect, it } from "vitest";
import {
  model,
  makeAssistantMessage,
  makeCall,
  makeTool,
  reply,
} from "../../packages/agent-core/src/agent-loop.test-support.js";
import { setInternalToolRepeatPolicy } from "../../packages/agent-core/src/internal-hooks.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { Agent } from "./agent-core.js";

it.each([0, 1])(
  "awaits the async SDK stop point before a streamed write (recovery=%i)",
  (attempts) =>
    withOpenClawTestState({ label: "sdk-stop" }, async (state) => {
      const target = path.join(state.workspaceDir, "result.txt");
      let started = 0;
      const call = { ...makeCall("write", "streamed-write"), async: true as const };
      const partial = makeAssistantMessage([call]);
      const response = {
        ...makeAssistantMessage([call, { type: "text" as const, text: "Finished." }]),
        stopReason: "stop" as const,
      };
      const agent = new Agent({
        initialState: {
          model,
          tools: [
            {
              ...makeTool("write"),
              execute: async () => {
                started++;
                await writeFile(target, "unexpected");
                return { content: [], details: {}, terminate: true as const };
              },
            },
          ],
        },
        streamFn: () =>
          reply(response, [
            { type: "start", partial: { ...partial, content: [] } },
            { type: "toolcall_end", contentIndex: 0, toolCall: call, partial },
          ]),
      });
      setInternalToolRepeatPolicy(agent, { enabled: true, recoveryAttempts: attempts });
      let stopped = false;
      agent.subscribe(async (event) => {
        if (
          event.type === "message_end" &&
          event.message.role === "assistant" &&
          event.message.content.some((block) => block.type === "toolCall" && block.id === call.id)
        ) {
          await setImmediate();
          stopped = true;
          agent.abort();
        }
      });
      await agent.prompt("Write once.");
      expect(stopped).toBe(true);
      expect(started).toBe(0);
      expect(existsSync(target)).toBe(false);
    }),
);
