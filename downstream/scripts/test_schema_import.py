"""Offline contract tests; no network or candidate execution."""
import importlib.util
import unittest
from pathlib import Path
from unittest.mock import patch

spec = importlib.util.spec_from_file_location("schema_import", Path(__file__).with_name("schema_import.py"))
schema = importlib.util.module_from_spec(spec)
spec.loader.exec_module(schema)

LOG = """schema-reader-floor: agent SQLite simulation (15.010s).
::error title=schema-reader-floor::schema-reader-floor: this PR edits the schema classifier or this check (`a.ts`). These files decide whether a schema change keeps the old floor of every store, and whether an edit only makes them stricter cannot be decided cheaply, so these edits count as a possible floor raise. If the raise is intended, a maintainer lands this PR by hand.
schema-reader-floor: 1 finding(s) (17.5s).
"""


class Contract(unittest.TestCase):
    def verify(self, log=LOG, **updates):
        pin = dict(tag="a"*40, tree="b"*40, commit="c"*40, version="2", fingerprint="signed")
        with (patch.object(schema, "version", side_effect=["1", "2"]),
              patch.object(schema, "guards", return_value=["a.ts"]),
              patch.object(schema, "fingerprint", return_value="signed"),
              patch.object(schema, "git", return_value=b"a.ts\0")):
            schema.verify("base", "head", pin | updates, log)

    def test_exact(self):
        self.verify(schema.PENDING + "\n" + LOG)

    def test_other_diagnostics(self):
        for log in (LOG + "floor raised\n", LOG.split("\n", 1)[1], LOG.replace("1 finding", "2 finding"),
                    LOG.replace("a.ts", "other.ts"), LOG.replace("this PR edits", "floor raised")):
            with self.subTest(log=log), self.assertRaises(ValueError):
                self.verify(log)

    def test_identity(self):
        for change in (dict(fingerprint="other"), dict(version="1"), dict(tag="")):
            with self.subTest(change=change), self.assertRaises(ValueError):
                self.verify(**change)

    def test_launcher_and_pin(self):
        def digest(launcher, pin):
            rows = b"100644 blob " + launcher + b"\tscripts/tsx.mjs\0"
            rows += b"100644 blob " + pin + b"\tdownstream/schema-import.json\0"
            with patch.object(schema, "git", return_value=rows):
                return schema.candidate_digest("head")
        self.assertEqual(digest(b"a", b"1"), digest(b"a", b"2"))
        self.assertNotEqual(digest(b"a", b"1"), digest(b"b", b"1"))

    def test_modes_and_missing_files(self):
        def digest(row):
            with patch.object(schema, "git", return_value=row):
                return schema.fingerprint("tree", ["a.ts"])
        row = b"100644 blob " + b"a"*40 + b"\ta.ts\0"
        self.assertNotEqual(digest(row), digest(row.replace(b"100644", b"100755")))
        for bad in (row.replace(b"100644", b"120000"), row.replace(b"a.ts", b"b.ts")):
            with self.assertRaises(ValueError):
                digest(bad)


if __name__ == "__main__":
    unittest.main()
