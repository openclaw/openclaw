import subprocess
import unittest
from pathlib import Path


class GitHubWaiterTest(unittest.TestCase):
    def test_consecutive_failed_polls(self):
        skill = Path(__file__).resolve().parents[2] / "skills/github/SKILL.md"
        section = skill.read_text().split("### Wait for CI")[1]
        waiter = section.split("```bash")[1].split("```")[0]
        fixture = """
git() { echo tip; }
gh() {
  case "${steps:n:1}" in
    x) return 1 ;;
    e) return 0 ;;
    m) echo old; return ;;
  esac
  if [ "$1" = pr ]; then echo tip
  elif [ "$2" = --paginate ]; then
    if [ "${steps:n:1}" = a ]; then return 1; fi
    echo 'completed success test'
  fi
}
sleep() { [ "$n" -lt 10 ] || exit 99; }
"""
        for steps, expected in [("xxxxx", 2), ("eeeee", 2), ("xaxax", 2), ("xxxmxxxxp", 0)]:
            with self.subTest(steps=steps):
                result = subprocess.run(
                    ["bash", "-c", "steps=" + steps + "\n" + fixture + waiter],
                    capture_output=True,
                    text=True,
                    timeout=5,
                )
                self.assertEqual(result.returncode, expected, result.stderr)
                self.assertIn("API-ERROR" if expected else "PASS", result.stdout)


if __name__ == "__main__":
    unittest.main()
