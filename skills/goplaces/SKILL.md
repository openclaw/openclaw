---
name: goplaces
description: "Query Google Places for text search, place details, resolve, reviews, or scriptable JSON via goplaces."
homepage: https://github.com/openclaw/goplaces
metadata:
  {
    "openclaw":
      {
        "emoji": "📍",
        "requires": { "bins": ["goplaces"], "env": ["GOOGLE_PLACES_API_KEY"] },
        "primaryEnv": "GOOGLE_PLACES_API_KEY",
        "install":
          [
            {
              "id": "brew",
              "kind": "brew",
              "formula": "openclaw/tap/goplaces",
              "bins": ["goplaces"],
              "label": "Install goplaces (brew)",
            },
            {
              "id": "go",
              "kind": "go",
              "module": "github.com/steipete/goplaces/cmd/goplaces@latest",
              "bins": ["goplaces"],
              "label": "Install goplaces (go)",
            },
          ],
      },
  }
---

# goplaces

Modern Google Places API (New) CLI. Human output by default, `--json` for scripts.

Install

- Homebrew: `brew install openclaw/tap/goplaces`
- Go, if Homebrew cannot add `openclaw/tap` and this host's policy allows building from source: `go install github.com/steipete/goplaces/cmd/goplaces@latest`, with Go's bin directory on the Gateway's `PATH`
- If Homebrew or Go is restricted on this host, ask its administrator to allow `openclaw/tap` or to install the `goplaces` binary.

Config

- `GOOGLE_PLACES_API_KEY` required.
- Optional: `GOOGLE_PLACES_BASE_URL` for testing/proxying.

Common commands

- Search: `goplaces search "coffee" --open-now --min-rating 4 --limit 5`
- Bias: `goplaces search "pizza" --lat 40.8 --lng -73.9 --radius-m 3000`
- Pagination: `goplaces search "pizza" --page-token "NEXT_PAGE_TOKEN"`
- Resolve: `goplaces resolve "Soho, London" --limit 5`
- Details: `goplaces details <place_id> --reviews`
- JSON: `goplaces search "sushi" --json`

Notes

- `--no-color` or `NO_COLOR` disables ANSI color.
- Price levels: 0..4 (free -> very expensive).
- Type filter sends only the first `--type` value (API accepts one).
