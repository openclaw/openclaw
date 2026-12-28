"""Exercise fresh install, refresh and failed upgrades in a private Omarchy layout."""
import os
from pathlib import Path
import subprocess
import tempfile
import unittest

ROOT = Path(__file__).resolve().parent


class InstallContract(unittest.TestCase):
    def test_install_upgrade_and_failed_staging(self):
        with tempfile.TemporaryDirectory(prefix='openclaw-panel-install-') as temp:
            home = Path(temp)
            commands = home / 'commands'
            commands.mkdir()
            self.write_cli(commands / 'omarchy', """
if [ "$1 $2" = "plugin validate" ]; then
  [ -f "$3/manifest.json" ] && [ -f "$3/Panel.qml" ] || exit 3
  if [ -x "$3/openclaw-panel" ] && [ -e "$HOME/reject-candidate" ]; then exit 4; fi
  if [ -n "${OMARCHY_TEST_VALIDATOR:-}" ]; then exec "$OMARCHY_TEST_VALIDATOR" "$3"; fi
elif [ "$1 $2 $3" = 'plugin enable openclaw.desktop' ]; then
  [ ! -e "$HOME/reject-enable" ] || exit 5
else exit 6
fi
""")
            self.write_cli(commands / 'omarchy-shell', 'test "$*" = "shell rescanPlugins"')
            env = {'HOME': temp, 'XDG_CONFIG_HOME': str(home / 'config'),
                   'PATH': str(commands) + ':/usr/bin:/bin'}
            if os.environ.get('OMARCHY_TEST_VALIDATOR'):
                env['OMARCHY_TEST_VALIDATOR'] = os.environ['OMARCHY_TEST_VALIDATOR']
            folder = home / 'config/omarchy'
            folder.mkdir(parents=True)
            layout = folder / 'shell.json'
            layout.write_text('{"operatorPlacement":"left"}\n')
            plugin = folder / 'plugins/openclaw.desktop'
            installed = plugin / 'openclaw-panel'

            def install(expected):
                result = subprocess.run([str(ROOT / 'install.sh')], env=env, capture_output=True, text=True)
                self.assertEqual(result.returncode == 0, expected, result.stderr)
                self.assertEqual(layout.read_text(), '{"operatorPlacement":"left"}\n')
                self.assertEqual(list(folder.glob('.openclaw-panel.*')), [])

            install(True)
            self.assertTrue(os.access(installed, os.X_OK))
            self.assertNotIn('python', (plugin / 'Service.qml').read_text().lower())
            binary = installed.read_bytes()
            inode = installed.stat().st_ino
            install(True)
            self.assertEqual(installed.stat().st_ino, inode)

            prior = b'previous installed worker\n'
            (plugin / 'bridge.py').write_bytes(prior)
            (plugin / 'local-note').write_text('retain')
            (plugin / 'Service.qml').write_text('previous service')
            old_inode = plugin.stat().st_ino
            self.write_cli(commands / 'c++', 'exit 2')
            install(False)
            (commands / 'c++').unlink()
            (home / 'reject-candidate').touch()
            install(False)
            (home / 'reject-candidate').unlink()
            (home / 'reject-enable').touch()
            install(False)
            (home / 'reject-enable').unlink()
            self.assertEqual(plugin.stat().st_ino, old_inode)
            self.assertEqual((plugin / 'bridge.py').read_bytes(), prior)
            self.assertEqual((plugin / 'Service.qml').read_text(), 'previous service')

            install(True)
            self.assertEqual(installed.read_bytes(), binary)
            self.assertFalse((plugin / 'bridge.py').exists())
            self.assertEqual((plugin / 'local-note').read_text(), 'retain')
            self.assertIn(prior, [f.read_bytes() for f in (folder / 'backups').glob('*/plugin/bridge.py')])

    @staticmethod
    def write_cli(path, body):
        path.write_text('#!/bin/sh\n' + body + '\n')
        path.chmod(0o755)
