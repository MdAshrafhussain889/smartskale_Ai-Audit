"""Report which database the backend is actually configured to use.

`python check_db.py` resolves DATABASE_URL (from backend/.env, if present) exactly
the way models.py does, prints a credentials-masked target, then prints row counts
for every table. Use this to tell an empty database apart from an uninitialized
(0-table) SQLite artifact.
"""

import os
from urllib.parse import urlsplit, urlunsplit

from sqlalchemy import inspect, text

from models import DATABASE_URL, engine, SessionLocal


def masked_database_url() -> str:
    url = str(engine.url)
    try:
        parts = urlsplit(url)
        if parts.hostname:
            netloc = parts.hostname
            if parts.port:
                netloc += f":{parts.port}"
            return urlunsplit((parts.scheme, netloc, parts.path, "", ""))
    except Exception:
        pass
    if "://" in url:
        return url.split("://", 1)[0] + "://<unparseable>"
    return "<unparseable>"


def main() -> None:
    # Never print the raw URL: it can embed credentials (e.g. postgres://user:pass@host).
    kind = "sqlite" if str(DATABASE_URL or "").startswith("sqlite") else "postgresql"
    print("Database kind          : " + kind)
    print("Engine target (masked): " + masked_database_url())

    try:
        tables = inspect(engine).get_table_names()
    except Exception as exc:
        print(f"\nCannot reach this database: {type(exc).__name__}: {str(exc)[:300]}")
        return
    if not tables:
        print()
        print("No tables found.")
        print("This SQLite file is an uninitialized artifact (often 0 bytes), not a")
        print("database that recorded empty events. The app never created its schema")
        print("here because DATABASE_URL points elsewhere.")
        return

    db = SessionLocal()
    try:
        print("\nRow counts:")
        for table in tables:
            try:
                count = db.execute(
                    text(f'SELECT COUNT(*) FROM "{table}"')
                ).scalar()
            except Exception as exc:  # pragma: no cover - diagnostic only
                count = f"ERROR: {exc}"
            print(f"  {table:30s} {count}")

        if "audit_log_entries" in tables:
            rows = db.execute(
                text(
                    "SELECT source_type, COUNT(*) AS n "
                    "FROM audit_log_entries GROUP BY source_type ORDER BY n DESC"
                )
            ).all()
            print("\naudit_log_entries by source_type:")
            if not rows:
                print("  (none)")
            for source_type, count in rows:
                print(f"  {str(source_type):30s} {count}")
    finally:
        db.close()


if __name__ == "__main__":
    main()
