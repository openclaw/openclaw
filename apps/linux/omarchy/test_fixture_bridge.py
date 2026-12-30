import os
import subprocess
import sys
import unittest
from unittest.mock import Mock, patch
from weakref import WeakValueDictionary

import fixture_bridge


class FixtureLaunchTests(unittest.TestCase):
    def test_desktop_peer_lives_until_its_private_bus_worker_exits(self):
        address = 'unix:path=/fixture/session-bus'
        executable = '/bin/sh'
        popen = subprocess.Popen
        peer = Mock()
        connections = WeakValueDictionary()

        def open_desktop(mode):
            self.assertEqual(mode, 'desktop')
            self.assertEqual(os.environ.get('DBUS_SESSION_BUS_ADDRESS'), address)
            connection = Mock()
            connections[mode] = connection
            return connection, peer

        def start_probe(argv, **options):
            self.assertIn('desktop', connections)
            peer.quit.assert_not_called()
            self.assertEqual(argv, [executable])
            worker = popen(argv, stdin=subprocess.PIPE, text=True, **options)
            worker.stdin.write(f'[ "$DBUS_SESSION_BUS_ADDRESS" = "{address}" ] || exit 1\nexit 7\n')
            worker.stdin.close()
            wait = worker.wait
            self.addCleanup(wait)

            def wait_for_exit():
                status = wait()
                self.assertIn('desktop', connections)
                return status

            worker.wait = wait_for_exit
            peer.quit.side_effect = lambda: self.assertEqual(worker.returncode, 7)
            return worker

        with (
            patch.dict(os.environ, {'DBUS_SESSION_BUS_ADDRESS': address}, clear=True),
            patch.object(sys, 'argv', ['fixture_bridge.py', 'launch', 'desktop', executable]),
            patch.object(fixture_bridge, 'desktop', side_effect=open_desktop) as desktop,
            patch.object(subprocess, 'Popen', side_effect=start_probe),
            self.assertRaises(SystemExit) as stopped,
        ):
            fixture_bridge.launch()
        desktop.assert_called_once_with('desktop')
        self.assertEqual(stopped.exception.code, 7)
        peer.quit.assert_called_once_with()
