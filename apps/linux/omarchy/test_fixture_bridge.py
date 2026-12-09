import os
from pathlib import Path
import subprocess
import sys
import unittest
from unittest.mock import Mock, patch

import fixture_bridge


class FixtureLaunchTests(unittest.TestCase):
    def test_desktop_peer_lives_until_its_private_bus_worker_exits(self):
        address = 'unix:path=/fixture/session-bus'
        probe = (
            'import os, sys\n'
            'sys.exit(7 if os.environ.get("DBUS_SESSION_BUS_ADDRESS") == sys.argv[1] else 1)'
        )
        popen = subprocess.Popen
        bridge = Path(fixture_bridge.__file__).with_name('bridge.py')
        peer = Mock()

        def start_probe(argv, **options):
            desktop.assert_called_once_with('desktop')
            peer.quit.assert_not_called()
            self.assertEqual(argv, [sys.executable, str(bridge)])
            worker = popen([sys.executable, '-c', probe, address], **options)
            self.addCleanup(worker.wait)
            peer.quit.side_effect = lambda: self.assertEqual(worker.returncode, 7)
            return worker

        with (
            patch.dict(os.environ, {'DBUS_SESSION_BUS_ADDRESS': address}, clear=True),
            patch.object(sys, 'argv', ['fixture_bridge.py', 'launch', 'desktop']),
            patch.object(fixture_bridge, 'desktop', return_value=(object(), peer)) as desktop,
            patch.object(subprocess, 'Popen', side_effect=start_probe),
            self.assertRaises(SystemExit) as stopped,
        ):
            fixture_bridge.launch()
        self.assertEqual(stopped.exception.code, 7)
        peer.quit.assert_called_once_with()
