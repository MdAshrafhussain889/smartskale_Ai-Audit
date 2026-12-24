"""Regression tests for database bootstrap / legacy-schema migration.

B1: a brand-new database must always get its tables created even though the
migration step inspects tables that don't exist yet.
"""

import os
import tempfile

import pytest
from sqlalchemy import create_engine, inspect, text


@pytest.fixture()
def fresh_engine():
    db_fd, db_path = tempfile.mkstemp()
    database_url = f"sqlite:///{db_path}"
    engine = create_engine(database_url, connect_args={"check_same_thread": False})

    yield engine

    try:
        engine.dispose()
    except Exception:
        pass
    os.close(db_fd)
    os.unlink(db_path)


def test_fresh_db_init_creates_tables_and_seeds_users(fresh_engine):
    from models import init_db, User

    init_db(bind=fresh_engine)

    inspector = inspect(fresh_engine)
    assert "users" in inspector.get_table_names()
    assert "audit_log_entries" in inspector.get_table_names()
    assert "agent_audit_events" in inspector.get_table_names()

    with fresh_engine.connect() as conn:
        usernames = {row[0] for row in conn.execute(text("SELECT username FROM users"))}
    assert {"alice", "bob", "priya"} <= usernames


def test_legacy_schema_migrates(fresh_engine):
    from models import _migrate_old_schema

    with fresh_engine.begin() as conn:
        conn.execute(
            text(
                """
                CREATE TABLE audit_log_entries (
                    id INTEGER PRIMARY KEY,
                    decision_id VARCHAR,
                    parent_decision_id VARCHAR
                )
                """
            )
        )
        conn.execute(text("CREATE TABLE agent_audit_events (id INTEGER PRIMARY KEY)"))

    _migrate_old_schema(fresh_engine)

    inspector = inspect(fresh_engine)
    columns = {c["name"] for c in inspector.get_columns("audit_log_entries")}
    assert "decision_id" not in columns
    assert "response_id" in columns
    assert "parent_decision_id" not in columns
    assert "parent_response_id" in columns
    for col in ("cost_per_response", "session_id", "session_type", "duration_ms",
                "exit_code", "hostname", "conversation_id", "client_event_id"):
        assert col in columns

    unique_idx = [
        i for i in inspector.get_indexes("audit_log_entries")
        if i["column_names"] == ["client_event_id"]
    ]
    assert len(unique_idx) == 1 and unique_idx[0]["unique"]

    agent_cols = {c["name"] for c in inspector.get_columns("agent_audit_events")}
    assert {"prompt_tokens", "completion_tokens", "cost"} <= agent_cols


def test_client_event_id_index_is_created_once_and_migration_is_rerunnable(fresh_engine):
    from models import init_db, _migrate_old_schema

    init_db(bind=fresh_engine)
    _migrate_old_schema(fresh_engine)  # second run must be a no-op, not a duplicate index

    idx = [
        i for i in inspect(fresh_engine).get_indexes("audit_log_entries")
        if i["column_names"] == ["client_event_id"]
    ]
    assert len(idx) == 1 and idx[0]["unique"]