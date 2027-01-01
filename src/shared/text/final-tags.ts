import {
  FINAL_TAG_NAME,
  findFinalTagMatches,
  stripFinalTags,
} from "../../../packages/markdown-core/src/final-tags.js";
import { createTagNameProbe } from "./tag-name-probe.js";
import { createConditionalTextProjector, type TextFilter } from "./text-projection.js";

export { FINAL_TAG_NAME, findFinalTagMatches, stripFinalTags };

export const finalTagTextFilter: TextFilter = {
  transform: stripFinalTags,
  create: () =>
    createConditionalTextProjector(
      stripFinalTags,
      createTagNameProbe([FINAL_TAG_NAME]),
      (text, boundary, context) => {
        const pending =
          text.lastIndexOf("<") > text.lastIndexOf(">") ? text.lastIndexOf("<") : Infinity;
        const crossesBoundary = findFinalTagMatches(text).some(
          (match) => match.index < boundary && match.index + match.text.length > boundary,
        );
        const safe = boundary > context.contentStart && pending >= boundary && !crossesBoundary;
        return {
          text: stripFinalTags(text, context),
          retainStart: safe ? boundary : context.contentStart,
          retainedOutputStart: safe
            ? stripFinalTags(text.slice(0, boundary), context).length
            : context.contentStart,
        };
      },
    ),
};
