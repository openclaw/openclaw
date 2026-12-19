# Voice Wake recovery fixture

`VoiceWakeInputRecoveryTests` runs this fixture in the native macOS test suite.
The fixture compiles the production Voice Wake runtime, capture owner, and
Core Audio observer in an executable with scripted Apple API responses.
It needs no microphone, permissions, settings, or Gateway.

From the repository root, run the focused test with
`bash apps/macos/Tests/Fixtures/VoiceWakeRecovery/run.sh`.
Pass a Git revision to exercise that revision's production sources with the
same fixture. On a revision without startup recovery, the enabled scenario
fails after production capture reports missing input and never subscribes.

On the fix, a default-input notification starts capture once and both listeners
detach. Disabling Voice Wake or pausing for push-to-talk detaches the listeners
and prevents a stale notification from starting capture.
