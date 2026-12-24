"""Tests for excluding source types from the audit list and export endpoints."""

import os
import tempfile

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import create_engine
from sqlalchemy.orm import sessionmaker

from models import Base, get_db
from audit_service import create_audit_log_entry
from auth import get_current_user, UserResponse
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
    app.dependency_overrides[get_current_user] = lambda: UserResponse(
        id="auditor-1",
        username="alice",
        display_name="Alice Chen",
        role="compliance_officer",
    )
    session = TestingSessionLocal()

    yield session

    session.close()
    app.dependency_overrides.clear()
    try:
        engine.dispose()
    except Exception:
        pass
    os.close(db_fd)
    os.unlink(db_path)


client = TestClient(app)


@pytest.fixture()
def seeded(test_db):
    create_audit_log_entry(
        source_type="chat_console",
        user_id="user123",
        user_display_name="Alice",
        ai_system="claude",
        model_version="1.0",
        input_text="Hello console",
        input_source="console",
        policy_invoked="general",
        reasoning_summary="Test",
        output_text="Hi there",
        downstream_action="log",
        db=test_db,
    )
    create_audit_log_entry(
        source_type="claude_code_cli",
        user_id="smartskale001@gmail.com",
        user_display_name="SmartSkale",
        ai_system="Claude Code (command)",
        model_version="1.0",
        input_text="What is 2+2?",
        input_source="terminal",
        policy_invoked="claude_code_usage_policy_v1",
        reasoning_summary="CLI session",
        output_text="4",
        downstream_action="Claude Code session record",
        db=test_db,
    )
    return test_db


def test_list_default_includes_all_source_types(seeded):
    res = client.get("/api/audit-logs?limit=50")
    assert res.status_code == 200
    types = [e["source_type"] for e in res.json()]
    assert "claude_code_cli" in types
    assert "chat_console" in types


def test_list_exclude_source_types_hides_cli(seeded):
    res = client.get("/api/audit-logs?limit=50&exclude_source_types=claude_code_cli")
    assert res.status_code == 200
    types = [e["source_type"] for e in res.json()]
    assert "claude_code_cli" not in types
    assert "chat_console" in types


def test_list_source_type_cli_still_returns_cli(seeded):
    res = client.get("/api/audit-logs?limit=50&source_type=claude_code_cli")
    assert res.status_code == 200
    entries = res.json()
    assert len(entries) == 1
    assert entries[0]["source_type"] == "claude_code_cli"


def test_list_empty_exclude_is_ignored(seeded):
    res = client.get("/api/audit-logs?limit=50&exclude_source_types=")
    assert res.status_code == 200
    types = [e["source_type"] for e in res.json()]
    assert "claude_code_cli" in types
    assert "chat_console" in types


def test_export_json_excludes_cli(seeded):
    res = client.get("/api/audit-logs/export?format=json&exclude_source_types=claude_code_cli")
    assert res.status_code == 200
    import json

    rows = json.loads(res.text)
    assert all(e["source_type"] != "claude_code_cli" for e in rows)
    assert any(e["source_type"] == "chat_console" for e in rows)


def test_export_csv_excludes_cli(seeded):
    res = client.get("/api/audit-logs/export?format=csv&exclude_source_types=claude_code_cli")
    assert res.status_code == 200
    assert "claude_code_cli" not in res.text
    assert "chat_console" in res.text