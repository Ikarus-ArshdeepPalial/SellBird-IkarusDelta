"""Updating Sellbird from the dashboard.

A team's copies are git clones on the release branch (``main``). This module
says whether a newer version is there and what's in it, and starts the update;
sellbird/update_runner.py does the part that needs Sellbird closed. A copy on
any other branch (someone working on the code) is never touched.

While an update runs, data/update/status.json says so: the Sender stops before
its next email, and nothing else may start the dashboard or Sellbird.
"""

from __future__ import annotations

import json
import os
import shutil
import subprocess
import sys
import time
from pathlib import Path

from sellbird.paths import HOME_ENV, PACKAGE_ROOT, PROJECT_ROOT, is_checkout
from sellbird.pidfile import pid_alive
from sellbird.update_runner import CONFIG, START_ENV, write_status

RELEASE_BRANCH = "main"
CHECK_EVERY = 60 * 60            # seconds between looks at GitHub
STALE_AFTER = 45 * 60            # an update older than this has died
SHOWN_CHANGES = 20

ROOT = PACKAGE_ROOT
UPDATE_DIR = PROJECT_ROOT / "data" / "update"

_last_check = 0.0
_last_problem = ""


class GitError(Exception):
    """git failed. The message is safe to show."""


def _git(*args: str, timeout: float = 30) -> str:
    """One git command in the checkout. Never asks for a password or opens a window."""
    env = {**os.environ, "GIT_TERMINAL_PROMPT": "0", "GCM_INTERACTIVE": "never",
           "GIT_SSH_COMMAND": os.environ.get("GIT_SSH_COMMAND", "ssh -o BatchMode=yes")}
    kwargs = {"creationflags": subprocess.CREATE_NO_WINDOW} if sys.platform == "win32" else {}
    try:
        done = subprocess.run(["git", *args], cwd=str(ROOT), env=env, stdin=subprocess.DEVNULL,
                              capture_output=True, text=True, encoding="utf-8", errors="replace",
                              timeout=timeout, **kwargs)
    except (OSError, subprocess.TimeoutExpired) as e:
        raise GitError(type(e).__name__) from e
    if done.returncode != 0:
        raise GitError((done.stderr or done.stdout).strip()[:300])
    return done.stdout.rstrip("\n")


# ── While one runs ──

def read_status() -> dict:
    try:
        data = json.loads((UPDATE_DIR / "status.json").read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return {}
    return data if isinstance(data, dict) else {}


def in_progress() -> bool:
    """An update is running now: its process is alive and it isn't ancient."""
    s = read_status()
    try:
        return (s.get("state") == "working" and time.time() - float(s.get("at") or 0) < STALE_AFTER
                and pid_alive(int(s.get("pid") or 0)))
    except (TypeError, ValueError):
        return False


def blocks_start() -> bool:
    """Whether the dashboard or Sellbird must not start now: an update is
    running, and this isn't the start it makes itself."""
    return in_progress() and not os.environ.get(START_ENV)


def mark(step: str, **extra) -> None:
    UPDATE_DIR.mkdir(parents=True, exist_ok=True)
    write_status(UPDATE_DIR / "status.json", state="working", step=step, pid=os.getpid(), **extra)


def mark_failed(message: str) -> None:
    write_status(UPDATE_DIR / "status.json", state="failed", message=message, pid=0)


def take_engine_restart() -> bool:
    """Once, after an update ended: whether Sellbird was working before it."""
    s = read_status()
    if s.get("state") not in ("done", "rolled_back") or not s.get("engine"):
        return False
    write_status(UPDATE_DIR / "status.json", **{**s, "engine": False})
    return True


# ── Is there a newer version ──

def _unsupported() -> str:
    if not is_checkout(ROOT) or not (ROOT / ".git").exists() or os.environ.get(HOME_ENV, "").strip():
        return "This copy wasn't set up with git, so it can't update itself."
    if not shutil.which("git"):
        return "git isn't installed on this computer."
    return ""


def check(force: bool = False) -> dict:
    """Where this copy stands against the release branch. Asks GitHub at most
    once an hour, unless ``force``."""
    global _last_check, _last_problem
    out = {"supported": False, "available": False, "branch": "", "version": "", "changes": [],
           "count": 0, "problem": "", "target": ""}
    why = _unsupported()
    if why:
        return {**out, "problem": why}
    try:
        out["branch"] = _git("rev-parse", "--abbrev-ref", "HEAD")
        out["version"] = _git("log", "-1", "--format=%h · %cs")
    except GitError:
        return {**out, "problem": "Couldn't read this copy's git folder."}
    if out["branch"] != RELEASE_BRANCH:
        return {**out, "problem": f"This copy is on the {out['branch']} branch. "
                                  f"Only copies on {RELEASE_BRANCH} update from here."}
    out["supported"] = True
    if force or time.time() - _last_check > CHECK_EVERY:
        _last_check = time.time()
        try:
            _git("fetch", "--quiet", "origin",
                 f"+refs/heads/{RELEASE_BRANCH}:refs/remotes/origin/{RELEASE_BRANCH}", timeout=90)
            _last_problem = ""
        except GitError:
            _last_problem = ("Couldn't reach GitHub. Check the internet connection, and that this "
                             "computer still has access to the repository.")
    out["problem"] = _last_problem
    try:
        out["target"] = _git("rev-parse", f"origin/{RELEASE_BRANCH}")
        span = f"HEAD..{out['target']}"
        out["count"] = int(_git("rev-list", "--count", span))
        out["available"] = out["count"] > 0
        if out["available"]:
            out["changes"] = _git("log", "--no-merges", f"-{SHOWN_CHANGES}", "--format=%s",
                                  span).splitlines()
            out["problem"] = _local_changes(out["target"]) or out["problem"]
    except (GitError, ValueError):
        out["problem"] = out["problem"] or "Couldn't compare this copy with GitHub."
    return out


def _local_changes(target: str) -> str:
    """Why this copy can't simply move to the new version, or ''. An edited
    sellbird.yaml is fine: the update keeps it as sellbird.local.yaml."""
    if int(_git("rev-list", "--count", f"{target}..HEAD")):
        return "This copy has its own commits, so it can't update by itself. Ask whoever set it up."
    edited = [line[3:].strip('"') for line in
              _git("status", "--porcelain", "--untracked-files=no").splitlines()]
    edited = [p for p in edited if p != CONFIG]
    if edited:
        return ("Files were changed on this computer, and updating would lose that: "
                + ", ".join(edited[:5]) + ("..." if len(edited) > 5 else "")
                + ". Ask whoever set it up.")
    return ""


# ── Starting it ──

def has_console() -> bool:
    """Whether this process runs in a window the person can see (Windows)."""
    if sys.platform != "win32":
        return False
    import ctypes
    return bool(ctypes.windll.kernel32.GetConsoleWindow())


def launch(*, target: str, db: Path, host: str, port: int, instance: str, engine: bool) -> None:
    """Start the runner, and return once it has taken over. The caller then
    closes the dashboard. Raises RuntimeError if the runner didn't start."""
    UPDATE_DIR.mkdir(parents=True, exist_ok=True)
    runner = UPDATE_DIR / "run_update.py"
    shutil.copyfile(Path(__file__).with_name("update_runner.py"), runner)
    job = {"root": str(ROOT), "data": str(PROJECT_ROOT / "data"), "db": str(db),
           "python": sys.executable, "old": _git("rev-parse", "HEAD"), "new": target,
           "host": host, "port": port, "instance": instance, "dashboard_pid": os.getpid(),
           "engine": engine, "console": has_console()}
    (UPDATE_DIR / "job.json").write_text(json.dumps(job), encoding="utf-8")
    kwargs: dict = ({"creationflags": subprocess.CREATE_NEW_PROCESS_GROUP | subprocess.CREATE_NO_WINDOW}
                    if sys.platform == "win32" else {"start_new_session": True})
    with open(UPDATE_DIR / "update.log", "w", encoding="utf-8") as log:
        child = subprocess.Popen([sys.executable, str(runner), str(UPDATE_DIR / "job.json")],
                                 cwd=str(UPDATE_DIR), stdin=subprocess.DEVNULL, stdout=log,
                                 stderr=log, **kwargs)
    for _ in range(100):
        if int(read_status().get("pid") or 0) not in (0, os.getpid()):
            return
        if child.poll() is not None:
            break
        time.sleep(0.1)
    if child.poll() is None:
        child.kill()
    raise RuntimeError("the update program didn't start")
