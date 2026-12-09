"""The worker must run when %TEMP% isn't writable (Low-integrity venv, 2026-12-07)."""

from __future__ import annotations

import logging
import sqlite3
import sys
import tempfile
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from email_finder import cache as cache_module  # noqa: E402
from email_finder.cache import Cache  # noqa: E402
from email_finder.config import ensure_writable_temp  # noqa: E402


def _keep_env(monkeypatch):
    for name in ("TMP", "TEMP", "TMPDIR", "SQLITE_TMPDIR"):
        monkeypatch.setenv(name, "")
    monkeypatch.setattr(tempfile, "tempdir", tempfile.tempdir)


def test_an_unwritable_temp_folder_switches_to_the_cache(tmp_path, monkeypatch):
    _keep_env(monkeypatch)
    monkeypatch.setenv("TMP", str(tmp_path / "does-not-exist"))
    fallback = tmp_path / "fallback"
    assert ensure_writable_temp(fallback) == fallback
    assert tempfile.gettempdir() == str(fallback)
    import os
    assert os.environ["SQLITE_TMPDIR"] == str(fallback) and os.environ["TEMP"] == str(fallback)


def test_a_writable_temp_folder_is_left_alone(tmp_path, monkeypatch):
    _keep_env(monkeypatch)
    monkeypatch.setenv("TMP", str(tmp_path))
    assert ensure_writable_temp(tmp_path / "fallback") is None
    assert not (tmp_path / "fallback").exists()


class _NoVacuum:
    """A connection whose VACUUM fails the way it did on the PC."""

    def __init__(self, db):
        self._db = db

    def execute(self, sql, *args):
        if sql.strip().lower() == "vacuum":
            raise sqlite3.OperationalError("unable to open database file")
        return self._db.execute(sql, *args)

    def __enter__(self):
        return self._db.__enter__()

    def __exit__(self, *exc):
        return self._db.__exit__(*exc)


def test_a_failed_compaction_never_stops_the_worker(tmp_path, monkeypatch, caplog):
    cache = Cache(tmp_path / "c.db")
    cache._db = _NoVacuum(cache._db)
    monkeypatch.setattr(cache_module, "VACUUM_OVER_BYTES", -1)
    with caplog.at_level(logging.WARNING, logger="email_finder.cache"):
        cache.maintain(True)  # must not raise
    assert "Cache compaction skipped (unable to open database file)" in caplog.text
