import os
from dotenv import load_dotenv
from sqlalchemy import create_engine, Column, String, Text, Integer, Float, DateTime, ForeignKey, text
from sqlalchemy import inspect
from datetime import datetime, timezone
from sqlalchemy.ext.declarative import declarative_base
from sqlalchemy.orm import sessionmaker

load_dotenv()

DATABASE_URL = os.getenv("DATABASE_URL")
if not DATABASE_URL:
    # Fallback to a local SQLite database for fresh clones / developer machines.
    # Anchor the file to this module's directory so the database is the same
    # regardless of the process working directory (a CWD-relative "./audit.db"
    # silently creates a different file per launch directory).
    _fallback_db = os.path.join(
        os.path.dirname(os.path.abspath(__file__)), "audit.db"
    ).replace("\\", "/")
    DATABASE_URL = f"sqlite:///{_fallback_db}"

# If a bare postgresql:// URL is provided, try to ensure a compatible driver string
if DATABASE_URL.startswith("postgresql://") and "+pg8000" not in DATABASE_URL and "+psycopg" not in DATABASE_URL:
    try:
        import psycopg2._psycopg
    except (ImportError, Exception):
        DATABASE_URL = DATABASE_URL.replace("postgresql://", "postgresql+pg8000://", 1)

# Create engine; when using SQLite, provide connect args to avoid threading issues
if DATABASE_URL.startswith("sqlite"):
    engine = create_engine(DATABASE_URL, connect_args={"check_same_thread": False})
else:
    # pool_pre_ping recycles connections dropped by managed Postgres (e.g. Supabase pooler) after idle periods
    engine = create_engine(DATABASE_URL, pool_pre_ping=True, pool_size=5, max_overflow=5)
SessionLocal = sessionmaker(autocommit=False, autoflush=False, bind=engine)
Base = declarative_base()


class User(Base):
    __tablename__ = "users"

    id = Column(String, primary_key=True)
    username = Column(String, unique=True, nullable=False, index=True)
    password_hash = Column(String, nullable=False)
    password_salt = Column(String, nullable=False, default="", server_default="")
    display_name = Column(String, nullable=False)
    role = Column(String, nullable=False, default="analyst")


class AuditLogEntry(Base):
    __tablename__ = "audit_log_entries"

    id = Column(Integer, primary_key=True, autoincrement=True)
    response_id = Column(String, unique=True, nullable=False)
    timestamp_utc = Column(String, nullable=False)
    source_type = Column(String, nullable=False)
    user_id = Column(String, nullable=False)
    user_display_name = Column(String, nullable=False)
    ai_system = Column(String, nullable=False)
    model_version = Column(String, nullable=False)
    input_text = Column(Text, nullable=False)
    input_source = Column(String, nullable=False)
    policy_invoked = Column(String, nullable=False)
    reasoning_summary = Column(Text, nullable=False)
    output_text = Column(Text, nullable=False)
    downstream_action = Column(String, nullable=False)
    parent_response_id = Column(String, nullable=True)
    session_id = Column(String, nullable=True, index=True)
    session_type = Column(String, nullable=True)
    duration_ms = Column(Integer, nullable=True)
    exit_code = Column(Integer, nullable=True)
    hostname = Column(String, nullable=True)
    conversation_id = Column(String, nullable=True, index=True)
    # Client-supplied idempotency key (CLI audit client). Deliberately NOT part of
    # the hashed fields: the unique index turns a retried delivery into a no-op
    # instead of a permanent duplicate in the append-only chain. NULLs are distinct.
    client_event_id = Column(String, nullable=True, unique=True, index=True)
    prompt_tokens = Column(Integer, nullable=True)
    completion_tokens = Column(Integer, nullable=True)
    cost_per_response = Column(Float, nullable=True)
    prev_hash = Column(String, nullable=False)
    entry_hash = Column(String, nullable=False)


class AgentAuditEvent(Base):
    __tablename__ = "agent_audit_events"

    id = Column(Integer, primary_key=True, autoincrement=True)
    run_id = Column(String, nullable=False, index=True)
    agent_name = Column(String, nullable=False)
    event_type = Column(String, nullable=False, index=True)
    task_name = Column(String, nullable=True)
    input_text = Column(Text, nullable=False)
    output_text = Column(Text, nullable=False)
    timestamp_utc = Column(String, nullable=False)
    source_app = Column(String, nullable=False, default="travel_planner_agent")
    prompt_tokens = Column(Integer, nullable=True)
    completion_tokens = Column(Integer, nullable=True)
    cost = Column(Float, nullable=True)


class Conversation(Base):
    __tablename__ = "conversations"

    id = Column(String, primary_key=True)
    user_id = Column(String, ForeignKey("users.id"), nullable=False, index=True)
    title = Column(String, nullable=True)
    created_at = Column(DateTime(timezone=True), default=lambda: datetime.now(timezone.utc))
    updated_at = Column(DateTime(timezone=True), default=lambda: datetime.now(timezone.utc), onupdate=lambda: datetime.now(timezone.utc))


class ConversationMessage(Base):
    __tablename__ = "conversation_messages"

    id = Column(Integer, primary_key=True, autoincrement=True)
    conversation_id = Column(String, ForeignKey("conversations.id"), nullable=False, index=True)
    role = Column(String, nullable=False)  # 'user' or 'assistant'
    content = Column(Text, nullable=False)
    response_id = Column(String, nullable=True)
    created_at = Column(DateTime(timezone=True), default=lambda: datetime.now(timezone.utc))


class AuthSession(Base):
    __tablename__ = "auth_sessions"

    token = Column(String, primary_key=True)
    user_id = Column(String, ForeignKey("users.id"), nullable=False)
    created_at = Column(DateTime(timezone=True), default=lambda: datetime.now(timezone.utc))


def _migrate_old_schema(bind=None):
    """Rename decision_id columns to response_id if they still exist.

    Optional ``bind`` allows callers/tests to target a specific engine;
    defaults to the module-level engine.
    """
    bind = bind or engine
    inspector = inspect(bind)
    columns = {c["name"] for c in inspector.get_columns("audit_log_entries")}
    with bind.connect() as conn:
        if "decision_id" in columns:
            conn.execute(text("ALTER TABLE audit_log_entries RENAME COLUMN decision_id TO response_id"))
        if "parent_decision_id" in columns:
            conn.execute(text("ALTER TABLE audit_log_entries RENAME COLUMN parent_decision_id TO parent_response_id"))
        if "cost_per_response" not in columns:
            conn.execute(text("ALTER TABLE audit_log_entries ADD COLUMN cost_per_response DOUBLE PRECISION"))
        if "session_id" not in columns:
            conn.execute(text("ALTER TABLE audit_log_entries ADD COLUMN session_id VARCHAR"))
        if "session_type" not in columns:
            conn.execute(text("ALTER TABLE audit_log_entries ADD COLUMN session_type VARCHAR"))
        if "duration_ms" not in columns:
            conn.execute(text("ALTER TABLE audit_log_entries ADD COLUMN duration_ms INTEGER"))
        if "exit_code" not in columns:
            conn.execute(text("ALTER TABLE audit_log_entries ADD COLUMN exit_code INTEGER"))
        if "hostname" not in columns:
            conn.execute(text("ALTER TABLE audit_log_entries ADD COLUMN hostname VARCHAR"))
        if "conversation_id" not in columns:
            conn.execute(text("ALTER TABLE audit_log_entries ADD COLUMN conversation_id VARCHAR"))
        if "client_event_id" not in columns:
            conn.execute(text("ALTER TABLE audit_log_entries ADD COLUMN client_event_id VARCHAR"))
        # Same name SQLAlchemy gives the unique+index column, so create_all() and
        # this migration never produce two indexes.
        conn.execute(text(
            "CREATE UNIQUE INDEX IF NOT EXISTS ix_audit_log_entries_client_event_id "
            "ON audit_log_entries (client_event_id)"
        ))
        conn.commit()

    # Agent audit event schema migration
    try:
        agent_cols = {c["name"] for c in inspector.get_columns("agent_audit_events")}
        with bind.connect() as conn:
            if "prompt_tokens" not in agent_cols:
                conn.execute(text("ALTER TABLE agent_audit_events ADD COLUMN prompt_tokens INTEGER"))
            if "completion_tokens" not in agent_cols:
                conn.execute(text("ALTER TABLE agent_audit_events ADD COLUMN completion_tokens INTEGER"))
            if "cost" not in agent_cols:
                conn.execute(text("ALTER TABLE agent_audit_events ADD COLUMN cost DOUBLE PRECISION"))
            conn.commit()
    except Exception:
        pass


def init_db(bind=None):
    """Create tables, then apply legacy-schema migrations.

    ``Base.metadata.create_all`` runs first so a brand-new database always
    gets its tables even if the migration step fails (which must never block
    startup). Optional ``bind`` allows tests to target a specific engine.
    """
    bind = bind or engine
    Base.metadata.create_all(bind=bind)

    try:
        _migrate_old_schema(bind)
    except Exception as e:
        print(f"[WARNING] Legacy schema migration skipped: {e}")

    from auth import seed_demo_users

    if bind is engine:
        db = SessionLocal()
    else:
        db = sessionmaker(autocommit=False, autoflush=False, bind=bind)()
    try:
        seed_demo_users(db)
    finally:
        db.close()


def get_db():
    db = SessionLocal()
    try:
        yield db
    finally:
        db.close()