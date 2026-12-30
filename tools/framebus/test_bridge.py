"""Run with python3 -B test_bridge.py on Linux. No real Android input is sent."""

import os
from pathlib import Path
import socket
import sys
import tempfile
import threading
import unittest

from bridge import endpoint, relay


@unittest.skipUnless(sys.platform == "linux", "requires Linux Unix sockets")
class RelayTests(unittest.TestCase):
    def test_fd_stays_attached_to_marker_after_header(self):
        a, b = socket.socketpair()
        c, d = socket.socketpair()
        with a, b, c, d, open(os.devnull, "rb") as file:
            a.settimeout(2)
            d.settimeout(2)
            worker = threading.Thread(target=relay, args=(b, c, True), daemon=True)
            worker.start()
            a.sendall(b"\x04")
            self.assertEqual(d.recv(1), b"\x04")
            header = b"H" * 56
            socket.send_fds(d, [header + b"\x02"], [file.fileno()])
            with a.makefile("rb", buffering=0) as stream:
                self.assertEqual(stream.read(56), header)
            marker, fds, _, _ = socket.recv_fds(a, 1, 1)
            try:
                self.assertEqual(marker, b"\x02")
                self.assertEqual(len(fds), 1)
                self.assertTrue(os.path.samestat(os.fstat(fds[0]), os.fstat(file.fileno())))
            finally:
                for fd in fds:
                    os.close(fd)
            a.shutdown(socket.SHUT_WR)
            worker.join(2)
            self.assertFalse(worker.is_alive())

    def test_input_does_not_forward_descriptors(self):
        a, b = socket.socketpair()
        c, d = socket.socketpair()
        with a, b, c, d, open(os.devnull, "rb") as file:
            worker = threading.Thread(target=relay, args=(b, c, False), daemon=True)
            worker.start()
            socket.send_fds(d, [b"\x01"], [file.fileno()])
            worker.join(2)
            self.assertFalse(worker.is_alive())
            b.close()
            self.assertEqual(a.recv(1), b"")

    @unittest.skipUnless(hasattr(os, "geteuid") and os.geteuid() == 0, "requires a root-owned test directory")
    def test_second_service_cannot_replace_active_endpoint(self):
        with tempfile.TemporaryDirectory() as root:
            path = Path(root) / "video.sock"
            with endpoint(path, 100) as listener:
                self.assertEqual(path.stat().st_mode & 0o777, 0o600)
                self.assertEqual(path.stat().st_uid, 100)
                with self.assertRaises(OSError), endpoint(path, 100):
                    self.fail("replaced a running service")
                self.assertEqual(listener.getsockname(), str(path))
                self.assertTrue(path.is_socket())
            self.assertFalse(path.exists())


if __name__ == "__main__":
    unittest.main()
