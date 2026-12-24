import os

# Force a local SQLite database for every backend test run, regardless of the
# DATABASE_URL in backend/.env (which may point at a real Postgres instance).
# models.py reads this env var at import time; pytest loads this conftest
# before any test module imports models. Set TEST_DATABASE_URL to point tests
# at a dedicated database if one is required.
os.environ["DATABASE_URL"] = os.environ.get("TEST_DATABASE_URL", "sqlite:///./test_audit.db")