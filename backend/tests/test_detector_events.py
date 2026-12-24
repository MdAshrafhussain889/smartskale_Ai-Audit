"""End-to-end tests for /api/detector/event (shadow detector).

These mirror the Claude conversation flow: the Chrome debugger extension
POSTs a Claude completion capture, and the audit trail / database views must
surface it as a shadow_detector row.
"""

import os
import tempfile

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import create_engine
from sqlalchemy.orm import sessionmaker

from models import Base, get_db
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

    # get_current_user resolves tokens via auth.SessionLocal (not the get_db dep),
    # so point it at the same test database.
    import auth as auth_module

    original_session_local = auth_module.SessionLocal
    auth_module.SessionLocal = TestingSessionLocal

    yield TestingSessionLocal()

    auth_module.SessionLocal = original_session_local
    app.dependency_overrides.clear()
    try:
        engine.dispose()
    except Exception:
        pass
    os.close(db_fd)
    os.unlink(db_path)


client = TestClient(app)


@pytest.fixture()
def auth_headers(test_db):
    import uuid

    from auth import _store_token
    from models import User

    from auth import pwd_context

    user = User(
        id=str(uuid.uuid4()),
        username="compliance_test",
        password_hash=pwd_context.hash("demo123"),
        password_salt="",
        display_name="Test Officer",
        role="compliance_officer",
    )
    test_db.add(user)
    test_db.commit()
    token = _store_token(test_db, user.id)
    return {"Authorization": f"Bearer {token}"}


def post_detector_event(headers=None, **overrides):
    payload = {
        "domain": "claude.ai",
        "matched_ai_system": "Claude (Anthropic)",
        "timestamp_client": "2026-09-21T15:00:00.000000+00:00",
        "tab_title": "Test Claude Conversation",
        "user_id": "u1",
        "user_display_name": "Alice Chen",
        "model_version": "claude-sonnet-4-5",
        "conversation_id": "conv-1234-abcd",
        "input_text": "What is the capital of France?",
        "output_text": "The capital of France is Paris.",
    }
    payload.update(overrides)
    return client.post("/api/detector/event", json=payload, headers=headers)


def test_detector_event_requires_authentication(test_db):
    res = post_detector_event()
    assert res.status_code == 401


def test_detector_event_creates_captured_entry(test_db, auth_headers):
    res = post_detector_event(headers=auth_headers)
    assert res.status_code == 200
    body = res.json()
    assert body["source_type"] == "shadow_detector"
    assert body["ai_system"] == "Claude (Anthropic)"
    assert body["conversation_id"] == "conv-1234-abcd"
    assert body["model_version"] == "claude-sonnet-4-5"
    # Identity must come from the verified session, never from the body.
    assert body["user_display_name"] == "Test Officer"
    assert body["user_id"] != "u1"
    assert "Question is hidden" not in body["input_text"]
    assert "Prompt on Claude (Anthropic)" in body["input_text"]
    assert body["output_text"] == "The capital of France is Paris."


def test_detector_event_appears_in_audit_log_list(test_db, auth_headers):
    post_detector_event(headers=auth_headers)
    res = client.get(
        "/api/audit-logs?limit=50&exclude_source_types=claude_code_cli",
        headers=auth_headers,
    )
    assert res.status_code == 200
    rows = res.json()
    matches = [
        e for e in rows
        if e["source_type"] == "shadow_detector" and e["ai_system"] == "Claude (Anthropic)"
    ]
    assert len(matches) == 1
    assert matches[0]["conversation_id"] == "conv-1234-abcd"


def test_detector_event_appears_in_database_viewer(test_db, auth_headers):
    post_detector_event(headers=auth_headers)
    res = client.get(
        "/api/db/audit-log-entries?page=1&per_page=50&sort_by=id&sort_dir=desc",
        headers=auth_headers,
    )
    assert res.status_code == 200
    body = res.json()
    assert body["total"] >= 1
    row = next(
        (e for e in body["entries"]
         if e["source_type"] == "shadow_detector" and e["ai_system"] == "Claude (Anthropic)"),
        None,
    )
    assert row is not None
    assert row["conversation_id"] == "conv-1234-abcd"


def test_detector_event_without_conversation_id_is_optional(test_db, auth_headers):
    res = post_detector_event(headers=auth_headers, conversation_id=None)
    assert res.status_code == 200
    assert res.json()["conversation_id"] is None


def test_detector_event_captured_payload_uses_interaction_action(test_db, auth_headers):
    res = post_detector_event(headers=auth_headers)
    assert res.status_code == 200
    body = res.json()
    assert "interaction logged" in body["downstream_action"]
    assert "visit logged" not in body["downstream_action"]


def test_detector_event_visit_only_payload_uses_visit_action(test_db, auth_headers):
    res = post_detector_event(
        headers=auth_headers,
        input_text=None,
        output_text=None,
    )
    assert res.status_code == 200
    body = res.json()
    assert "visit logged" in body["downstream_action"]
    assert "interaction logged" not in body["downstream_action"]


def test_audit_logs_include_token_fields(test_db, auth_headers):
    res = post_detector_event(headers=auth_headers)
    assert res.status_code == 200
    res = client.get(
        "/api/audit-logs?limit=50&exclude_source_types=claude_code_cli",
        headers=auth_headers,
    )
    assert res.status_code == 200
    rows = res.json()
    matches = [
        e for e in rows
        if e["source_type"] == "shadow_detector" and e["ai_system"] == "Claude (Anthropic)"
    ]
    assert len(matches) == 1
    assert "prompt_tokens" in matches[0]
    assert "completion_tokens" in matches[0]