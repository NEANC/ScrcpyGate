"""Exercise transient FB02 replacement without requiring an encoder or a real APK."""
from pathlib import Path
import runpy
import unittest
from unittest.mock import Mock

class CaptureHandoff(unittest.TestCase):
    def setUp(self):
        self.module = runpy.run_path(str(Path(__file__).with_name("video.py")))["stream"].__globals__
        self.module["STOP"] = Mock()
        self.module["STOP"].wait.return_value = False

    def frames(self, *connections):
        def read(events):
            for event in events:
                if isinstance(event, BaseException):
                    raise event
                yield event
        self.module["capture"] = Mock(side_effect=[read(events) for events in connections])
        return self.module["continuous_capture"]("capture.sock")

    def test_home_and_app_share_one_stream(self):
        frames = self.frames([b"home", BrokenPipeError()], [EOFError()], [b"app", ConnectionResetError()], [b"home2"])
        self.assertEqual([next(frames) for _ in range(3)], [b"home", b"app", b"home2"])
        frames.close()

    def test_no_retry_on_bad_descriptor_or_initial_failure(self):
        with self.assertRaises(ValueError):
            list(self.frames([b"home", ValueError("untrusted slot")]))
        with self.assertRaises(FileNotFoundError):
            next(self.frames([FileNotFoundError()]))

    def test_stops_on_cancellation_and_persistent_disconnect(self):
        self.module["STOP"].wait.return_value = True
        self.assertEqual(list(self.frames([b"app", EOFError()])), [b"app"])
        self.module["STOP"].wait.return_value = False
        self.module["time"] = Mock()
        self.module["time"].monotonic.side_effect = range(100)
        with self.assertRaises(EOFError):
            list(self.frames([b"app", EOFError()], *[[EOFError()]] * 10))

if __name__ == "__main__":
    unittest.main()
