# Agents API package

- Use the official OpenAI `openai` npm SDK for every Agents API operation it
  supports.
- Raw HTTP only when the official SDK cannot express the required operation.
  Document that specific SDK gap in the [package README](README.md).
- Follow the [source-comment rule](../../AGENTS.md#runtime-and-code-safeguards) in the adapter and its tests.
