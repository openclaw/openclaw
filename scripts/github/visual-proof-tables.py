"""Check media placement in GitHub's rendered PR body. Never load linked assets."""

import sys
from html.parser import HTMLParser


class ProofLayout(HTMLParser):
    def __init__(self):
        super().__init__()
        self.cells = 0
        self.tables = 0
        self.unplaced = 0

    def handle_starttag(self, tag, attrs):
        if tag == "table":
            self.tables += 1
        elif tag in ("td", "th"):
            self.cells += 1
        elif tag in ("img", "video") and not (self.tables and self.cells):
            # Status badges and GitHub emoji are not visual proof. External images
            # may have a camo proxy URL in src and the original in data-canonical-src.
            attributes = dict(attrs)
            if tag == "img":
                src = attributes.get("data-canonical-src") or attributes.get("src") or ""
                if ("emoji" in (attributes.get("class") or "").split()
                        or src.startswith("https://img.shields.io/")
                        or src.partition("?")[0].endswith("/badge.svg")):
                    return
            self.unplaced += 1

    def handle_endtag(self, tag):
        if tag == "table":
            self.tables = max(0, self.tables - 1)
        elif tag in ("td", "th"):
            self.cells = max(0, self.cells - 1)


if __name__ == "__main__":
    layout = ProofLayout()
    layout.feed(sys.stdin.read())
    layout.close()
    if layout.unplaced:
        sys.exit(
            f"::error title=Visual proof layout::{layout.unplaced} embedded image(s) or "
            "video(s) outside a table. Put Before and After in adjacent cells, one row "
            "per scenario. For a single capture, use a Scenario | Evidence table."
        )
