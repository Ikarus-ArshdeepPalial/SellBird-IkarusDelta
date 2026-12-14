"""Every dashboard script parses. One stray quote stops the whole page from
loading (it sits on "Checking..." with empty cards), so this is checked here
rather than found by someone opening the dashboard. Needs Node; skipped without."""

import shutil
import subprocess
from pathlib import Path

import pytest

WEB = Path(__file__).resolve().parent.parent / "sellbird" / "web"
NODE = shutil.which("node")


@pytest.mark.skipif(NODE is None, reason="Node isn't installed")
@pytest.mark.parametrize("script", sorted(p.name for p in WEB.glob("*.js")))
def test_the_script_parses(script):
    out = subprocess.run([NODE, "--check", str(WEB / script)], capture_output=True, text=True, timeout=60)
    assert out.returncode == 0, out.stderr
