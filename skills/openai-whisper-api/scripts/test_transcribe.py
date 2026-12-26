import os
import subprocess
import tempfile
from pathlib import Path
from unittest import TestCase


class TestTranscribe(TestCase):
    def test_output_cannot_replace_the_recording(self):
        script = Path(__file__).with_name("transcribe.sh")
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            audio = root / "voice.wav"
            audio.write_bytes(b"original")
            alias = root / "transcript.txt"
            os.link(audio, alias)
            curl = root / "curl"
            curl.write_text("#!/bin/sh\ntouch requested\n")
            curl.chmod(0o755)

            for output in (audio, alias):
                with self.subTest(output=output):
                    result = subprocess.run(
                        ["bash", script.resolve(), audio, "--json", "--out", output],
                        cwd=root,
                        env={"PATH": f"{root}:{os.defpath}", "OPENAI_API_KEY": "test"},
                        capture_output=True,
                        text=True,
                    )
                    self.assertNotEqual(result.returncode, 0)
                    self.assertIn("input audio", result.stderr)
                    self.assertFalse((root / "requested").exists())
                    self.assertEqual(audio.read_bytes(), b"original")
