"""Tests for agent audit event ingestion authentication."""

import os
import tempfile

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import create_engine
from sqlalchemy.orm import sessionmaker

from models import Base, get_db, AgentAuditEvent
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

    import auth as auth_module

    original_session_local = auth_module.SessionLocal
    auth_module.SessionLocal = TestingSessionLocal

    session = TestingSessionLocal()
    yield session

    session.close()
    auth_module.SessionLocal = original_session_local
    app.dependency_overrides.clear()
    try:
        engine.dispose()
    except Exception:
        pass
    os.close(db_fd)
    os.unlink(db_path)


@pytest.fixture()
def agent_key(monkeypatch):
    secret = "test-agent-key"
    monkeypatch.setenv("AGENT_AUDIT_TOKEN", secret)
    return secret


client = TestClient(app)


@pytest.fixture()
def auth_headers(test_db):
    import uuid

    from auth import _store_token, pwd_context
    from models import User

    user = User(
        id=str(uuid.uuid4()),
        username="compliance_agent_test",
        password_hash=pwd_context.hash("demo123"),
        password_salt="",
        display_name="Test Officer",
        role="compliance_officer",
    )
    test_db.add(user)
    test_db.commit()
    token = _store_token(test_db, user.id)
    return {"Authorization": f"Bearer {token}"}


def ingest(agent_key=None, headers=None):
    payload = {
        "run_id": "run-001",
        "source_app": "travel_planner_agent",
        "events": [
            {
                "agent_name": "Research Agent",
                "event_type": "llm",
                "task_name": "research",
                "input_text": "Weather for Tokyo",
                "output_text": "28C",
                "timestamp_utc": "2026-09-21T15:00:00.000000+00:00",
                "prompt_tokens": 10,
                "completion_tokens": 5,
                "cost": 0.0001,
            }
        ],
    }
    return client.post("/api/agent-audit/events", json=payload, headers=headers)


def test_ingest_requires_authentication(test_db):
    res = ingest()
    assert res.status_code == 401


def test_ingest_with_service_key(test_db, agent_key):
    res = ingest(headers={"Authorization": f"Bearer {agent_key}"})
    assert res.status_code == 200
    body = res.json()
    assert body["accepted"] == 1
    assert body["rejected"] == 0
    rows = test_db.query(AgentAuditEvent).all()
    assert len(rows) == 1
    assert rows[0].run_id == "run-001"


def test_ingest_with_user_session(test_db, auth_headers):
    res = ingest(headers=auth_headers)
    assert res.status_code == 200
    assert res.json()["accepted"] == 1


def test_ingest_with_invalid_event_type_rejected(test_db, agent_key):
    payload = {
        "run_id": "run-002",
        "source_app": "travel_planner_agent",
        "events": [
            {
                "agent_name": "Research Agent",
                "event_type": "nonsense",
                "task_name": "research",
                "input_text": "x",
                "output_text": "y",
                "timestamp_utc": "2026-09-21T15:00:00.000000+00:00",
            }
        ],
    }
    res = client.post(
        "/api/agent-audit/events",
        json=payload,
        headers={"Authorization": f"Bearer {agent_key}"},
    )
    assert res.status_code == 200
    body = res.json()
    assert body["accepted"] == 0
    assert body["rejected"] == 1