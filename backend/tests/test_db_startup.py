from types import SimpleNamespace
import json
import os
import socket

import pytest
from fastapi import HTTPException
from sqlalchemy.exc import OperationalError

from app.core import database, db_startup
from app.main import readiness_check


HOST = "db.test.invalid"
ADDRESS = "192.0.2.11"


def dns_failure(*args, **kwargs):
    raise socket.gaierror(socket.EAI_NONAME, "Name or service not known")


@pytest.fixture
def saved(tmp_path, monkeypatch):
    file = tmp_path / "host.json"
    monkeypatch.setenv("DB_HOST_CACHE_FILE", str(file))
    monkeypatch.setattr(database, "_postgres_hostaddr_cache", database._HostAddressCache(600))
    monkeypatch.setattr(database, "_lookup_host", dns_failure)
    monkeypatch.setattr(database.time, "sleep", lambda delay: None)
    return file


def test_new_process_can_recover_only_after_successful_connection(saved, monkeypatch):
    record = SimpleNamespace(info={})
    monkeypatch.setattr(database, "_lookup_host", lambda host: ADDRESS)
    args = {"host": HOST, "password": "do-not-store", "sslmode": "verify-full"}
    database.pin_resolved_hostaddr(None, record, [], args)
    assert args["hostaddr"] == ADDRESS and not saved.exists()
    database._remember_connected_address(None, record)
    assert set(json.loads(saved.read_text())) == {"host", "ip", "at"}
    before = saved.read_bytes()
    monkeypatch.setattr(database, "_postgres_hostaddr_cache", database._HostAddressCache(600))
    monkeypatch.setattr(database, "_lookup_host", dns_failure)
    args = {"host": HOST, "sslmode": "verify-full"}
    database.pin_resolved_hostaddr(None, record, [], args)
    assert args == {"host": HOST, "hostaddr": ADDRESS, "sslmode": "verify-full"}
    database._remember_connected_address(None, record)
    assert saved.read_bytes() == before
    monkeypatch.setattr(database, "_lookup_host", lambda host: "192.0.2.12")
    args = {"host": HOST}
    database.pin_resolved_hostaddr(None, record, [], args)
    assert args["hostaddr"] == "192.0.2.12"


@pytest.mark.parametrize("data", [
    "invalid", "null", "[]",
    {"host": "another.test.invalid", "ip": ADDRESS, "at": 5000},
    {"host": HOST, "ip": "not-an-address", "at": 5000},
    {"host": HOST, "ip": ADDRESS, "at": 1200},
    {"host": HOST, "ip": ADDRESS, "at": 5100},
])
def test_bad_cache_is_not_used(saved, monkeypatch, data):
    monkeypatch.setattr(database.time, "time", lambda: 5000)
    saved.write_text(data if isinstance(data, str) else json.dumps(data))
    args = {"host": HOST}
    database.pin_resolved_hostaddr(None, None, [], args)
    assert args == {"host": HOST}


def test_workspace_and_explicit_addresses_are_untouched(saved):
    for host in ("/var/run/postgresql", "db1,db2", "127.0.0.1"):
        args = {"host": host}
        database.pin_resolved_hostaddr(None, None, [], args)
        assert args == {"host": host}
    args = {"host": HOST, "hostaddr": ADDRESS}
    database.pin_resolved_hostaddr(None, None, [], args)
    assert args["hostaddr"] == ADDRESS


def test_preflight_recovers_from_long_dns_outage(monkeypatch, capsys):
    elapsed = [0]

    def attempt():
        if elapsed[0] < 60:
            raise OperationalError(None, None, Exception("could not translate host name private-host"))

    monkeypatch.setattr(db_startup, "check_database", attempt)
    monkeypatch.setattr(db_startup.time, "sleep", lambda s: elapsed.__setitem__(0, elapsed[0] + s))
    monkeypatch.setattr(db_startup.time, "monotonic", lambda: elapsed[0])
    assert db_startup.wait_for_database() and elapsed[0] == 60
    assert "private-host" not in capsys.readouterr().out
    elapsed[0] = 0
    assert not db_startup.wait_for_database(timeout=9) and elapsed[0] == 9


def test_readiness_uses_query_and_hides_driver_details(monkeypatch):
    calls = []
    monkeypatch.setattr(db_startup, "check_database", lambda: calls.append(1))
    assert readiness_check() == {"status": "ok", "database": "ok"}
    assert calls == [1]

    def unavailable():
        raise OperationalError(None, None, Exception("private-host"))

    monkeypatch.setattr(db_startup, "check_database", unavailable)
    with pytest.raises(HTTPException) as exc:
        readiness_check()
    assert exc.value.status_code == 503
    assert "private-host" not in exc.value.detail


def test_real_preflight_query(monkeypatch):
    from sqlalchemy import create_engine

    engine = create_engine("sqlite://")
    monkeypatch.setattr(db_startup, "engine", engine)
    try:
        assert db_startup.wait_for_database()
    finally:
        engine.dispose()


@pytest.mark.skipif(os.getenv("GITHUB_ACTIONS") != "true", reason="Uses the disposable release database")
def test_release_postgres_recovers_from_dns_loss_between_processes(saved, monkeypatch):
    from sqlalchemy import create_engine, event
    from sqlalchemy.engine import make_url

    url = make_url(database.database_url)
    if (url.get_backend_name(), url.host, url.database) != ("postgresql", "127.0.0.1", "release_check"):
        pytest.skip("Only run against the local PostgreSQL release service")

    # A new TCP connection for each stage, as in the actual container. Never use public DNS.
    def connect_once():
        engine = create_engine(url.set(host=HOST), connect_args=database.connect_args)
        event.listen(engine, "do_connect", database.pin_resolved_hostaddr)
        event.listen(engine, "connect", database._remember_connected_address)
        monkeypatch.setattr(db_startup, "engine", engine)
        try:
            db_startup.check_database()
        finally:
            engine.dispose()

    monkeypatch.setattr(database, "_lookup_host", lambda host: "127.0.0.1")
    connect_once()
    assert json.loads(saved.read_text())["ip"] == "127.0.0.1"
    monkeypatch.setattr(database, "_postgres_hostaddr_cache", database._HostAddressCache(600))
    monkeypatch.setattr(database, "_lookup_host", dns_failure)
    connect_once()
