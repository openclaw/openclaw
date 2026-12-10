# Query windows and complete output

For “updated within the last three months”, add `--months 3`. This means the
latest eligible public release was uploaded within three calendar months of
now, measured in UTC (month ends are clamped). Listing edits and rescans do not
count as updates. The stored release date is its creation/upload time; public
approval can happen later. `--since 2026-07-16T12:00:00Z` accepts an explicit cutoff.
Report the exact inclusive cutoff from `releaseWindow`, not a guessed date.
Public consumers and coverage use the same window on every page. Bundled
source has no comparable upload date: report it separately, unfiltered, even
for a recent-release question. The combined count is the union of that public
release window and current bundled source, not a count of recent releases.

The helper follows all usage and coverage pages, including empty intermediate
pages. Counts and coverage include every result; `items`, `gaps`, and `warnings`
contain bounded examples with omitted counts in `output.omitted`. For an investigation needing
every consumer or gap, save `--full` output to a file and read it in sections:

```sh
node {baseDir}/scripts/query.mjs 'api-member:api.registerTool' \
  --bundled /tmp/openclaw-bundled-sdk-usage.json --full > sdk-usage.json
```

`--help` documents local endpoint and traversal limits.
