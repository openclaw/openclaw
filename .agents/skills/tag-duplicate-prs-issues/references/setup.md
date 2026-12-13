# Duplicate-triage tool setup

### Install the CLIs

Use the reviewed pin unless the maintainer explicitly requests unreleased local testing:

```bash
GOBIN="$HOME/.local/bin" go install github.com/dutifuldev/prtags/cmd/prtags@v0.1.2
```

`prtags` is third-party. The Go proxy resolves the pin and the checksum database verifies it. `GOBIN` preserves the `$HOME/.local/bin` install path. Never pipe a remote installer into a shell or install a branch. Review version changes here, not mid-task.

### Authenticate prtags

`prtags` should be logged in with the maintainer's own GitHub account through OAuth device flow.
Do not use a shared maintainer token for interactive triage.

```bash
prtags auth login
prtags auth status
```

Verify the locally stored writer is the maintainer.
