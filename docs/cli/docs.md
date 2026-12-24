---
summary: "CLI reference for `openclaw docs` (search the live docs index)"
read_when:
  - You want to search the live OpenClaw docs from the terminal
  - You need to know which hosted search API the docs CLI calls
title: "Docs"
---

# `openclaw docs`

Search the OpenClaw docs from the terminal.

```bash
openclaw docs browser existing-session
openclaw docs browser existing-session --json
openclaw docs plugin --limit 5
openclaw docs gateway token secretref
```

| Argument/option   | Description                                                  |
| ----------------- | ------------------------------------------------------------ |
| `[query...]`      | Search words. Without them, the command prints the docs URL. |
| `--json`          | Print one JSON object with `query` and `results`.            |
| `--limit <count>` | Show at most this many results. Default: all.                |

Your query is sent to `https://docs.openclaw.ai/api/search`, with a 30 second timeout. When you pipe the output, results are printed as a Markdown list.

The command exits `0` when the search works, even without results, and `1` when it fails. With `--json`, failures use the [CLI JSON failure envelope](/cli#json-failures).

## Related

- [CLI reference](/cli)
- [Live docs](https://docs.openclaw.ai)
