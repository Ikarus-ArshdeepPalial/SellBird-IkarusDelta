"""The part of an update that runs while Sellbird is closed.

The dashboard can't replace and restart itself, so sellbird/updater.py copies
this file to data/update/ and starts the copy on its own:

    python run_update.py job.json

It waits for the dashboard to close, backs up the database and your config,
moves the code to the commit you saw, installs packages if the list changed,
checks the new version starts, and opens it. If any of that fails it puts the
old code and the backup back and opens the old version. Sellbird itself (what
sends email) starts only after that, so a version that doesn't work never
sends anything.

Standard library only, and nothing from sellbird: those files change under it.
"""

from __future__ import annotations

import json
import os
import shutil
import signal
import sqlite3
import subprocess
import sys
import time
import urllib.request
from pathlib import Path

WINDOWS = sys.platform == "win32"
KEEP_BACKUPS = 3
DASHBOARD_WAIT = 25          # seconds for the old dashboard to close by itself
HEALTH_WAIT = 90             # seconds for the new one to answer
START_ENV = "SELLBIRD_UPDATE_START"   # this start is the update's own
LOCAL_CONFIG, CONFIG = "sellbird.local.yaml", "sellbird.yaml"


class UpdateFailed(Exception):
    """A step failed. The message is shown to the person."""


def write_status(path: Path, **fields) -> None:
    """Replace the status file in one go. Windows refuses while it's being read."""
    path = Path(path)
    tmp = path.with_name(f"{path.name}.{os.getpid()}.tmp")
    tmp.write_text(json.dumps({**fields, "at": time.time()}), encoding="utf-8")
    for _ in range(40):
        try:
            os.replace(tmp, path)
            return
        except PermissionError:
            time.sleep(0.05)
    os.replace(tmp, path)


def _alive(pid: int) -> bool:
    if pid <= 0:
        return False
    if WINDOWS:
        out = subprocess.run(["tasklist", "/FI", f"PID eq {pid}", "/NH", "/FO", "CSV"],
                             capture_output=True, text=True, errors="replace",
                             creationflags=subprocess.CREATE_NO_WINDOW).stdout
        return f'"{pid}"' in out
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return False
    except PermissionError:
        return True
    return True


def _kill(pid: int) -> None:
    if not _alive(pid):
        return
    if WINDOWS:
        subprocess.run(["taskkill", "/PID", str(pid), "/T", "/F"], capture_output=True,
                       creationflags=subprocess.CREATE_NO_WINDOW)
        return
    for sig in (signal.SIGTERM, signal.SIGKILL):
        try:
            os.kill(pid, sig)
        except OSError:
            return
        for _ in range(20):
            if not _alive(pid):
                return
            time.sleep(0.25)


class Runner:
    def __init__(self, job: dict):
        self.job = job
        self.root = Path(job["root"])
        self.data = Path(job["data"])
        self.db = Path(job["db"])
        self.dir = self.data / "update"
        self.status = self.dir / "status.json"
        self.log = self.dir / "update.log"
        self.python = job["python"]
        self.old, self.new = job["old"], job["new"]
        self.backup = self.dir / "backups" / time.strftime("%Y%m%d-%H%M%S")
        self.packages_touched = False
        self.database_touched = False
        self.child: subprocess.Popen | None = None

    # ── Small helpers ──

    def say(self, step: str) -> None:
        with open(self.log, "a", encoding="utf-8") as f:
            f.write(f"{time.strftime('%H:%M:%S')} {step}\n")
        write_status(self.status, state="working", step=step, pid=os.getpid(),
                     old=self.old, new=self.new, engine=bool(self.job.get("engine")))

    def finish(self, state: str, message: str) -> None:
        with open(self.log, "a", encoding="utf-8") as f:
            f.write(f"{time.strftime('%H:%M:%S')} {state}: {message}\n")
        write_status(self.status, state=state, message=message, pid=0, old=self.old,
                     new=self.new, engine=bool(self.job.get("engine")))

    def run(self, argv: list[str], timeout: float, fail: str) -> str:
        """Run one command in the checkout, its output in the log."""
        env = {**os.environ, "GIT_TERMINAL_PROMPT": "0"}
        kwargs = {"creationflags": subprocess.CREATE_NO_WINDOW} if WINDOWS else {}
        try:
            done = subprocess.run(argv, cwd=str(self.root), env=env, stdin=subprocess.DEVNULL,
                                  stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True,
                                  encoding="utf-8", errors="replace", timeout=timeout, **kwargs)
        except (OSError, subprocess.TimeoutExpired) as e:
            raise UpdateFailed(f"{fail} ({type(e).__name__})") from e
        with open(self.log, "a", encoding="utf-8") as f:
            f.write(f"$ {' '.join(argv[:6])}\n{done.stdout}\n")
        if done.returncode != 0:
            raise UpdateFailed(fail)
        return done.stdout

    def changed(self, *paths: str) -> bool:
        out = self.run(["git", "diff", "--name-only", self.old, self.new, "--", *paths], 60,
                       "Couldn't compare the two versions")
        return bool(out.strip())

    # ── The steps ──

    def close_dashboard(self) -> None:
        pid = int(self.job["dashboard_pid"])
        until = time.monotonic() + DASHBOARD_WAIT
        while _alive(pid) and time.monotonic() < until:
            time.sleep(0.3)
        _kill(pid)                     # an open page can keep it from closing
        if _alive(pid):
            raise UpdateFailed("The dashboard didn't close")

    def back_up(self) -> None:
        self.backup.mkdir(parents=True, exist_ok=True)
        if self.db.exists():
            source = sqlite3.connect(str(self.db), timeout=30)
            target = sqlite3.connect(str(self.backup / self.db.name))
            try:
                source.backup(target)  # a whole copy, whatever is still in the WAL
            finally:
                target.close()
                source.close()
        for name in (LOCAL_CONFIG, CONFIG):
            if (self.root / name).exists():
                shutil.copy2(self.root / name, self.backup / name)
        kept = sorted(p for p in self.backup.parent.iterdir() if p.is_dir())
        for old in kept[:-KEEP_BACKUPS]:
            shutil.rmtree(old, ignore_errors=True)

    def keep_config(self) -> None:
        """Settings saved in sellbird.yaml (a file updates replace) move to
        sellbird.local.yaml, which Sellbird reads first and git never touches.
        When that file exists, sellbird.yaml isn't read: the backup has it."""
        dirty = self.run(["git", "status", "--porcelain", "--untracked-files=no", "--", CONFIG],
                         60, "Couldn't read the folder's state")
        if not dirty.strip():
            return
        if not (self.root / LOCAL_CONFIG).exists():
            shutil.copy2(self.root / CONFIG, self.root / LOCAL_CONFIG)
        self.run(["git", "checkout", "HEAD", "--", CONFIG], 60, "Couldn't set your settings aside")

    def install_packages(self) -> None:
        self.run([self.python, "-m", "pip", "install", "-r", "requirements.txt"], 900,
                 "Couldn't install the new version's packages")

    def check_new_version(self) -> None:
        self.run([self.python, "-c", "import sellbird.dashboard, sellbird.main"], 120,
                 "The new version doesn't start")
        self.database_touched = True
        self.run([self.python, "-c",
                  "import asyncio, sys; from sellbird.state import StateManager; "
                  "asyncio.run(StateManager(db_path=sys.argv[1]).init_db())", str(self.db)], 300,
                 "The new version couldn't update the database")

    def open_dashboard(self) -> None:
        job = self.job
        argv = [self.python, "-m", "sellbird", "dashboard", "--host", job["host"],
                "--port", str(job["port"])]
        env = {**os.environ, START_ENV: "1"}
        if WINDOWS and job.get("console"):
            # It was in a window you can see and close: so is the new one.
            self.child = subprocess.Popen(argv, cwd=str(self.root), env=env,
                                          creationflags=subprocess.CREATE_NEW_CONSOLE)
            return
        kwargs: dict = ({"creationflags": subprocess.CREATE_NEW_PROCESS_GROUP
                         | subprocess.CREATE_NO_WINDOW} if WINDOWS else {"start_new_session": True})
        # It prints the unlock link, so the log is owner-only.
        fd = os.open(self.data / "dashboard-console.log",
                     os.O_WRONLY | os.O_CREAT | os.O_APPEND, 0o600)
        with os.fdopen(fd, "a", encoding="utf-8") as out:
            self.child = subprocess.Popen(argv, cwd=str(self.root), env=env,
                                          stdin=subprocess.DEVNULL, stdout=out, stderr=out, **kwargs)

    def answers(self) -> bool:
        """The dashboard that just opened answers, and still does a moment later."""
        host = self.job["host"]
        base = f"http://{f'[{host}]' if ':' in host else host}:{self.job['port']}"
        opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
        until, good = time.monotonic() + HEALTH_WAIT, 0
        while time.monotonic() < until:
            if self.child is not None and self.child.poll() is not None:
                return False
            try:
                with opener.open(base + "/api/instance", timeout=3) as r:
                    other = json.loads(r.read().decode("utf-8")).get("instance")
                with opener.open(base + "/", timeout=3) as r:
                    page = r.status == 200
                good = good + 1 if page and other and other != self.job["instance"] else 0
            except (OSError, ValueError):
                good = 0
            if good >= 3:
                return True
            time.sleep(1)
        return False

    def close_new_dashboard(self) -> None:
        child, self.child = self.child, None
        if child is None or child.poll() is not None:
            return
        if WINDOWS:
            _kill(child.pid)           # with the real python behind the venv's launcher
        else:
            child.terminate()
        try:
            child.wait(timeout=15)
        except subprocess.TimeoutExpired:
            child.kill()
            child.wait(timeout=15)

    def go_back(self) -> None:
        """The old code, packages and database, as they were."""
        self.close_new_dashboard()
        self.run(["git", "reset", "--keep", self.old], 120, "Couldn't put the old version back")
        if self.packages_touched:
            self.install_packages()
        saved = self.backup / self.db.name
        if self.database_touched and saved.exists():
            for extra in ("-wal", "-shm"):
                Path(str(self.db) + extra).unlink(missing_ok=True)
            part = self.db.with_name(self.db.name + ".restoring")
            shutil.copy2(saved, part)
            os.replace(part, self.db)

    def update(self) -> int:
        moved = False
        try:
            self.say("Closing the dashboard")
            self.close_dashboard()
            self.say("Backing up")
            self.back_up()
            self.say("Getting the new version")
            self.keep_config()
            moved = True
            self.run(["git", "merge", "--ff-only", self.new], 120, "Couldn't get the new version")
            if self.changed("requirements.txt"):
                self.say("Installing packages")
                self.packages_touched = True
                self.install_packages()
                try:                   # only website reading with a browser needs it
                    self.run([self.python, "-m", "playwright", "install", "chromium"], 600, "browser")
                except UpdateFailed:
                    pass
            self.say("Checking the new version")
            self.check_new_version()
            self.say("Opening Sellbird")
            self.open_dashboard()
            if not self.answers():
                raise UpdateFailed("The new version didn't open")
        except Exception as e:         # whatever went wrong, Sellbird must open again
            why = str(e) if isinstance(e, UpdateFailed) else f"Something went wrong ({type(e).__name__})"
            return self.recover(why, moved)
        self.finish("done", "Sellbird is up to date.")
        return 0

    def recover(self, why: str, moved: bool) -> int:
        self.say("Going back to the version you had")
        try:
            if moved:
                self.go_back()
            self.open_dashboard()
            if not self.answers():
                raise UpdateFailed("the old version didn't open either")
        except Exception as e:
            detail = str(e) if isinstance(e, UpdateFailed) else type(e).__name__
            self.finish("broken", f"{why}, and going back failed: {detail}. "
                                  f"Your data is safe in {self.backup}.")
            return 2
        self.finish("rolled_back", f"{why}, so Sellbird went back to the version you had. "
                                   "Nothing was lost.")
        return 1


def main(argv: list[str]) -> int:
    return Runner(json.loads(Path(argv[1]).read_text(encoding="utf-8"))).update()


if __name__ == "__main__":
    sys.exit(main(sys.argv))
