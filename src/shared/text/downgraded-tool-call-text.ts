import {
  downgradedScanners,
  stripDowngradedToolCallText,
} from "../../../packages/markdown-core/src/downgraded-tool-call-text.js";
import {
  createTextProjector,
  trimTextFilter,
  type TextProjector,
  type TextFilter,
} from "./text-projection.js";

export { stripDowngradedToolCallText };

export function downgradedToolCallTextFilter(options?: {
  preserveTrailingWhitespace?: boolean;
}): TextFilter {
  const activationTokens = ["[Tool Call", "[Tool Result", "[Historical context"] as const;
  return {
    transform: (text) => stripDowngradedToolCallText(text, options),
    create() {
      let tail = "";
      let project: TextProjector | undefined;
      return (input) => {
        if (!project) {
          const probe = tail + (input.delta ?? input.text);
          tail = probe.slice(-20);
          if (!/\[Tool (?:Call|Result)|\[Historical context/i.test(probe)) {
            return input;
          }
          project = createTextProjector([
            ...downgradedScanners.map((scan): TextFilter => ({
              activationTokens,
              transform: (text) => scan(text).text,
              checkpoint(text, boundary, context) {
                const regions = context.codeRegions();
                const result = scan(text, regions);
                const prefix = scan(text.slice(0, boundary), regions);
                const retainStart = result.pending || prefix.pending ? 0 : boundary;
                return {
                  text: result.text,
                  retainStart,
                  retainedOutputStart: retainStart ? prefix.text.length : 0,
                };
              },
            })),
            trimTextFilter(options?.preserveTrailingWhitespace ? "start" : "both", {
              preserveCodeIndentation: true,
            }),
          ]);
          return project({ ...input, delta: null });
        }
        return project(input);
      };
    },
  };
}
