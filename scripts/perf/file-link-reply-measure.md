# File links in streamed Gateway replies

[vinny4820's workload](https://github.com/openclaw/openclaw/pull/233301#pullrequestreview-6513686025)
compares two trusted, already built checkouts. Build each revision with
`pnpm build` and use the same Node version on both. Run serially from the
checkout containing this script. Choose a new output directory for each
command and three consecutive free loopback ports starting at the given port.

```sh
S=scripts/perf/file-link-reply-measure.mjs
base=../base
pr=.
node "$S" "$base" "$pr" out/time time 5 2 43010 citations,attachment,plain
node "$S" "$base" "$pr" out/after time 5 2 43010 citations,linkFirst
node "$S" "$base" "$pr" out/first time 5 4 43010 linkFirst
node "$S" "$base" "$pr" out/plain time 5 8 43010 plain
node "$S" "$base" "$pr" out/count count 2 1 43010 citations,linkFirst,attachment,plain
node "$S" "$base" "$pr" out/profile profile 1 1 43010 citations,linkFirst,attachment,plain
```

Each round starts a fresh baseline Gateway, then a fresh candidate. The
first listed case runs cold. A fixed attachment warmup follows, then the
selected cases in order for the requested number of warm passes. Each
`chat.send` uses a fresh session. A loopback server streams a synthetic
reply in 24-character chunks, waiting 2 ms between chunks.

- `citations` has 150 rows of inline file links. `plain` has no links.
- `attachment` delivers a short reply with a standalone report link.
  `linkFirst` puts that link above the citation table. Run it both alone and
  after citations to check the effect of earlier turns. Its cost depends on
  where the 24-character chunks cut the table: a chunk ending right after a
  `[` makes later chunks parse the whole reply again, about 860 scans instead
  of about 20 on either build. The script pads the report path so that the
  temp folder does not change the cuts, and measures the cheap variant.
- Other cases are `citationsLive` (live deltas), `mixed` (report last),
  `citations25k` and `citations70k` (one warm pass each). Omitting the list
  selects all cases except the 70 KB count run, which can time out.

Readiness has a 120-second deadline. Connection, health checks, probe
requests and chat requests each have 60 seconds. The final event has
180 seconds after send. Failures identify the build, round, case and phase.

Compare cold and warm separately. The summary gives median, p95 and range
for main-thread CPU, longest event-loop delay, time from the last model byte
to the final event, and slowest health check, all in milliseconds. It also
reports host load. To reread timings, run
`node "$S" "$base" "$pr" out/time summary`.

Keep instrumentation separate from timings. Count mode uses V8 precise
coverage. Profile mode captures the cold turn and one warmed turn per
selected case after an extra warmup, regardless of the warm-pass argument.
The profile files contain inclusive sampled milliseconds for the three
named functions. Nested times overlap. Per-turn JSON lines include output
checks. A mismatch adds a report with lengths, hashes and the first differing
UTF-16 offset, plus attachment counts. The script retains no raw profiles,
Gateway logs or message bodies.

Require matching final and stored text and the expected stored attachments.
The summary also lists the attachments in the final event. They must be the
same on both builds. That event currently carries no local attachment. The
attachment must arrive live, as `mediaUrls` on an `agent` assistant event,
and be in the history.
Look for zero Markdown scans on citations, unchanged scan counts on the
standalone attachment, and lower warm citation median CPU and last-byte
latency. Flag any median or p95 more than 20% worse, including controls.
