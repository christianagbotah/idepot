import hashlib
import importlib.util
import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

spec = importlib.util.spec_from_file_location("retention", Path(__file__).with_name("staging-retention.py"))
r = importlib.util.module_from_spec(spec)
spec.loader.exec_module(r)


class RetentionTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix="idepot-retention-test-")
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        uid_patch = patch.object(r, "TRUSTED_UID", os.geteuid())
        uid_patch.start()
        self.addCleanup(uid_patch.stop)
        self.current, self.previous, self.old = "aaaaaaaaaaaa", "bbbbbbbbbbbb", "cccccccccccc"
        (self.root / "releases").mkdir()
        (self.root / ".verified-releases").mkdir()
        for name in (self.current, self.previous, self.old):
            p = self.root / "releases" / name
            p.mkdir()
            (p / "file.txt").write_text(name)
            (p / "SHA256SUMS").write_text(hashlib.sha256(name.encode()).hexdigest() + "  ./file.txt\n")
            (self.root / ".verified-releases" / name).write_text(name + "\n")
        (self.root / "current").symlink_to(self.root / "releases" / self.current)
        (self.root / ".deploy-state").write_text("current=" + self.current + "\nprevious=" + self.previous + "\ndeployed_at=2026-12-03T00:00:00Z\n")
        self.old_dir = self.root / "releases" / self.old

    def run_retention(self, execute, recovery=None):
        # Exercise ONLY the synthetic fixture. No production root, GitHub download
        # or real service invocation is used in these tests.
        with patch.object(r, "ROOT", self.root), patch.object(r, "inactive"), patch.object(r, "verify_recovery", side_effect=recovery):
            return r.main(execute)

    def test_dry_run_retains_every_release(self):
        self.assertEqual(self.run_retention(False), 0)
        self.assertTrue(self.old_dir.exists())
        self.assertFalse((self.root / ".retention-audit.jsonl").exists())

    def test_execute_preserves_two_pins_and_is_idempotent(self):
        self.assertEqual(self.run_retention(True), 0)
        self.assertFalse(self.old_dir.exists())
        self.assertTrue((self.root / "releases" / self.current).exists())
        self.assertTrue((self.root / "releases" / self.previous).exists())
        self.assertEqual(self.run_retention(True), 0)
        self.assertIn('"event": "removed"', (self.root / ".retention-audit.jsonl").read_text())

    def test_missing_recovery_proof_retains_candidate(self):
        self.assertEqual(self.run_retention(True, RuntimeError("no recovery proof")), 1)
        self.assertTrue(self.old_dir.exists())

    def test_mutated_file_retained(self):
        (self.old_dir / "file.txt").write_text("changed")
        self.assertEqual(self.run_retention(True), 1)
        self.assertTrue(self.old_dir.exists())

    def test_unmanifested_file_retained(self):
        (self.old_dir / "customer-data").write_text("synthetic")
        self.assertEqual(self.run_retention(True), 1)
        self.assertTrue(self.old_dir.exists())

    def test_missing_previous_blocks_cleanup(self):
        (self.root / ".verified-releases" / self.previous).unlink()
        with self.assertRaises(OSError):
            self.run_retention(True)
        self.assertTrue(self.old_dir.exists())

    def test_current_link_mismatch_blocks_cleanup(self):
        (self.root / "current").unlink()
        (self.root / "current").symlink_to(self.old_dir)
        with self.assertRaises(RuntimeError):
            self.run_retention(True)
        self.assertTrue(self.old_dir.exists())

    def test_external_symlink_refused(self):
        (self.old_dir / "external").symlink_to(self.root / "current")
        self.assertEqual(self.run_retention(True), 1)
        self.assertTrue(self.old_dir.exists())

    def test_traversal_manifest_refused(self):
        with (self.old_dir / "SHA256SUMS").open("a") as f:
            f.write("0" * 64 + "  ./../outside\n")
        self.assertEqual(self.run_retention(True), 1)
        self.assertTrue(self.old_dir.exists())

    def test_deployment_lock_blocks_cleanup(self):
        import fcntl
        fd = os.open(self.root, os.O_RDONLY | os.O_DIRECTORY)
        try:
            fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
            with self.assertRaises(BlockingIOError):
                self.run_retention(True)
        finally:
            os.close(fd)
        self.assertTrue(self.old_dir.exists())


if __name__ == "__main__":
    unittest.main()
