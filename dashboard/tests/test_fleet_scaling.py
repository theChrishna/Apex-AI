import os
import sqlite3
import sys
from datetime import datetime, timezone

ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", ".."))
sys.path.insert(0, ROOT)

from dashboard.server import Fleet, serve  # noqa: E402
from dashboard.store import PostgresStore, Store, open_store  # noqa: E402
from dashboard.tokens import Tokens  # noqa: E402
from dashboard.tests.test_fleet import call, snap  # noqa: E402

NOW = datetime(2026, 12, 4, 12, 0, 0, tzinfo=timezone.utc)


class _PgCursorAdapter:
    """Translates PostgreSQL DDL/DML (%s, BIGSERIAL, EXCLUDED) onto in-memory SQLite for driverless unit testing."""

    def __init__(self, cur):
        self._cur = cur

    @property
    def rowcount(self):
        return self._cur.rowcount

    def execute(self, sql, params=None):
        q = sql.replace("BIGSERIAL PRIMARY KEY", "INTEGER PRIMARY KEY")
        q = q.replace("ON CONFLICT (cluster, ts) DO NOTHING", "")
        q = q.replace("ON CONFLICT (cluster, ts, event, body) DO NOTHING", "")
        if "ON CONFLICT" not in q and "INSERT INTO snapshots" in q:
            q = q.replace("INSERT INTO snapshots", "INSERT OR IGNORE INTO snapshots")
        if "ON CONFLICT" not in q and "INSERT INTO events" in q:
            q = q.replace("INSERT INTO events", "INSERT OR IGNORE INTO events")
        q = q.replace("EXCLUDED.", "excluded.")
        q = q.replace("%s", "?")
        if params is None:
            self._cur.execute(q)
        else:
            self._cur.execute(q, params)
        return self

    def fetchone(self):
        return self._cur.fetchone()

    def fetchall(self):
        return self._cur.fetchall()


class _PgConnAdapter:
    def __init__(self):
        self._db = sqlite3.connect(":memory:", check_same_thread=False)

    def cursor(self):
        return _PgCursorAdapter(self._db.cursor())

    def commit(self):
        self._db.commit()


def test_open_store_selects_postgres_and_runs_crud():
    store = open_store("postgresql://meshheal:pw@db:5432/fleet", connect_fn=lambda _dsn: _PgConnAdapter())
    assert isinstance(store, PostgresStore)
    assert store.ping() is True
    assert store.add_snapshots("prod-eu", [snap(NOW), snap(NOW)], now=NOW) == 1
    assert store.add_events("prod-eu", [{"ts": NOW.isoformat(), "event": "SCALE_OUT"}], now=NOW) == 1
    clusters = store.clusters()
    assert len(clusters) == 1 and clusters[0]["name"] == "prod-eu"
    assert len(store.snapshots("prod-eu")) == 1
    assert store.events("prod-eu")[0]["event"] == "SCALE_OUT"
    assert store.prune(now=NOW) == (0, 0)


def test_ready_and_prometheus_metrics_endpoints(tmp_path):
    t = Tokens()
    ing = t.add_ingest("c1")
    store = Store(str(tmp_path / "fleet.db"))
    fleet = Fleet(store, t, clock=lambda: NOW)
    srv = serve(fleet, 0)
    base = f"http://127.0.0.1:{srv.server_address[1]}"
    try:
        assert call(base, "/api/v1/ready") == (200, {"ready": True})
        call(base, "/api/v1/ingest/c1/snapshots", ing, [snap(NOW), {"bad": 1}])
        call(base, "/api/v1/ingest/c1/events", ing, [{"ts": NOW.isoformat(), "event": "SCALE_OUT"}])
        import urllib.request
        with urllib.request.urlopen(base + "/api/v1/metrics", timeout=5) as r:
            body = r.read().decode("utf-8")
            assert r.status == 200
        assert "meshheal_fleet_clusters 1" in body
        assert "meshheal_fleet_snapshots_ingested_total 1" in body
        assert "meshheal_fleet_events_ingested_total 1" in body
        assert "meshheal_fleet_rejected_total 1" in body
    finally:
        srv.shutdown()
