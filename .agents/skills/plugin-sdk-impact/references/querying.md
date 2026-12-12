# Query windows and complete output

`--months 3` selects the latest eligible public release uploaded within three calendar months (UTC, month ends clamped). Use upload time, not approval, listing edits or rescans. For an explicit cutoff use `--since 2026-07-16T12:00:00Z`. Report the inclusive `releaseWindow` cutoff. Apply it to every public usage and coverage page. Report current bundled source separately, unfiltered. The union is not a recent-release count.

The helper follows all usage and coverage pages, including empty intermediate
pages. Counts and coverage include every result; `items`, `gaps`, and `warnings`
contain bounded examples with omitted counts in `output.omitted`. For an investigation needing
every consumer or gap, save `--full` output to a file and read it in sections:

```sh
node {baseDir}/scripts/query.mjs 'api-member:api.registerTool' \
  --bundled /tmp/openclaw-bundled-sdk-usage.json --full > sdk-usage.json
```

`--help` documents local endpoint and traversal limits.
