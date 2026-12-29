"""Read-only startup check. Never retry a migration or a write here."""

import time

from sqlalchemy.exc import OperationalError

from app.core.database import engine


def check_database() -> None:
    with engine.connect() as conn:
        conn.exec_driver_sql("SELECT 1").scalar_one()


def wait_for_database(timeout: float = 180.0) -> bool:
    deadline = time.monotonic() + timeout
    attempt = 0
    while True:
        attempt += 1
        try:
            check_database()
        except OperationalError as error:
            message = str(error.orig).lower()
            dns = "could not translate host name" in message or "could not resolve" in message
            reason = "DNS lookup failed" if dns else "connection failed"
            remaining = deadline - time.monotonic()
            if remaining <= 0 or (not dns and attempt >= 5):
                print(f"ERROR: database {reason} after {attempt} attempts", flush=True)
                return False
            delay = min(remaining, 5 if not dns else min(10, attempt * 2))
            print(f"Database {reason} (attempt {attempt}), retrying in {delay:g}s", flush=True)
            time.sleep(delay)
        else:
            print("Database connection OK", flush=True)
            return True


if __name__ == "__main__":
    raise SystemExit(0 if wait_for_database() else 1)
