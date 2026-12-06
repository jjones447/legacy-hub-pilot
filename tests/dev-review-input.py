"""Regression tests for private release input. Runs with only the standard library."""
import hashlib
from pathlib import Path
import runpy
import tempfile
import unittest

stage_course = runpy.run_path(str(Path(__file__).resolve().parents[1] / "scripts/build-dev-review.py"))["stage_course"]


class PrivateCourseInput(unittest.TestCase):
    def test_only_exact_input_is_staged(self):
        data = b"%PDF-synthetic fixture"
        course = {"size": len(data), "sha256": hashlib.sha256(data).hexdigest()}
        with tempfile.TemporaryDirectory() as tmp:
            source, output = Path(tmp) / "input.pdf", Path(tmp) / "asset.pdf"
            with self.assertRaises(FileNotFoundError):
                stage_course(course, source, output)
            for invalid in (b"", data + b"x", data[:-1] + b"x"):
                with self.subTest(invalid=invalid):
                    source.write_bytes(invalid)
                    with self.assertRaises(ValueError):
                        stage_course(course, source, output)
                    self.assertFalse(output.exists())
            source.write_bytes(data)
            stage_course(course, source, output)
            self.assertEqual(output.read_bytes(), data)


if __name__ == "__main__":
    unittest.main()
