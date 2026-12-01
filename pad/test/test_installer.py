"""Installer checks that can run off the Pi: syntax, shellcheck (if installed),
the embedded package, and argument handling. Nothing here touches the system."""

import filecmp
import os
import shutil
import subprocess
import sys
import tarfile
import tempfile
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
PAD = os.path.dirname(HERE)
BASH = shutil.which("bash")


@unittest.skipUnless(BASH, "bash not available")
class InstallerTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.tmp = tempfile.mkdtemp()
        cls.built = os.path.join(cls.tmp, "pad.sh")
        subprocess.run([BASH, os.path.join(PAD, "build.sh"), cls.built], check=True,
                       stdout=subprocess.DEVNULL)

    @classmethod
    def tearDownClass(cls):
        shutil.rmtree(cls.tmp)

    def bash(self, script, *args, env=None):
        e = dict(os.environ, FARPLAY_PAD_SOURCE_ONLY="1")
        e.update(env or {})
        return subprocess.run([BASH, "-c", script, "bash"] + list(args), env=e,
                              capture_output=True, text=True)

    def test_syntax(self):
        for path in (os.path.join(PAD, "install.sh"), os.path.join(PAD, "build.sh"), self.built):
            subprocess.run([BASH, "-n", path], check=True)

    def test_shellcheck(self):
        sc = shutil.which("shellcheck")
        if not sc:
            self.skipTest("shellcheck not installed")
        subprocess.run([sc, os.path.join(PAD, "install.sh"), os.path.join(PAD, "build.sh"),
                        self.built], check=True)

    def test_payload_is_the_package(self):
        out = os.path.join(self.tmp, "payload.tar.gz")
        r = self.bash('source "$1" && payload_embedded && write_payload "$2"', self.built, out)
        self.assertEqual(r.returncode, 0, r.stderr)
        dest = os.path.join(self.tmp, "x")
        with tarfile.open(out) as tar:
            for m in tar.getmembers():
                self.assertTrue(m.name.startswith("farplay_pad"), m.name)
                self.assertNotIn("..", m.name)
            if hasattr(tarfile, "data_filter"):
                tar.extractall(dest, filter="data")
            else:
                tar.extractall(dest)  # names checked above
        src = os.path.join(PAD, "farplay_pad")
        names = sorted(n for n in os.listdir(src) if n.endswith(".py"))
        self.assertEqual(sorted(os.listdir(os.path.join(dest, "farplay_pad"))), names)
        for n in names:
            self.assertTrue(filecmp.cmp(os.path.join(src, n), os.path.join(dest, "farplay_pad", n),
                                        shallow=False), n)

    def test_unbuilt_installer_has_no_payload(self):
        r = self.bash('source "$1" && ! payload_embedded', os.path.join(PAD, "install.sh"))
        self.assertEqual(r.returncode, 0, r.stderr)

    def test_build_is_reproducible(self):
        again = os.path.join(self.tmp, "again.sh")
        subprocess.run([BASH, os.path.join(PAD, "build.sh"), again], check=True,
                       stdout=subprocess.DEVNULL)
        self.assertTrue(filecmp.cmp(self.built, again, shallow=False))

    def test_key_check(self):
        good = "AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8"
        r = self.bash('source "$1" && check_key "$2"', self.built, good)
        self.assertEqual(r.returncode, 0, r.stderr)
        for bad in ["", good[:-1], good + "A", good[:-1] + "+", good[:-1] + "="]:
            r = self.bash('source "$1" && check_key "$2"', self.built, bad)
            self.assertNotEqual(r.returncode, 0, bad)
            self.assertIn("pad key", r.stderr)

    def test_help_and_bad_args(self):
        r = subprocess.run([BASH, self.built, "--help"], capture_output=True, text=True)
        self.assertEqual(r.returncode, 0)
        self.assertIn("--uninstall", r.stdout)
        r = subprocess.run([BASH, self.built, "--bogus"], capture_output=True, text=True)
        self.assertNotEqual(r.returncode, 0)
        self.assertIn("Unknown option", r.stderr)
        r = subprocess.run([BASH, self.built, "a", "b"], capture_output=True, text=True)
        self.assertNotEqual(r.returncode, 0)

    @unittest.skipIf(sys.platform.startswith("linux"), "checks the non-Linux refusal")
    def test_refuses_non_linux(self):
        r = subprocess.run([BASH, self.built, "AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8"],
                           capture_output=True, text=True)
        self.assertNotEqual(r.returncode, 0)
        self.assertIn("Linux", r.stderr)

    def test_piped_like_curl(self):
        # `curl ... | bash -s -- --help` reads the script from stdin.
        with open(self.built) as f:
            r = subprocess.run([BASH, "-s", "--", "--help"], stdin=f, capture_output=True,
                               text=True)
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertIn("Farplay Pad installer", r.stdout)


class SelftestTests(unittest.TestCase):
    def test_selftest_runs(self):
        with tempfile.NamedTemporaryFile("w", suffix=".key", delete=False) as f:
            f.write("AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8\n")
        try:
            r = subprocess.run([sys.executable, "-m", "farplay_pad", "--selftest", "--key-file",
                                f.name], cwd=PAD, capture_output=True, text=True)
        finally:
            os.unlink(f.name)
        self.assertIn("ok    protocol test vector", r.stdout)
        self.assertIn("ok    pad key", r.stdout)
        # nxbt/dbus are absent off the Pi, so it reports FAILED there.
        self.assertIn("selftest:", r.stdout)


if __name__ == "__main__":
    unittest.main()
