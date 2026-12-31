# Active transcript facts proof

The original experiment measured the schema 40 to 41 migration, hydration reads,
append writes and rollback. To replay the landed change, use an isolated checkout
of `b6ed90743ed748dac21dbc2b937e02ca6e7ab302` with
`BASE=f231ad6693d808e8da6008ca2643058072ebbb3a`. Follow the
[runbook at that revision](https://github.com/openclaw/openclaw/blob/b6ed90743ed748dac21dbc2b937e02ca6e7ab302/scripts/perf/transcript-active-facts.md)
for fixture generation, VFS setup, controls and rollback.

The [original results](https://github.com/openclaw/openclaw/pull/193682) identify
the builds used for the 70 GB measurement. That fixture had 156 historical
markers. The corrected generator produces 155 at the same active-event count.
