import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest


PLUGIN = Path(__file__).resolve().parent


class InstallerBackupTests(unittest.TestCase):
    def test_replacement_and_repeat_install_back_up_only_the_affected_files(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            config = root / "config with spaces" / "omarchy"
            plugin = config / "plugins" / "openclaw.desktop"
            neighbor = config / "plugins" / "other.widget" / "Panel.qml"
            plugin.mkdir(parents=True)
            neighbor.parent.mkdir()
            neighbor.write_bytes(b"other widget\n")
            old_manifest = b'{"id":"openclaw.desktop","version":"old"}\n'
            (plugin / "manifest.json").write_bytes(old_manifest)
            custom = plugin / "local" / "custom.qml"
            custom.parent.mkdir()
            custom_bytes = b"local customization\n"
            custom.write_bytes(custom_bytes)
            layout = config / "shell.json"
            old_layout = b'{"bar":["other.widget"]}\n'
            layout.write_bytes(old_layout)

            commands = root / "bin"
            commands.mkdir()
            tool = commands / "omarchy"
            tool.write_text(
                '#!/bin/sh\ncase "${0##*/}:$1:$2" in\n'
                '  omarchy:plugin:validate) test -f "$3/manifest.json" ;;\n'
                '  omarchy-shell:shell:rescanPlugins) exit 0 ;;\n'
                '  omarchy:plugin:enable) test "$3" = openclaw.desktop && '
                'printf "\\n" >> "$XDG_CONFIG_HOME/omarchy/shell.json" ;;\n'
                '  *) exit 1 ;;\nesac\n'
            )
            tool.chmod(0o755)
            (commands / "omarchy-shell").symlink_to(tool)
            (commands / "python3").symlink_to(sys.executable)
            gi = root / "gi"
            gi.mkdir()
            (gi / "__init__.py").touch()
            (gi / "repository.py").write_text("Gio = GLib = None\n")
            env = {
                "PATH": str(commands) + os.pathsep + os.defpath,
                "XDG_CONFIG_HOME": str(config.parent),
                "PYTHONPATH": str(root),
                "PYTHONDONTWRITEBYTECODE": "1",
            }

            def install():
                result = subprocess.run(
                    [str(PLUGIN / "install.sh")], cwd=root, env=env,
                    capture_output=True, text=True, timeout=10,
                )
                self.assertEqual(result.returncode, 0, result.stderr)

            install()
            backups = config / "backups"
            first, = backups.iterdir()
            self.assertEqual(
                (plugin / "manifest.json").read_bytes(), (PLUGIN / "manifest.json").read_bytes(),
            )
            self.assertEqual(layout.read_bytes(), old_layout + b"\n")

            install()
            retained = set(backups.iterdir())
            self.assertIn(first, retained)
            second, = retained - {first}
            self.assertEqual({p.name for p in first.iterdir()}, {"plugin", "shell.json"})
            self.assertEqual((first / "shell.json").read_bytes(), old_layout)
            saved_plugin = first / "plugin"
            saved_files = {
                entry.relative_to(saved_plugin).as_posix(): entry.read_bytes()
                for entry in saved_plugin.rglob("*") if entry.is_file()
            }
            self.assertEqual(
                saved_files, {"manifest.json": old_manifest, "local/custom.qml": custom_bytes},
            )
            self.assertEqual({p.name for p in second.iterdir()}, {"shell.json"})
            self.assertEqual((second / "shell.json").read_bytes(), old_layout + b"\n")
            self.assertEqual(layout.read_bytes(), old_layout + b"\n\n")
            self.assertEqual({p.name for p in neighbor.parent.iterdir()}, {"Panel.qml"})
            self.assertEqual(neighbor.read_bytes(), b"other widget\n")


if __name__ == "__main__":
    unittest.main()
