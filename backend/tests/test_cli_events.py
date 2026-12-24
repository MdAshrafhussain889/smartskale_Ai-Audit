"""Tests for the simple Claude Code CLI event endpoint."""

import os
import tempfile

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import create_engine
from sqlalchemy.orm import sessionmaker

from models import Base, get_db
from audit_service import verify_chain
from main import app


@pytest.fixture()
def test_db():
    db_fd, db_path = tempfile.mkstemp()
    database_url = f"sqlite:///{db_path}"
    engine = create_engine(database_url, connect_args={"check_same_thread": False})
    Base.metadata.create_all(bind=engine)
    TestingSessionLocal = sessionmaker(autocommit=False, autoflush=False, bind=engine)

    def override_get_db():
        db = TestingSessionLocal()
        try:
            yield db
        finally:
            db.close()

    app.dependency_overrides[get_db] = override_get_db

    # get_ingest_principal / get_current_user resolve sessions via auth.SessionLocal,
    # so point it at the same test database.
    import auth as auth_module

    original_session_local = auth_module.SessionLocal
    auth_module.SessionLocal = TestingSessionLocal

    session = TestingSessionLocal()

    yield session

    auth_module.SessionLocal = original_session_local
    session.close()
    app.dependency_overrides.clear()
    try:
        engine.dispose()
    except Exception:
        pass
    os.close(db_fd)
    os.unlink(db_path)


@pytest.fixture()
def service_key(monkeypatch):
    secret = "test-cli-service-key"
    monkeypatch.setenv("SERVICE_API_KEY", secret)
    return secret


def service_headers(service_key):
    return {"Authorization": f"Bearer {service_key}"}


client = TestClient(app)


def post_cli(test_db, headers, **overrides):
    payload = {
        "source_type": "claude_code_cli",
        "user_id": "smartskale001@gmail.com",
        "user_display_name": "SmartSkale",
        "question": "What is 2+2?",
        "answer": "4",
        "session_id": "session-123",
        "session_type": "command",
        "duration_ms": 1500,
        "hostname": "ASHRAF-PC",
    }
    payload.update(overrides)
    return client.post("/api/cli/events", json=payload, headers=headers)


def test_cli_event_requires_authentication(test_db):
    res = post_cli(test_db, headers={})
    assert res.status_code == 401


def test_cli_event_rejects_bad_key(test_db, service_key):
    res = post_cli(test_db, headers={"Authorization": "Bearer wrong-key"})
    assert res.status_code == 401


def test_cli_event_creates_entry(test_db, service_key):
    headers = service_headers(service_key)
    res = post_cli(test_db, headers)
    assert res.status_code == 200
    body = res.json()
    assert body["entry_hash"] is not None
    assert body["source_type"] == "claude_code_cli"
    assert body["user_id"] == "smartskale001@gmail.com"
    assert body["input_text"] == "What is 2+2?"
    assert body["output_text"] == "4"


def test_cli_event_blank_identity_falls_back(test_db, service_key):
    headers = service_headers(service_key)
    res = post_cli(test_db, headers, user_id="", user_display_name="")
    assert res.status_code == 200
    body = res.json()
    assert body["user_id"] == "unknown"
    assert body["user_display_name"] == "Unidentified CLI session"


def test_cli_event_session_type_and_duration(test_db, service_key):
    headers = service_headers(service_key)
    res = post_cli(test_db, headers, session_type="interactive", duration_ms=42000)
    assert res.status_code == 200
    body = res.json()
    assert body["session_type"] == "interactive"
    assert body["duration_ms"] == 42000


def test_cli_event_user_session_identity_overrides_payload(test_db):
    import uuid

    from auth import _store_token, pwd_context
    from models import User

    user = User(
        id=str(uuid.uuid4()),
        username="cli_user_session",
        password_hash=pwd_context.hash("demo123"),
        password_salt="",
        display_name="Session User",
        role="analyst",
    )
    test_db.add(user)
    test_db.commit()
    token = _store_token(test_db, user.id)

    res = post_cli(
        test_db,
        {"Authorization": f"Bearer {token}"},
        user_id="spoofed-id",
        user_display_name="Spoofed Name",
    )
    assert res.status_code == 200
    body = res.json()
    assert body["user_display_name"] == "Session User"
    assert body["user_id"] != "spoofed-id"


def test_cli_events_keep_chain_valid(test_db, service_key):
    headers = service_headers(service_key)
    post_cli(test_db, headers, question="Q1", answer="A1")
    post_cli(test_db, headers, question="Q2", answer="A2")
    result = verify_chain(db=test_db)
    assert result["valid"] is True


def test_cli_events_stored_in_audit_table(test_db, service_key):
    post_cli(test_db, service_headers(service_key))
    from models import AuditLogEntry

    entries = test_db.query(AuditLogEntry).all()
    assert len(entries) == 1
    assert entries[0].source_type == "claude_code_cli"


# --- idempotent delivery (client_event_id) ---------------------------------


def _entry_count(test_db):
    from models import AuditLogEntry

    return test_db.query(AuditLogEntry).count()


def test_cli_event_client_event_id_makes_retry_idempotent(test_db, service_key):
    headers = service_headers(service_key)
    first = post_cli(test_db, headers, client_event_id="evt-1")
    second = post_cli(test_db, headers, client_event_id="evt-1")
    assert first.status_code == 200
    assert second.status_code == 200
    assert second.json()["response_id"] == first.json()["response_id"]
    assert second.json()["entry_hash"] == first.json()["entry_hash"]
    assert _entry_count(test_db) == 1
    assert verify_chain(db=test_db)["valid"] is True


def test_cli_event_distinct_client_event_ids_both_append(test_db, service_key):
    headers = service_headers(service_key)
    post_cli(test_db, headers, client_event_id="evt-a")
    post_cli(test_db, headers, client_event_id="evt-b")
    assert _entry_count(test_db) == 2
    assert verify_chain(db=test_db)["valid"] is True


def test_cli_event_without_client_event_id_still_appends(test_db, service_key):
    """Older clients send no id: identical events must keep appending as before."""
    headers = service_headers(service_key)
    assert post_cli(test_db, headers).status_code == 200
    assert post_cli(test_db, headers).status_code == 200
    assert _entry_count(test_db) == 2


def test_cli_event_blank_client_event_id_is_ignored(test_db, service_key):
    headers = service_headers(service_key)
    post_cli(test_db, headers, client_event_id="  ")
    post_cli(test_db, headers, client_event_id="")
    assert _entry_count(test_db) == 2


def test_cli_event_client_event_id_of_other_user_conflicts_without_leaking(test_db, service_key):
    headers = service_headers(service_key)
    post_cli(
        test_db,
        headers,
        client_event_id="evt-shared",
        user_id="alice@example.com",
        question="alice private prompt",
        answer="alice private answer",
    )
    res = post_cli(test_db, headers, client_event_id="evt-shared", user_id="mallory@example.com")
    assert res.status_code == 409
    assert "alice" not in res.text
    assert _entry_count(test_db) == 1


def test_cli_event_client_event_id_too_long_is_rejected(test_db, service_key):
    res = post_cli(test_db, service_headers(service_key), client_event_id="x" * 201)
    assert res.status_code == 422
    assert _entry_count(test_db) == 0


def test_cli_event_lost_race_is_answered_idempotently(test_db, service_key, monkeypatch):
    """Both deliveries pass the existence check; the unique index lets one
    through and the loser must get the winner's entry, not a 500."""
    import main

    headers = service_headers(service_key)
    first = post_cli(test_db, headers, client_event_id="evt-race")

    real_find = main._find_cli_event
    calls = {"n": 0}

    def find_misses_once(db, client_event_id):
        calls["n"] += 1
        return None if calls["n"] == 1 else real_find(db, client_event_id)

    monkeypatch.setattr(main, "_find_cli_event", find_misses_once)
    second = post_cli(test_db, headers, client_event_id="evt-race")

    assert second.status_code == 200
    assert second.json()["response_id"] == first.json()["response_id"]
    assert _entry_count(test_db) == 1
    assert verify_chain(db=test_db)["valid"] is True


def test_client_event_id_is_not_part_of_the_hash(test_db, service_key):
    """The chain must verify identically with or without the idempotency key."""
    headers = service_headers(service_key)
    post_cli(test_db, headers, client_event_id="evt-h1", question="Q1", answer="A1")
    post_cli(test_db, headers, question="Q2", answer="A2")
    assert verify_chain(db=test_db)["valid"] is True


# --- credential ping --------------------------------------------------------


def test_cli_ping_requires_authentication(test_db):
    assert client.get("/api/cli/ping").status_code == 401


def test_cli_ping_rejects_bad_key(test_db, service_key):
    res = client.get("/api/cli/ping", headers={"Authorization": "Bearer wrong-key"})
    assert res.status_code == 401


def test_cli_ping_accepts_service_key_and_writes_nothing(test_db, service_key):
    res = client.get("/api/cli/ping", headers=service_headers(service_key))
    assert res.status_code == 200
    assert res.json() == {"ok": True, "principal": "service"}
    assert _entry_count(test_db) == 0