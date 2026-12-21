import os
from contextlib import contextmanager

import psycopg

DATABASE_URL = os.environ.get("DATABASE_URL", "postgresql://localhost/shop")


def connect():
    """Opens a new database connection."""
    return psycopg.connect(DATABASE_URL)


def fetch_all(sql, params=()):
    """Runs one query and returns every row as a dict."""
    with connect() as conn:
        with conn.cursor(row_factory=psycopg.rows.dict_row) as cur:
            cur.execute(sql, params)
            return cur.fetchall()


def fetch_one(sql, params=()):
    """Runs one query and returns the first row as a dict, or None."""
    rows = fetch_all(sql, params)
    return rows[0] if rows else None


@contextmanager
def transaction():
    """Yields a cursor whose statements commit together."""
    with connect() as conn:
        with conn.transaction():
            with conn.cursor(row_factory=psycopg.rows.dict_row) as cur:
                yield cur
