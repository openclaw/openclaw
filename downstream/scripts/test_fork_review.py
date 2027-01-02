"""Exercise the read-only review boundary with real Git objects and synthetic API data."""
import importlib.util
import os
from pathlib import Path
import subprocess
import tempfile
import unittest
from unittest.mock import patch

spec = importlib.util.spec_from_file_location("fork_review", Path(__file__).with_name("fork-review.py"))
review = importlib.util.module_from_spec(spec)
spec.loader.exec_module(review)


def git(*args, data=None):
    return subprocess.check_output(["git", *args], input=data).decode().strip()


class ForkReviewTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        helper = Path("scripts/lib/release-version.mjs").read_bytes()
        checker = Path(review.__file__).read_bytes()
        tmp = tempfile.TemporaryDirectory()
        cls.addClassCleanup(tmp.cleanup)
        cls.addClassCleanup(os.chdir, Path.cwd())
        os.chdir(tmp.name)
        env = patch.dict(os.environ, {
            "PATH": os.environ["PATH"], "HOME": tmp.name, "GIT_CONFIG_NOSYSTEM": "1",
            "GIT_AUTHOR_NAME": "Fixture", "GIT_AUTHOR_EMAIL": "test@example.invalid",
            "GIT_COMMITTER_NAME": "Fixture", "GIT_COMMITTER_EMAIL": "test@example.invalid",
        }, clear=True)
        env.start()
        cls.addClassCleanup(env.stop)
        git("init", "-q", "-b", "main", "--object-format=sha1")
        Path("scripts/lib").mkdir(parents=True)
        Path("scripts/lib/release-version.mjs").write_bytes(helper)
        Path("downstream/scripts").mkdir(parents=True)
        Path("downstream/scripts/fork-review.py").write_bytes(checker)
        Path("downstream/fork-review.md").write_text("synthetic base policy")
        Path(".github").mkdir()
        Path(".github/CODEOWNERS").write_text(
            "/policy/ @openclaw/openclaw-secops\n/release-*.md @openclaw/release-managers-openclaw\n")
        Path("policy").mkdir()
        Path("policy/old").write_text("same")
        Path("package.json").write_text('{"version":"2026.5.4"}')
        Path("retained").write_text("fork")
        git("add", ".")
        git("commit", "-qm", "base")
        cls.base = git("rev-parse", "HEAD")
        Path("policy/old").rename("release-new.md")
        Path("retained").write_text("official")
        Path("script").write_text("text")
        git("add", "-A")
        git("commit", "-qm", "upstream")
        cls.up = git("rev-parse", "HEAD")
        cls.name = "v2026.5.4"
        git("tag", "-a", cls.name, "-m", "synthetic")
        cls.tag = git("rev-parse", cls.name)
        git("restore", "--source", cls.base, "--", "retained")
        Path("policy/new\nname").write_text("local")
        git("add", "-A")
        git("update-index", "--chmod=+x", "script")
        blob = git("hash-object", "-w", "--stdin", data=b"x")
        git("update-index", "--index-info", data="".join(
            f"100644 {blob}\tbulk/{n}\n" for n in range(3001)).encode())
        git("commit", "-qm", "fork")
        cls.head = git("rev-parse", "HEAD")
        git("restore", "--source=HEAD", "--worktree", "--", "bulk", "script")
        git("switch", "-q", "--detach", cls.base)

    def setUp(self):
        fork, up = review.FORK, review.UPSTREAM
        self.pr = dict(number=7, state="open", changed_files=3004, user=dict(id=101),
                       base=dict(repo=dict(id=1304656643, full_name=fork, fork=True,
                                           owner=dict(type="User", login="AshleyHollis", id=6480970)),
                                 ref="main", sha=self.base),
                       head=dict(sha=self.head, repo=dict(id=1304656643)))
        self.ref = dict(ref="refs/tags/" + self.name, object=dict(type="tag", sha=self.tag))
        self.signed = dict(sha=self.tag, tag=self.name, verification=dict(verified=True, reason="valid"),
                           object=dict(type="commit", sha=self.up))
        self.target = dict(sha=self.up, verification=dict(verified=True, reason="valid"),
                           tree=dict(sha=git("rev-parse", self.up + "^{tree}")))
        self.current = dict(ref="refs/heads/main", object=dict(type="commit", sha=self.base))
        self.api = {
            (fork, "pulls/7"): self.pr, (fork, "git/ref/heads/main"): self.current,
            (up, ""): dict(id=1103012935),
            (up, "releases/tags/" + self.name): dict(id=8, tag_name=self.name, draft=False, prerelease=False),
            (up, "git/ref/tags/" + self.name): self.ref, (up, "git/tags/" + self.tag): self.signed,
            (up, "git/commits/" + self.up): self.target,
        }
        mock = patch.object(review, "api", lambda repo, path: self.api[repo, path])
        mock.start()
        self.addCleanup(mock.stop)

    def prepare(self, scope=None):
        return review.prepare(7, self.head, self.name, self.tag, scope)

    def test_complete_diff_and_scope_not_approval(self):
        report = self.prepare()
        data = report["comparison"]
        self.assertEqual(data["pathCount"], 3005)
        self.assertEqual(data["signedRegularMatches"], 1)
        self.assertIn("bulk/3000", data["inspectDirectly"])
        self.assertIn("policy/old", data["inspectDirectly"])
        self.assertIn("script", data["inspectDirectly"])
        self.assertEqual([x[0] for x in data["retainedDelta"]], ["retained"])
        self.assertEqual(data["baseOwners"], {
            "policy/new\nname": "@openclaw/openclaw-secops",
            "policy/old": "@openclaw/openclaw-secops",
            "release-new.md": "@openclaw/release-managers-openclaw",
        })
        self.assertIs(self.prepare(report["scope"])["approval"], False)
        with self.assertRaisesRegex(ValueError, "scope changed"):
            review.prepare(7, self.head, reviewed_scope=report["scope"])

    def test_signed_release_workflow_pattern_stays_scoped(self):
        owner = "@openclaw/release-managers-openclaw"
        security = "@openclaw/openclaw-secops"

        def rules(source):
            blob = git("hash-object", "-w", "--stdin", data=source.encode())
            return review.owner_rules({review.OWNERS: f"100644:{blob}"})

        pattern = "/.github/workflows/*release*.yml"
        accepted = rules(f"{pattern} {owner}\n/.github/workflows/codeql*.yml {security}\n")
        names = ["release.yml", "full-release-validation.yml", "codeql-release.yml",
                 "release.yaml", "nested/release.yml", "build.yml"]
        paths = [".github/workflows/" + name for name in names]
        self.assertEqual(review.matches(accepted, paths), {
            paths[0]: owner, paths[1]: owner, paths[2]: security,
        })
        for rule in (f"/.github/workflows/**.yml {owner}", f"/other/*release*.yml {owner}",
                     f"{pattern} @openclaw/other"):
            with self.subTest(rule=rule), self.assertRaisesRegex(ValueError, "unsupported owner rule"):
                rules(rule)

    def test_ordinary_review_has_no_import_credit(self):
        ordinary = review.prepare(7, self.head)
        self.assertIsNone(ordinary["comparison"]["release"])
        self.assertEqual(ordinary["comparison"]["identity"]["owner"], 6480970)
        self.assertNotIn("signedRegularMatches", ordinary["comparison"])
        self.assertIs(ordinary["approval"], False)

    def test_rejects_detached_or_missing_fork_status(self):
        repo = self.pr["base"]["repo"]
        for status in (False, None):
            with self.subTest(fork=status), patch.dict(repo):
                if status is None:
                    del repo["fork"]
                else:
                    repo["fork"] = status
                with self.assertRaisesRegex(ValueError, "fork status"):
                    review.prepare(7, self.head)

    def test_refuses_wrong_signer_evidence_or_repository(self):
        for obj, key, bad, expected in [
            (self.signed["verification"], "verified", False, "signature"),
            (self.target["verification"], "reason", "unknown_key", "signature"),
            (self.ref["object"], "sha", self.base, "upstream tag moved"),
            (self.target["tree"], "sha", self.base, "tree differs"),
            (self.pr["base"]["repo"], "id", 17, "unexpected target"),
            (self.pr["base"]["repo"], "owner", None, "fork owner"),
            (self.pr["base"]["repo"]["owner"], "id", 101, "fork owner"),
            (self.pr["base"]["repo"]["owner"], "type", "Organization", "fork owner"),
            (self.pr["base"]["repo"]["owner"], "login", "SomeoneElse", "fork owner"),
            (self.pr["head"], "sha", self.up, "PR head changed"),
            (self.pr, "changed_files", 3000, "changed-file count"),
            (self.current["object"], "sha", self.head, "main changed"),
        ]:
            with self.subTest(expected=expected), patch.dict(obj, {key: bad}):
                with self.assertRaisesRegex(ValueError, expected):
                    self.prepare()

    def test_does_not_downgrade_an_empty_release_or_accept_a_stale_checker(self):
        with self.assertRaisesRegex(ValueError, "pins"):
            review.prepare(7, self.head, "", "")
        with patch.object(review, "__file__", str(Path("package.json").resolve())):
            with self.assertRaisesRegex(ValueError, "checker differs"):
                self.prepare()
            preview = review.prepare(7, self.head, preview=True)
            self.assertEqual(preview["comparison"]["identity"]["mode"], "preview")
            with self.assertRaisesRegex(ValueError, "preview"):
                review.prepare(7, self.head, reviewed_scope=preview["scope"], preview=True)

    def test_retained_file_is_protected_by_original_rule_even_if_upstream_drops_it(self):
        source = git("rev-parse", self.base + "^{tree}")
        initial = dict(baseTree=source, headTree=git("rev-parse", self.head + "^{tree}"),
                       githubFiles=3004)
        git("read-tree", self.up)
        replacement = git("hash-object", "-w", "--stdin",
                          data=b"/other @openclaw/openclaw-secops\n")
        git("update-index", "--add", "--cacheinfo", f"100644,{replacement},.github/CODEOWNERS")
        git("update-index", "--force-remove", "policy/old", "release-new.md")
        git("update-index", "--add", "--cacheinfo", f"100644,{replacement},policy/incoming")
        tree = git("write-tree")
        git("read-tree", self.base)
        result = review.inventory(initial, dict(tree=tree, name=self.name, commit=self.up))
        self.assertEqual(result["retainedBaseOwners"]["policy/incoming"], "@openclaw/openclaw-secops")
        self.assertNotIn("policy/incoming", result["releaseOwners"])

    def test_version_train_and_same_source_correction(self):
        stable = review.version_identity("v2026.5.4-1", ["2026.5.4-1", "2026.5.4"])
        self.assertEqual(stable, {"train": "stable", "baseTag": "v2026.5.4"})
        self.assertEqual(review.version_identity("v2026.5.33", ["2026.5.33"])["train"],
                         "extended-stable")
        for version in ("2026.05.4", "2026.5.33-1", "2026.13.4", "2026.5.0", "2026.5.4-beta.1"):
            with self.subTest(version=version), self.assertRaisesRegex(ValueError, "release identity"):
                review.version_identity("v" + version, [version])
        self.assertEqual(review.correction_base(self.name, self.up), self.tag)
        with self.assertRaisesRegex(ValueError, "same commit"):
            review.correction_base(self.name, self.head)

    def test_partial_clone_missing_changed_blob(self):
        git("read-tree", self.base)
        git("update-index", "--add", "--cacheinfo", f"100644,{'e' * 40},absent")
        tree = git("write-tree", "--missing-ok")
        git("read-tree", self.base)
        head = git("commit-tree", tree, "-p", self.base, "-m", "missing blob")
        with patch.dict(self.pr, changed_files=1), patch.dict(self.pr["head"], sha=head):
            with self.assertRaisesRegex(ValueError, "missing review blob"):
                review.prepare(7, head)

    def test_stale_review_and_missing_objects_do_not_produce_a_result(self):
        with self.assertRaisesRegex(ValueError, "scope changed"):
            self.prepare("a" * 64)
        with patch.dict(self.pr["head"], sha="f" * 40):
            with self.assertRaises(subprocess.CalledProcessError):
                review.prepare(7, "f" * 40)


if __name__ == "__main__":
    unittest.main()
