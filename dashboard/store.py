"""Fleet storage backends: SQLite (default single-writer WAL) and PostgreSQL (multi-replica Fleet API).

Both share the same Store contract:
  add_snapshots, add_events, prune, clusters, snapshots, events, ping
Use `open_store(dsn_or_path, retention_days)` to select PostgreSQL for `postgresql://` / `postgres://` DSNs or
SQLite for local file paths.
"""
import json
import sqlite3
import threading
from datetime import datetime, timedelta, timezone

SQLITE_SCHEMA = """
CREATE TABLE IF NOT EXISTS snapshots (id INTEGER PRIMARY KEY, cluster TEXT NOT NULL, ts TEXT NOT NULL, body TEXT NOT NULL,
                                      UNIQUE (cluster, ts));
CREATE INDEX IF NOT EXISTS snapshots_cluster_ts ON snapshots (cluster, ts);
CREATE TABLE IF NOT EXISTS events (id INTEGER PRIMARY KEY, cluster TEXT NOT NULL, ts TEXT NOT NULL, event TEXT NOT NULL,
                                   body TEXT NOT NULL, UNIQUE (cluster, ts, event, body));
CREATE INDEX IF NOT EXISTS events_cluster_ts ON events (cluster, ts);
CREATE TABLE IF NOT EXISTS clusters (name TEXT PRIMARY KEY, last_push TEXT);
"""

PG_SCHEMA = (
    """CREATE TABLE IF NOT EXISTS snapshots (id BIGSERIAL PRIMARY KEY, cluster TEXT NOT NULL, ts TEXT NOT NULL, body TEXT NOT NULL,
                                             UNIQUE (cluster, ts))""",
    "CREATE INDEX IF NOT EXISTS snapshots_cluster_ts ON snapshots (cluster, ts)",
    """CREATE TABLE IF NOT EXISTS events (id BIGSERIAL PRIMARY KEY, cluster TEXT NOT NULL, ts TEXT NOT NULL, event TEXT NOT NULL,
                                          body TEXT NOT NULL, UNIQUE (cluster, ts, event, body))""",
    "CREATE INDEX IF NOT EXISTS events_cluster_ts ON events (cluster, ts)",
    "CREATE TABLE IF NOT EXISTS clusters (name TEXT PRIMARY KEY, last_push TEXT)",
)


def _ts(s):
    dt = datetime.fromisoformat(str(s).replace("Z", "+00:00"))
    return (dt if dt.tzinfo else dt.replace(tzinfo=timezone.utc)).astimezone(timezone.utc)


def canonical_ts(s):
    """ISO UTC with microseconds, so text order is time order in SQL."""
    return _ts(s).strftime("%Y-%m-%dT%H:%M:%S.%f+00:00")


def _snapshot_rows(cluster, snaps):
    return [(cluster, canonical_ts(s["timestamp"]), json.dumps(s, separators=(",", ":"))) for s in snaps]


def _event_rows(cluster, events):
    return [(cluster, canonical_ts(e["ts"]), str(e["event"]),
             json.dumps(e, separators=(",", ":"), sort_keys=True)) for e in events]


class Store:
    """SQLite store (WAL mode, busy timeout; safe for one writer process with multiple reader/writer threads)."""

    def __init__(self, path, retention_days=14):
        self.path, self.retention = path, timedelta(days=retention_days)
        self._lock = threading.Lock()
        self._local = threading.local()
        with self._conn() as c:
            c.execute("PRAGMA journal_mode=WAL")
            c.execute("PRAGMA synchronous=NORMAL")
            c.execute("PRAGMA busy_timeout=5000")
            c.executescript(SQLITE_SCHEMA)

    def _conn(self):
        c = getattr(self._local, "conn", None)
        if c is None:
            c = sqlite3.connect(self.path, timeout=10, check_same_thread=False)
            self._local.conn = c
        return c

    def ping(self):
        self._conn().execute("SELECT 1").fetchone()
        return True

    # ---- writes ----------------------------------------------------------------------------------
    def add_snapshots(self, cluster, snaps, now=None):
        """Insert snapshots (duplicates by timestamp are ignored, so an agent may resend). Returns how many were new."""
        rows = _snapshot_rows(cluster, snaps)
        with self._lock, self._conn() as c:
            before = c.total_changes
            c.executemany("INSERT OR IGNORE INTO snapshots (cluster, ts, body) VALUES (?, ?, ?)", rows)
            n = c.total_changes - before
            self._touch(c, cluster, now)
        return n

    def add_events(self, cluster, events, now=None):
        rows = _event_rows(cluster, events)
        with self._lock, self._conn() as c:
            before = c.total_changes
            c.executemany("INSERT OR IGNORE INTO events (cluster, ts, event, body) VALUES (?, ?, ?, ?)", rows)
            n = c.total_changes - before
            self._touch(c, cluster, now)
        return n

    def _touch(self, c, cluster, now):
        stamp = (now or datetime.now(timezone.utc)).isoformat()
        c.execute("INSERT INTO clusters (name, last_push) VALUES (?, ?) ON CONFLICT(name) DO UPDATE SET last_push = excluded.last_push",
                  (cluster, stamp))

    def prune(self, now=None):
        """Drop data older than the retention period. Returns (snapshots, events) removed."""
        cut = canonical_ts(((now or datetime.now(timezone.utc)) - self.retention).isoformat())
        with self._lock, self._conn() as c:
            a = c.execute("DELETE FROM snapshots WHERE ts < ?", (cut,)).rowcount
            b = c.execute("DELETE FROM events WHERE ts < ?", (cut,)).rowcount
        return a, b

    # ---- reads -----------------------------------------------------------------------------------
    def clusters(self):
        c = self._conn()
        out = []
        for name, last_push in c.execute("SELECT name, last_push FROM clusters ORDER BY name"):
            row = c.execute("SELECT ts FROM snapshots WHERE cluster = ? ORDER BY ts DESC LIMIT 1", (name,)).fetchone()
            n_snap = c.execute("SELECT COUNT(*) FROM snapshots WHERE cluster = ?", (name,)).fetchone()[0]
            n_ev = c.execute("SELECT COUNT(*) FROM events WHERE cluster = ?", (name,)).fetchone()[0]
            out.append({"name": name, "last_push": last_push, "last_snapshot": row[0] if row else None,
                        "snapshots": n_snap, "events": n_ev})
        return out

    def snapshots(self, cluster, since=None, limit=240):
        q, args = "SELECT body FROM snapshots WHERE cluster = ?", [cluster]
        if since:
            q += " AND ts >= ?"
            args.append(canonical_ts(since))
        q += " ORDER BY ts DESC LIMIT ?"
        args.append(int(limit))
        return [json.loads(b) for (b,) in reversed(self._conn().execute(q, args).fetchall())]

    def events(self, cluster, since=None, limit=500, kinds=None):
        q, args = "SELECT body FROM events WHERE cluster = ?", [cluster]
        if since:
            q += " AND ts >= ?"
            args.append(canonical_ts(since))
        if kinds:
            q += f" AND event IN ({','.join('?' * len(kinds))})"
            args += list(kinds)
        q += " ORDER BY ts DESC, id DESC LIMIT ?"
        args.append(int(limit))
        return [json.loads(b) for (b,) in reversed(self._conn().execute(q, args).fetchall())]


def _default_pg_connect(dsn):
    try:
        import psycopg
        return psycopg.connect(dsn)
    except ImportError:
        import psycopg2
        return psycopg2.connect(dsn)


class PostgresStore:
    """PostgreSQL store enabling multiple stateless Fleet API replicas behind a load balancer."""

    def __init__(self, dsn, retention_days=14, connect_fn=None):
        self.dsn = dsn
        self.retention = timedelta(days=retention_days)
        self._connect_fn = connect_fn or _default_pg_connect
        self._lock = threading.Lock()
        self._conn = self._connect_fn(dsn)
        with self._lock:
            cur = self._conn.cursor()
            for stmt in PG_SCHEMA:
                cur.execute(stmt)
            self._conn.commit()

    def ping(self):
        with self._lock:
            cur = self._conn.cursor()
            cur.execute("SELECT 1")
            cur.fetchone()
        return True

    def add_snapshots(self, cluster, snaps, now=None):
        rows = _snapshot_rows(cluster, snaps)
        with self._lock:
            cur = self._conn.cursor()
            added = 0
            for r in rows:
                cur.execute("INSERT INTO snapshots (cluster, ts, body) VALUES (%s, %s, %s) ON CONFLICT (cluster, ts) DO NOTHING", r)
                added += max(0, cur.rowcount or 0)
            self._touch(cur, cluster, now)
            self._conn.commit()
        return added

    def add_events(self, cluster, events, now=None):
        rows = _event_rows(cluster, events)
        with self._lock:
            cur = self._conn.cursor()
            added = 0
            for r in rows:
                cur.execute(
                    "INSERT INTO events (cluster, ts, event, body) VALUES (%s, %s, %s, %s) "
                    "ON CONFLICT (cluster, ts, event, body) DO NOTHING", r)
                added += max(0, cur.rowcount or 0)
            self._touch(cur, cluster, now)
            self._conn.commit()
        return added

    def _touch(self, cur, cluster, now):
        stamp = (now or datetime.now(timezone.utc)).isoformat()
        cur.execute(
            "INSERT INTO clusters (name, last_push) VALUES (%s, %s) "
            "ON CONFLICT (name) DO UPDATE SET last_push = EXCLUDED.last_push", (cluster, stamp))

    def prune(self, now=None):
        cut = canonical_ts(((now or datetime.now(timezone.utc)) - self.retention).isoformat())
        with self._lock:
            cur = self._conn.cursor()
            cur.execute("DELETE FROM snapshots WHERE ts < %s", (cut,))
            a = max(0, cur.rowcount or 0)
            cur.execute("DELETE FROM events WHERE ts < %s", (cut,))
            b = max(0, cur.rowcount or 0)
            self._conn.commit()
        return a, b

    def clusters(self):
        with self._lock:
            cur = self._conn.cursor()
            cur.execute("SELECT name, last_push FROM clusters ORDER BY name")
            names = cur.fetchall()
            out = []
            for name, last_push in names:
                cur.execute("SELECT ts FROM snapshots WHERE cluster = %s ORDER BY ts DESC LIMIT 1", (name,))
                row = cur.fetchone()
                cur.execute("SELECT COUNT(*) FROM snapshots WHERE cluster = %s", (name,))
                n_snap = cur.fetchone()[0]
                cur.execute("SELECT COUNT(*) FROM events WHERE cluster = %s", (name,))
                n_ev = cur.fetchone()[0]
                out.append({"name": name, "last_push": last_push, "last_snapshot": row[0] if row else None,
                            "snapshots": n_snap, "events": n_ev})
            return out

    def snapshots(self, cluster, since=None, limit=240):
        q, args = "SELECT body FROM snapshots WHERE cluster = %s", [cluster]
        if since:
            q += " AND ts >= %s"
            args.append(canonical_ts(since))
        q += " ORDER BY ts DESC LIMIT %s"
        args.append(int(limit))
        with self._lock:
            cur = self._conn.cursor()
            cur.execute(q, args)
            rows = cur.fetchall()
        return [json.loads(b) for (b,) in reversed(rows)]

    def events(self, cluster, since=None, limit=500, kinds=None):
        q, args = "SELECT body FROM events WHERE cluster = %s", [cluster]
        if since:
            q += " AND ts >= %s"
            args.append(canonical_ts(since))
        if kinds:
            q += f" AND event IN ({','.join(['%s'] * len(kinds))})"
            args += list(kinds)
        q += " ORDER BY ts DESC, id DESC LIMIT %s"
        args.append(int(limit))
        with self._lock:
            cur = self._conn.cursor()
            cur.execute(q, args)
            rows = cur.fetchall()
        return [json.loads(b) for (b,) in reversed(rows)]


def open_store(db, retention_days=14, connect_fn=None):
    """Open PostgreSQL when `db` is a postgres(ql):// DSN, else SQLite at path `db`."""
    if str(db).startswith(("postgresql://", "postgres://")):
        return PostgresStore(db, retention_days, connect_fn=connect_fn)
    return Store(db, retention_days)
