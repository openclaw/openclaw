"""Exercise argument errors through the transcription shell entry point."""

import os
import subprocess
from pathlib import Path
from unittest import TestCase, main

SCRIPT = Path(__file__).with_name("transcribe.sh")


class TestTranscribeArguments(TestCase):
    def test_missing_option_values_name_the_option(self):
        env = os.environ.copy()
        env.pop("OPENAI_API_KEY", None)
        for option in ("--model", "--out", "--language", "--prompt"):
            for trailing in ([], ["--json"]):
                with self.subTest(option=option, trailing=trailing):
                    result = subprocess.run(
                        ["bash", str(SCRIPT), "unused.wav", option, *trailing],
                        env=env,
                        capture_output=True,
                        text=True,
                        timeout=5,
                    )
                    self.assertEqual(result.returncode, 2)
                    self.assertIn(f"Pass a value for {option}.", result.stderr)


if __name__ == "__main__":
    main()
