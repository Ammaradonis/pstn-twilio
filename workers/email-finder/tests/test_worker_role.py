"""The Jobs runner's worker roles (workers/jobs): all, phone (PC) and research (server)."""
from email_finder.worker import RESTART_EXIT_CODE, worker_role


def test_role_defaults_to_everything(monkeypatch):
    monkeypatch.delenv("EMAIL_FINDER_ROLE", raising=False)
    assert worker_role() == "all"


def test_role_is_read_from_the_environment(monkeypatch):
    for value, role in (("phone", "phone"), (" Research ", "research"), ("ALL", "all")):
        monkeypatch.setenv("EMAIL_FINDER_ROLE", value)
        assert worker_role() == role


def test_an_unknown_role_runs_everything(monkeypatch):
    monkeypatch.setenv("EMAIL_FINDER_ROLE", "mars")
    assert worker_role() == "all"


def test_the_restart_code_is_not_a_normal_exit():
    assert RESTART_EXIT_CODE not in (0, 1)
