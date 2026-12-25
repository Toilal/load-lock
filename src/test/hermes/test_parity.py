"""The cases of ../parity-cases.json, on the copies runtime.py holds; `~` is the home the user database gives.

python3 -m unittest discover -s src/test/hermes
"""

import importlib.util
import json
import os
import shutil
import tempfile
import unittest
from pathlib import Path
from unittest import mock

HERE = Path(__file__).resolve().parent
CASES = json.loads((HERE.parent / "parity-cases.json").read_text())

spec = importlib.util.spec_from_file_location("load_lock_runtime", HERE.parents[2] / "plugins" / "hermes" / "runtime.py")
runtime = importlib.util.module_from_spec(spec)
spec.loader.exec_module(runtime)


class Parity(unittest.TestCase):
    def test_compare_versions(self):
        for a, b, order in CASES["versions"]:
            with self.subTest(a=a, b=b):
                self.assertEqual((runtime.compare_versions(a, b), runtime.compare_versions(b, a)), (order, -order))

    @unittest.skipIf(os.name == "nt", "the paths are POSIX")
    def test_state_dir(self):
        import pwd

        home = pwd.getpwuid(os.getuid()).pw_dir
        for env, expected in CASES["stateDirs"]:
            with self.subTest(env), mock.patch.dict(os.environ, env, clear=True):
                self.assertEqual(runtime.state_dir().as_posix(), expected.replace("~", home))

    def test_known_copies(self):
        for case in CASES["knownCopies"]:
            directory = Path(tempfile.mkdtemp(prefix="load-lock-parity-"))
            self.addCleanup(shutil.rmtree, directory)

            def plant(version):
                root = directory / version
                (root / "dist" / "cli").mkdir(parents=True)
                (root / "package.json").write_text(json.dumps({"name": runtime.PACKAGE_NAME, "version": version}))
                (root / runtime.BIN).write_text("")
                return str(root)

            copies = [{"path": plant(version)} for version in case["runtimes"]]
            (directory / "runtimes.json").write_text(json.dumps({"formatVersion": 1, "copies": copies}))
            if case["daemon"]:
                (directory / "daemon.json").write_text(json.dumps({"formatVersion": 1, "packageRoot": plant(case["daemon"])}))
            with self.subTest(case), mock.patch.dict(os.environ, {"LOAD_LOCK_STATE_DIR": str(directory)}):
                found = runtime._state_copy()
                self.assertEqual(found and found[1], case["found"])


if __name__ == "__main__":
    unittest.main()
