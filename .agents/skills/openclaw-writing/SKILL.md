---
name: openclaw-writing
license: MIT
metadata:
  source: "https://github.com/vincentkoc/dotskills"
description: "Write or edit OpenClaw UI copy, system messages, notifications, channel and CLI messages, slash command replies, tool error text, server errors that reach a reader, docs pages, or agent instruction files."
---

# Writing for OpenClaw

Write like a calm colleague: what happened, what it means for you, what you can do now. “Couldn’t save this setting. Try again.” In reviews, give the location, problem, and proposed rewrite within edit authority.

## Steps

1. **Place the reader.** Name the reader, surface, task, and available controls or chat commands.
2. **Read every matching reference.**

   | Kind of text                                       | Reference                                                       |
   | -------------------------------------------------- | --------------------------------------------------------------- |
   | UI, CLI/TUI, channel, or slash command copy        | [Product text](references/product-text.md)                      |
   | System messages and notifications                  | [Product text](references/product-text.md), system messages     |
   | Error or failure, including tool and server errors | [Error messages](references/error-messages.md) and product text |
   | Docs page                                          | [Docs pages](references/docs-pages.md)                          |
   | Agent instructions, skill, or review prompt        | [Agent instruction files](references/agent-instructions.md)     |
   | Every reader-facing sentence                       | [Sentence rules](references/sentences.md)                       |

3. **Verify facts.** Trace producer to consumer. Support each cause, name, work status, and recovery action with evidence. Leave unknowns unknown.
4. **Choose terms.** Query only relevant [GLOSSARY.md](../../../GLOSSARY.md) entries, including words being replaced. From the repo root: `node .agents/skills/openclaw-writing/scripts/glossary.mjs lookup "checkout" "owner"`. Read the meanings and find two relevant [examples](references/examples.md).

   When replacing a confusing product term, add a row for a missing concept or list a competing name under “Avoid for this meaning” in the same PR. Scope it to that meaning. Ordinary review suffices for anyone on the team. Skip covered distinctions and sentence-only rewrites.

5. **Draft.** Lead with the needed fact. Apply the error reference for cause-specific copy, details, actions, and links.
6. **Check every sentence.** Resolve punctuation and meaning-specific glossary findings, including competing terms. Preserve literal quotations and label proposed revisions.
7. **Prove the state.** Follow [error, empty, and loading proof](../openclaw-pr-maintainer/references/media.md#error-empty-and-loading-states). Inspect each added or changed state in the real product, including each channel link form in real channels. Report missing proof or unverified destinations. Proposed copy is not shipped behavior.
