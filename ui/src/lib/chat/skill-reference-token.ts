// Keep the composer scanner and Markdown prose renderer on the same token boundaries.
export const SKILL_REFERENCE_TOKEN = /\$([-a-zA-Z0-9_:]*)/gu;
// A skill slash invocation is the first token of the draft or message, like the gateway's.
export const LEADING_SKILL_COMMAND_TOKEN = /^\s*\/([a-zA-Z0-9][-a-zA-Z0-9_]*)(?=\s|$)/u;
// The reserved `/skill <name>` form names the skill on the same line.
export const LEADING_SKILL_COMMAND_ARGUMENT = /^[ \t]+([a-zA-Z0-9][-a-zA-Z0-9_]*)(?=\s|$)/u;
