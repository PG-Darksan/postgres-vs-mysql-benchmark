#!/usr/bin/env python3
"""
Empirical PostgreSQL 16 vs MySQL 8.0 Benchmark Runner.
Measures response time distributions (mean, p50, p95, p99), throughput (QPS/TPS),
true physical memory consumption (PSS, USS, Sum-RSS, process/thread counts),
disk storage & MVCC bloat, analytical query plans (EXPLAIN ANALYZE), JSON/text
indexing, ACID durability trade-offs, and multi-client concurrency scalability
under both default installation settings and fair 1GB-buffer tuned settings.
"""

import argparse
import concurrent.futures
import csv
import datetime
import json
import math
import os
import platform
import random
import statistics
import subprocess
import sys
import threading
import time
from typing import Any, Callable, Dict, List, Tuple

import psycopg2
import psycopg2.extras
import MySQLdb

from db_manager import BENCH_DB, MysqlInstance, PostgresInstance
from mem_monitor import MemorySampler, read_cpu_jiffies, sample_process_tree

CSV_DIR = "/home/antigravity/db_bench_data/csv"
BASE_DATA_DIR = "/home/antigravity/db_bench_data/instances"
RESULTS_DIR = "/home/antigravity/postgres-vs-mysql-benchmark/results"

NUM_USERS = 50_000
NUM_PRODUCTS = 5_000
NUM_ORDERS = 500_000
CLK_TCK = os.sysconf(os.sysconf_names["SC_CLK_TCK"])


def pct(sorted_vals: List[float], p: float) -> float:
    if not sorted_vals:
        return 0.0
    k = (len(sorted_vals) - 1) * (p / 100.0)
    f = math.floor(k)
    c = math.ceil(k)
    if f == c:
        return round(sorted_vals[int(k)], 4)
    return round(sorted_vals[f] * (c - k) + sorted_vals[c] * (k - f), 4)


def summarize_latencies_ms(latencies_ms: List[float], elapsed_sec: float = None) -> Dict[str, Any]:
    if not latencies_ms:
        return {"count": 0, "mean_ms": 0.0, "p50_ms": 0.0, "p95_ms": 0.0, "p99_ms": 0.0, "min_ms": 0.0, "max_ms": 0.0, "ops_per_sec": 0.0}
    s = sorted(latencies_ms)
    total_s = elapsed_sec if elapsed_sec and elapsed_sec > 0 else (sum(s) / 1000.0)
    return {
        "count": len(s),
        "mean_ms": round(sum(s) / len(s), 4),
        "p50_ms": pct(s, 50),
        "p95_ms": pct(s, 95),
        "p99_ms": pct(s, 99),
        "min_ms": round(s[0], 4),
        "max_ms": round(s[-1], 4),
        "ops_per_sec": round(len(s) / total_s, 2) if total_s > 0 else 0.0,
    }


def dir_size_mb(path: str) -> float:
    total = 0
    for root, _, files in os.walk(path):
        for fn in files:
            fp = os.path.join(root, fn)
            try:
                total += os.path.getsize(fp)
            except OSError:
                pass
    return round(total / (1024 * 1024), 2)


def get_table_sizes_mb(engine: str, conn, tables: List[str]) -> Dict[str, Dict[str, float]]:
    out = {}
    with conn.cursor() as cur:
        if engine == "postgresql":
            for t in tables:
                cur.execute(
                    """
                    SELECT
                      pg_table_size(%s) / 1048576.0,
                      pg_indexes_size(%s) / 1048576.0,
                      pg_total_relation_size(%s) / 1048576.0
                    """,
                    (t, t, t),
                )
                row = cur.fetchone()
                out[t] = {
                    "table_mb": round(float(row[0]), 2),
                    "index_mb": round(float(row[1]), 2),
                    "total_mb": round(float(row[2]), 2),
                }
        else:
            # Refresh table stats for accurate DATA_LENGTH / INDEX_LENGTH
            for t in tables:
                cur.execute(f"ANALYZE TABLE {t}")
                cur.fetchall()
            cur.execute(
                """
                SELECT TABLE_NAME,
                       DATA_LENGTH / 1048576.0,
                       INDEX_LENGTH / 1048576.0,
                       (DATA_LENGTH + INDEX_LENGTH) / 1048576.0,
                       DATA_FREE / 1048576.0
                FROM information_schema.TABLES
                WHERE TABLE_SCHEMA = %s
                """,
                (BENCH_DB,),
            )
            for row in cur.fetchall():
                if row[0] in tables:
                    out[row[0]] = {
                        "table_mb": round(float(row[1]), 2),
                        "index_mb": round(float(row[2]), 2),
                        "total_mb": round(float(row[3]), 2),
                        "data_free_mb": round(float(row[4]), 2),
                    }
    return out


def create_schema_and_load(engine: str, inst, csv_dir: str) -> Dict[str, Any]:
    conn = inst.connect()
    sampler = MemorySampler(inst.pid, interval_sec=0.25)
    sampler.start()

    with conn.cursor() as cur:
        if engine == "postgresql":
            cur.execute("CREATE EXTENSION IF NOT EXISTS pg_trgm;")
            cur.execute("""
                CREATE TABLE users (
                    id BIGINT PRIMARY KEY,
                    email VARCHAR(120) UNIQUE NOT NULL,
                    name VARCHAR(80) NOT NULL,
                    region VARCHAR(24) NOT NULL,
                    tier VARCHAR(16) NOT NULL,
                    created_at TIMESTAMP NOT NULL,
                    profile JSONB NOT NULL
                );
                CREATE TABLE products (
                    id BIGINT PRIMARY KEY,
                    sku VARCHAR(32) UNIQUE NOT NULL,
                    category VARCHAR(32) NOT NULL,
                    title VARCHAR(160) NOT NULL,
                    price_cents INT NOT NULL,
                    stock INT NOT NULL,
                    attributes JSONB NOT NULL
                );
                CREATE TABLE orders (
                    id BIGINT PRIMARY KEY,
                    user_id BIGINT NOT NULL,
                    product_id BIGINT NOT NULL,
                    status VARCHAR(16) NOT NULL,
                    quantity SMALLINT NOT NULL,
                    total_cents INT NOT NULL,
                    region VARCHAR(24) NOT NULL,
                    created_at TIMESTAMP NOT NULL,
                    updated_at TIMESTAMP NOT NULL,
                    note VARCHAR(160) NOT NULL,
                    metadata JSONB NOT NULL
                );
                CREATE TABLE bench_mvcc (
                    id BIGINT PRIMARY KEY,
                    cat_id INT NOT NULL,
                    counter INT NOT NULL,
                    payload VARCHAR(260) NOT NULL
                );
                CREATE TABLE orders_write_test (
                    id BIGSERIAL PRIMARY KEY,
                    user_id BIGINT NOT NULL,
                    product_id BIGINT NOT NULL,
                    status VARCHAR(16) NOT NULL,
                    total_cents INT NOT NULL,
                    note VARCHAR(160) NOT NULL,
                    created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
                );
                CREATE TABLE orders_rw_log (
                    id BIGSERIAL PRIMARY KEY,
                    worker_id INT NOT NULL,
                    order_ref BIGINT NOT NULL,
                    amount INT NOT NULL,
                    created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
                );
            """)
            conn.commit()
        else:
            ddl = [
                """
                CREATE TABLE users (
                    id BIGINT PRIMARY KEY,
                    email VARCHAR(120) UNIQUE NOT NULL,
                    name VARCHAR(80) NOT NULL,
                    region VARCHAR(24) NOT NULL,
                    tier VARCHAR(16) NOT NULL,
                    created_at DATETIME NOT NULL,
                    profile JSON NOT NULL
                ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci
                """,
                """
                CREATE TABLE products (
                    id BIGINT PRIMARY KEY,
                    sku VARCHAR(32) UNIQUE NOT NULL,
                    category VARCHAR(32) NOT NULL,
                    title VARCHAR(160) NOT NULL,
                    price_cents INT NOT NULL,
                    stock INT NOT NULL,
                    attributes JSON NOT NULL
                ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci
                """,
                """
                CREATE TABLE orders (
                    id BIGINT PRIMARY KEY,
                    user_id BIGINT NOT NULL,
                    product_id BIGINT NOT NULL,
                    status VARCHAR(16) NOT NULL,
                    quantity SMALLINT NOT NULL,
                    total_cents INT NOT NULL,
                    region VARCHAR(24) NOT NULL,
                    created_at DATETIME NOT NULL,
                    updated_at DATETIME NOT NULL,
                    note VARCHAR(160) NOT NULL,
                    metadata JSON NOT NULL
                ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci
                """,
                """
                CREATE TABLE bench_mvcc (
                    id BIGINT PRIMARY KEY,
                    cat_id INT NOT NULL,
                    counter INT NOT NULL,
                    payload VARCHAR(260) NOT NULL
                ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci
                """,
                """
                CREATE TABLE orders_write_test (
                    id BIGINT AUTO_INCREMENT PRIMARY KEY,
                    user_id BIGINT NOT NULL,
                    product_id BIGINT NOT NULL,
                    status VARCHAR(16) NOT NULL,
                    total_cents INT NOT NULL,
                    note VARCHAR(160) NOT NULL,
                    created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
                ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci
                """,
                """
                CREATE TABLE orders_rw_log (
                    id BIGINT AUTO_INCREMENT PRIMARY KEY,
                    worker_id INT NOT NULL,
                    order_ref BIGINT NOT NULL,
                    amount INT NOT NULL,
                    created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
                ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci
                """,
            ]
            for stmt in ddl:
                cur.execute(stmt)
            conn.commit()

    def load_csv(table: str, fname: str) -> float:
        path = os.path.join(csv_dir, fname)
        t0 = time.perf_counter()
        with conn.cursor() as cur:
            if engine == "postgresql":
                with open(path, "r", encoding="utf-8") as f:
                    cur.copy_expert(f"COPY {table} FROM STDIN WITH (FORMAT csv)", f)
            else:
                cur.execute(
                    f"""
                    LOAD DATA LOCAL INFILE '{path}'
                    INTO TABLE {table}
                    FIELDS TERMINATED BY ',' OPTIONALLY ENCLOSED BY '"' ESCAPED BY ''
                    LINES TERMINATED BY '\\r\\n'
                    """
                )
        conn.commit()
        return round((time.perf_counter() - t0) * 1000.0, 2)

    t_users = load_csv("users", "users.csv")
    t_products = load_csv("products", "products.csv")
    t_orders = load_csv("orders", "orders.csv")
    t_mvcc = load_csv("bench_mvcc", "bench_mvcc.csv")

    # Build secondary indexes after bulk load
    t_idx0 = time.perf_counter()
    with conn.cursor() as cur:
        idx_ddls = [
            "CREATE INDEX idx_orders_user_created ON orders (user_id, created_at)",
            "CREATE INDEX idx_orders_product ON orders (product_id)",
            "CREATE INDEX idx_orders_status ON orders (status)",
            "CREATE INDEX idx_orders_created ON orders (created_at)",
            "CREATE INDEX idx_users_region_tier ON users (region, tier)",
            "CREATE INDEX idx_products_cat ON products (category)",
            "CREATE INDEX idx_mvcc_cat ON bench_mvcc (cat_id)",
        ]
        for stmt in idx_ddls:
            cur.execute(stmt)
        conn.commit()
    t_idx_ms = round((time.perf_counter() - t_idx0) * 1000.0, 2)

    # Refresh statistics & visibility maps
    if engine == "postgresql":
        conn.autocommit = True
        with conn.cursor() as cur:
            for t in ("users", "products", "orders", "bench_mvcc"):
                cur.execute(f"VACUUM ANALYZE {t}")
        conn.autocommit = False
    else:
        with conn.cursor() as cur:
            for t in ("users", "products", "orders", "bench_mvcc"):
                cur.execute(f"ANALYZE TABLE {t}")
                cur.fetchall()
        conn.commit()

    mem_stats = sampler.stop()
    table_sizes = get_table_sizes_mb(engine, conn, ["users", "products", "orders", "bench_mvcc"])
    total_table_mb = round(sum(v["table_mb"] for v in table_sizes.values()), 2)
    total_index_mb = round(sum(v["index_mb"] for v in table_sizes.values()), 2)
    conn.close()

    return {
        "load_users_ms": t_users,
        "load_products_ms": t_products,
        "load_orders_ms": t_orders,
        "load_mvcc_ms": t_mvcc,
        "total_load_ms": round(t_users + t_products + t_orders + t_mvcc, 2),
        "orders_rows_per_sec": round(NUM_ORDERS / (t_orders / 1000.0), 2),
        "index_build_ms": t_idx_ms,
        "peak_memory": mem_stats,
        "table_sizes_mb": table_sizes,
        "core_data_mb": total_table_mb,
        "core_index_mb": total_index_mb,
        "core_total_mb": round(total_table_mb + total_index_mb, 2),
        "datadir_total_mb": dir_size_mb(inst.data_dir),
    }


def benchmark_connection_scaling(engine: str, inst, profile: str) -> Dict[str, Any]:
    # 1. Connection establishment latency (100 sequential connect -> SELECT 1 -> close)
    conn_lats = []
    for _ in range(100):
        t0 = time.perf_counter_ns()
        c = inst.connect()
        with c.cursor() as cur:
            cur.execute("SELECT 1")
            cur.fetchone()
        c.close()
        conn_lats.append((time.perf_counter_ns() - t0) / 1e6)

    # 2. Memory scaling with concurrent persistent connections
    levels = [1, 10, 25, 50, 90] if profile == "default" else [1, 10, 25, 50, 100, 150]
    time.sleep(0.8)
    baseline_0 = sample_process_tree(inst.pid)

    points = [{"connections": 0, "bare": baseline_0, "warm": baseline_0}]
    open_conns = []
    try:
        for target_n in levels:
            while len(open_conns) < target_n:
                c = inst.connect()
                with c.cursor() as cur:
                    cur.execute("SELECT 1")
                    cur.fetchone()
                c.commit()
                open_conns.append(c)
            time.sleep(0.35)
            bare_snap = sample_process_tree(inst.pid)

            # Touch all 3 main tables on every connection so backend catalog/table caches populate
            for idx, c in enumerate(open_conns):
                with c.cursor() as cur:
                    oid = (idx * 97 + 1) % NUM_ORDERS + 1
                    uid = (idx * 31 + 1) % NUM_USERS + 1
                    pid = (idx * 13 + 1) % NUM_PRODUCTS + 1
                    cur.execute("SELECT total_cents FROM orders WHERE id = %s", (oid,))
                    cur.fetchone()
                    cur.execute("SELECT region FROM users WHERE id = %s", (uid,))
                    cur.fetchone()
                    cur.execute("SELECT price_cents FROM products WHERE id = %s", (pid,))
                    cur.fetchone()
                c.commit()
            time.sleep(0.35)
            warm_snap = sample_process_tree(inst.pid)
            points.append({
                "connections": target_n,
                "bare": bare_snap,
                "warm": warm_snap,
            })
    finally:
        for c in open_conns:
            try:
                c.close()
            except Exception:
                pass

    time.sleep(1.5)
    after_close = sample_process_tree(inst.pid)

    # Compute per-connection marginal PSS (from N=1 to max N)
    p1 = points[1]
    pmax = points[-1]
    dn = pmax["connections"] - p1["connections"]
    mb_per_conn_bare = round((pmax["bare"]["pss_mb"] - p1["bare"]["pss_mb"]) / dn, 3) if dn > 0 else 0.0
    mb_per_conn_warm = round((pmax["warm"]["pss_mb"] - p1["warm"]["pss_mb"]) / dn, 3) if dn > 0 else 0.0

    return {
        "connect_select1_close": summarize_latencies_ms(conn_lats),
        "scaling_points": points,
        "after_close": after_close,
        "marginal_pss_mb_per_conn_bare": mb_per_conn_bare,
        "marginal_pss_mb_per_conn_warm": mb_per_conn_warm,
    }


def benchmark_oltp_single(engine: str, inst) -> Dict[str, Any]:
    rng = random.Random(101)
    conn = inst.connect()

    # Warm up cache lightly with realistic access
    with conn.cursor() as cur:
        cur.execute("SELECT COUNT(*), SUM(total_cents) FROM orders WHERE id <= 50000")
        cur.fetchone()
        cur.execute("SELECT COUNT(*) FROM users")
        cur.fetchone()
        cur.execute("SELECT COUNT(*) FROM products")
        cur.fetchone()
    conn.commit()

    results = {}

    # 1. Primary Key Point Lookup (3,000 random queries)
    pk_ids = [rng.randint(1, NUM_ORDERS) for _ in range(3000)]
    lats = []
    t0 = time.perf_counter()
    with conn.cursor() as cur:
        for oid in pk_ids:
            q0 = time.perf_counter_ns()
            cur.execute("SELECT id, user_id, product_id, status, total_cents, note FROM orders WHERE id = %s", (oid,))
            cur.fetchone()
            lats.append((time.perf_counter_ns() - q0) / 1e6)
    conn.commit()
    results["pk_point_lookup"] = summarize_latencies_ms(lats, time.perf_counter() - t0)

    # 2. Primary Key Range Scan of 200 rows (1,000 random ranges)
    range_starts = [rng.randint(1, NUM_ORDERS - 250) for _ in range(1000)]
    lats = []
    t0 = time.perf_counter()
    with conn.cursor() as cur:
        for s in range_starts:
            q0 = time.perf_counter_ns()
            cur.execute("SELECT id, user_id, total_cents, status FROM orders WHERE id BETWEEN %s AND %s", (s, s + 199))
            cur.fetchall()
            lats.append((time.perf_counter_ns() - q0) / 1e6)
    conn.commit()
    results["pk_range_scan_200"] = summarize_latencies_ms(lats, time.perf_counter() - t0)

    # 3. Secondary Index Lookup (1,500 random users, fetching non-indexed columns -> heap vs PK double lookup)
    sec_uids = [rng.randint(1, NUM_USERS) for _ in range(1500)]
    lats = []
    t0 = time.perf_counter()
    with conn.cursor() as cur:
        for uid in sec_uids:
            q0 = time.perf_counter_ns()
            cur.execute("SELECT id, product_id, total_cents, status FROM orders WHERE user_id = %s", (uid,))
            cur.fetchall()
            lats.append((time.perf_counter_ns() - q0) / 1e6)
    conn.commit()
    results["secondary_idx_lookup"] = summarize_latencies_ms(lats, time.perf_counter() - t0)

    # 4. Covering / Index-Only Scan (1,500 random users)
    cov_uids = [rng.randint(1, NUM_USERS) for _ in range(1500)]
    lats = []
    t0 = time.perf_counter()
    with conn.cursor() as cur:
        for uid in cov_uids:
            q0 = time.perf_counter_ns()
            cur.execute(
                "SELECT user_id, created_at FROM orders WHERE user_id = %s AND created_at >= '2025-01-01 00:00:00'",
                (uid,),
            )
            cur.fetchall()
            lats.append((time.perf_counter_ns() - q0) / 1e6)
    conn.commit()
    results["covering_idx_lookup"] = summarize_latencies_ms(lats, time.perf_counter() - t0)

    # 5. Single-row ACID INSERT (400 individual committed transactions)
    lats = []
    t0 = time.perf_counter()
    with conn.cursor() as cur:
        for i in range(400):
            q0 = time.perf_counter_ns()
            cur.execute(
                "INSERT INTO orders_write_test (user_id, product_id, status, total_cents, note) VALUES (%s, %s, %s, %s, %s)",
                ((i % NUM_USERS) + 1, (i % NUM_PRODUCTS) + 1, "paid", 1500 + i, f"single-acid-{i}"),
            )
            conn.commit()
            lats.append((time.perf_counter_ns() - q0) / 1e6)
    results["single_insert_acid"] = summarize_latencies_ms(lats, time.perf_counter() - t0)

    # 6. Batch INSERT (20 batches x 1,000 rows = 20,000 rows)
    lats = []
    t0 = time.perf_counter()
    with conn.cursor() as cur:
        for b in range(20):
            rows = [
                ((b * 1000 + i) % NUM_USERS + 1, (i % NUM_PRODUCTS) + 1, "paid", 2000 + i, f"batch-{b}-{i}")
                for i in range(1000)
            ]
            q0 = time.perf_counter_ns()
            if engine == "postgresql":
                psycopg2.extras.execute_values(
                    cur,
                    "INSERT INTO orders_write_test (user_id, product_id, status, total_cents, note) VALUES %s",
                    rows,
                    page_size=1000,
                )
            else:
                cur.executemany(
                    "INSERT INTO orders_write_test (user_id, product_id, status, total_cents, note) VALUES (%s, %s, %s, %s, %s)",
                    rows,
                )
            conn.commit()
            lats.append((time.perf_counter_ns() - q0) / 1e6)
    elapsed_batch = time.perf_counter() - t0
    batch_res = summarize_latencies_ms(lats, elapsed_batch)
    batch_res["rows_per_sec"] = round(20_000 / elapsed_batch, 2)
    results["batch_insert_1000"] = batch_res

    # 7. Point UPDATE on non-indexed column (500 ACID commits)
    upd_ids = [rng.randint(1, NUM_ORDERS) for _ in range(500)]
    lats = []
    t0 = time.perf_counter()
    with conn.cursor() as cur:
        for oid in upd_ids:
            q0 = time.perf_counter_ns()
            cur.execute("UPDATE orders SET total_cents = total_cents + 1 WHERE id = %s", (oid,))
            conn.commit()
            lats.append((time.perf_counter_ns() - q0) / 1e6)
    results["point_update_non_indexed"] = summarize_latencies_ms(lats, time.perf_counter() - t0)

    # 8. Point UPDATE on indexed column `status` (500 ACID commits)
    upd_idx_ids = [rng.randint(1, NUM_ORDERS) for _ in range(500)]
    statuses = ["paid", "shipped", "delivered"]
    lats = []
    t0 = time.perf_counter()
    with conn.cursor() as cur:
        for i, oid in enumerate(upd_idx_ids):
            q0 = time.perf_counter_ns()
            cur.execute("UPDATE orders SET status = %s WHERE id = %s", (statuses[i % 3], oid))
            conn.commit()
            lats.append((time.perf_counter_ns() - q0) / 1e6)
    results["point_update_indexed"] = summarize_latencies_ms(lats, time.perf_counter() - t0)

    conn.close()
    return results


def benchmark_seq_vs_uuid_pk(engine: str, inst, csv_dir: str) -> Dict[str, Any]:
    rows_seq = []
    rows_uuid = []
    with open(os.path.join(csv_dir, "bench_uuids.csv"), "r", encoding="utf-8") as f:
        for r in csv.reader(f):
            rid, ustr, val, payload = int(r[0]), r[1], int(r[2]), r[3]
            rows_seq.append((rid, val, payload))
            rows_uuid.append((ustr, val, payload))

    conn = inst.connect()
    with conn.cursor() as cur:
        if engine == "postgresql":
            cur.execute("DROP TABLE IF EXISTS bench_seq_pk, bench_uuid_char_pk, bench_uuid_native_pk")
            cur.execute("CREATE TABLE bench_seq_pk (id BIGINT PRIMARY KEY, val INT NOT NULL, payload VARCHAR(100) NOT NULL)")
            cur.execute("CREATE TABLE bench_uuid_char_pk (id CHAR(36) PRIMARY KEY, val INT NOT NULL, payload VARCHAR(100) NOT NULL)")
            cur.execute("CREATE TABLE bench_uuid_native_pk (id UUID PRIMARY KEY, val INT NOT NULL, payload VARCHAR(100) NOT NULL)")
        else:
            cur.execute("DROP TABLE IF EXISTS bench_seq_pk, bench_uuid_char_pk")
            cur.execute("CREATE TABLE bench_seq_pk (id BIGINT PRIMARY KEY, val INT NOT NULL, payload VARCHAR(100) NOT NULL) ENGINE=InnoDB")
            cur.execute("CREATE TABLE bench_uuid_char_pk (id CHAR(36) PRIMARY KEY, val INT NOT NULL, payload VARCHAR(100) NOT NULL) ENGINE=InnoDB")
    conn.commit()

    def run_insert(table: str, data: List[Tuple]) -> Dict[str, Any]:
        batch = 500
        lats = []
        t0 = time.perf_counter()
        with conn.cursor() as cur:
            for i in range(0, len(data), batch):
                chunk = data[i:i + batch]
                q0 = time.perf_counter_ns()
                if engine == "postgresql":
                    psycopg2.extras.execute_values(
                        cur, f"INSERT INTO {table} (id, val, payload) VALUES %s", chunk, page_size=batch
                    )
                else:
                    cur.executemany(f"INSERT INTO {table} (id, val, payload) VALUES (%s, %s, %s)", chunk)
                conn.commit()
                lats.append((time.perf_counter_ns() - q0) / 1e6)
        elapsed = time.perf_counter() - t0
        s = summarize_latencies_ms(lats, elapsed)
        s["total_ms"] = round(elapsed * 1000.0, 2)
        s["rows_per_sec"] = round(len(data) / elapsed, 2)
        return s

    res_seq = run_insert("bench_seq_pk", rows_seq)
    res_uuid_char = run_insert("bench_uuid_char_pk", rows_uuid)
    tables = ["bench_seq_pk", "bench_uuid_char_pk"]
    res_uuid_native = None
    if engine == "postgresql":
        res_uuid_native = run_insert("bench_uuid_native_pk", rows_uuid)
        tables.append("bench_uuid_native_pk")

    sizes = get_table_sizes_mb(engine, conn, tables)
    res_seq["size_mb"] = sizes["bench_seq_pk"]
    res_uuid_char["size_mb"] = sizes["bench_uuid_char_pk"]
    out = {
        "sequential_bigint_pk": res_seq,
        "random_uuid_char36_pk": res_uuid_char,
        "uuid_slowdown_ratio": round(res_uuid_char["total_ms"] / res_seq["total_ms"], 2),
    }
    if res_uuid_native:
        res_uuid_native["size_mb"] = sizes["bench_uuid_native_pk"]
        out["pg_random_uuid_native_pk"] = res_uuid_native
    conn.close()
    return out


def benchmark_mvcc_bloat(engine: str, inst) -> Dict[str, Any]:
    """
    Stress test MVCC UPDATE behavior on bench_mvcc (50,000 rows):
    - Phase 1: 30,000 updates on non-indexed `counter` across hot IDs 1..3000 (PG HOT eligible)
    - Phase 2: 30,000 updates on indexed `cat_id` across hot IDs 1..3000 (PG non-HOT -> heap+index bloat)
    - Phase 3: Maintenance (VACUUM / VACUUM FULL vs OPTIMIZE TABLE) & space reclamation
    """
    conn = inst.connect()
    size_initial = get_table_sizes_mb(engine, conn, ["bench_mvcc"])["bench_mvcc"]

    def pg_mvcc_stats():
        if engine != "postgresql":
            return None
        with conn.cursor() as cur:
            cur.execute("""
                SELECT n_tup_upd, n_tup_hot_upd, n_live_tup, n_dead_tup
                FROM pg_stat_user_tables WHERE relname = 'bench_mvcc'
            """)
            r = cur.fetchone()
            return {"n_tup_upd": r[0], "n_tup_hot_upd": r[1], "n_live_tup": r[2], "n_dead_tup": r[3]}

    # Phase 1: 10 rounds x 3,000 hot rows = 30,000 updates on non-indexed `counter`
    # Committed in batches of 100 rows/tx (300 commits) to stress MVCC versions quickly
    lats_non_idx = []
    t0 = time.perf_counter()
    with conn.cursor() as cur:
        for rnd in range(10):
            for start_id in range(1, 3001, 100):
                q0 = time.perf_counter_ns()
                cur.execute(
                    "UPDATE bench_mvcc SET counter = counter + 1 WHERE id BETWEEN %s AND %s",
                    (start_id, start_id + 99),
                )
                conn.commit()
                lats_non_idx.append((time.perf_counter_ns() - q0) / 1e6)
    elapsed1 = time.perf_counter() - t0
    size_after_non_idx = get_table_sizes_mb(engine, conn, ["bench_mvcc"])["bench_mvcc"]
    pg_stats_p1 = pg_mvcc_stats()

    # Phase 2: 10 rounds x 3,000 hot rows = 30,000 updates on indexed `cat_id`
    lats_idx = []
    t0 = time.perf_counter()
    with conn.cursor() as cur:
        for rnd in range(10):
            for start_id in range(1, 3001, 100):
                q0 = time.perf_counter_ns()
                cur.execute(
                    "UPDATE bench_mvcc SET cat_id = MOD(cat_id + 1, 100) + 1 WHERE id BETWEEN %s AND %s",
                    (start_id, start_id + 99),
                )
                conn.commit()
                lats_idx.append((time.perf_counter_ns() - q0) / 1e6)
    elapsed2 = time.perf_counter() - t0
    time.sleep(0.5)
    size_after_idx = get_table_sizes_mb(engine, conn, ["bench_mvcc"])["bench_mvcc"]
    pg_stats_p2 = pg_mvcc_stats()

    # Phase 3: Maintenance
    maint = {}
    if engine == "postgresql":
        conn.commit()
        conn.autocommit = True
        with conn.cursor() as cur:
            tv0 = time.perf_counter()
            cur.execute("VACUUM ANALYZE bench_mvcc")
            maint["vacuum_ms"] = round((time.perf_counter() - tv0) * 1000.0, 2)
        maint["size_after_vacuum_mb"] = get_table_sizes_mb(engine, conn, ["bench_mvcc"])["bench_mvcc"]

        with conn.cursor() as cur:
            tvf0 = time.perf_counter()
            cur.execute("VACUUM FULL ANALYZE bench_mvcc")
            maint["vacuum_full_ms"] = round((time.perf_counter() - tvf0) * 1000.0, 2)
        maint["size_after_vacuum_full_mb"] = get_table_sizes_mb(engine, conn, ["bench_mvcc"])["bench_mvcc"]
        conn.autocommit = False
    else:
        with conn.cursor() as cur:
            to0 = time.perf_counter()
            cur.execute("OPTIMIZE TABLE bench_mvcc")
            cur.fetchall()
            maint["optimize_table_ms"] = round((time.perf_counter() - to0) * 1000.0, 2)
        conn.commit()
        maint["size_after_optimize_mb"] = get_table_sizes_mb(engine, conn, ["bench_mvcc"])["bench_mvcc"]

    conn.close()

    p1 = summarize_latencies_ms(lats_non_idx, elapsed1)
    p1["total_ms"] = round(elapsed1 * 1000.0, 2)
    p1["rows_updated_per_sec"] = round(30_000 / elapsed1, 2)

    p2 = summarize_latencies_ms(lats_idx, elapsed2)
    p2["total_ms"] = round(elapsed2 * 1000.0, 2)
    p2["rows_updated_per_sec"] = round(30_000 / elapsed2, 2)

    return {
        "size_initial_mb": size_initial,
        "phase1_non_indexed_30k": p1,
        "size_after_phase1_mb": size_after_non_idx,
        "pg_stats_after_phase1": pg_stats_p1,
        "phase2_indexed_30k": p2,
        "size_after_phase2_mb": size_after_idx,
        "pg_stats_after_phase2": pg_stats_p2,
        "bloat_ratio_after_updates": round(size_after_idx["total_mb"] / size_initial["total_mb"], 2),
        "maintenance": maint,
    }


def benchmark_analytical(engine: str, inst) -> Tuple[Dict[str, Any], Dict[str, str]]:
    if engine == "postgresql":
        ym_expr = "to_char(o.created_at, 'YYYY-MM')"
    else:
        ym_expr = "DATE_FORMAT(o.created_at, '%%Y-%%m')"

    queries = {
        "q1_count_star": {
            "label": "全件 COUNT(*) (50万行)",
            "sql": "SELECT COUNT(*) FROM orders",
        },
        "q2_join_group": {
            "label": "3テーブル JOIN + GROUP BY + ORDER BY",
            "sql": """
                SELECT p.category, u.region, COUNT(*) AS order_cnt,
                       SUM(o.total_cents) AS revenue, ROUND(AVG(o.total_cents), 2) AS avg_order
                FROM orders o
                JOIN users u ON o.user_id = u.id
                JOIN products p ON o.product_id = p.id
                WHERE o.status IN ('paid', 'shipped', 'delivered')
                  AND o.created_at >= '2025-01-01 00:00:00'
                GROUP BY p.category, u.region
                ORDER BY revenue DESC
                LIMIT 25
            """,
        },
        "q3_window_rolling": {
            "label": "CTE + Window関数 (RANK & 3ヶ月移動平均)",
            "sql": f"""
                WITH monthly AS (
                    SELECT p.category, {ym_expr} AS ym, SUM(o.total_cents) AS rev
                    FROM orders o
                    JOIN products p ON o.product_id = p.id
                    WHERE o.status = 'delivered'
                    GROUP BY p.category, {ym_expr}
                )
                SELECT category, ym, rev,
                       RANK() OVER (PARTITION BY ym ORDER BY rev DESC) AS cat_rank,
                       ROUND(AVG(rev) OVER (
                           PARTITION BY category ORDER BY ym
                           ROWS BETWEEN 2 PRECEDING AND CURRENT ROW
                       ), 2) AS ma3_rev
                FROM monthly
                ORDER BY ym DESC, cat_rank ASC
                LIMIT 36
            """,
        },
        "q4_cohort_cte": {
            "label": "多段CTE + HAVING + VIP顧客コホート集計",
            "sql": """
                WITH user_stats AS (
                    SELECT user_id, COUNT(*) AS cnt, SUM(total_cents) AS spend
                    FROM orders
                    WHERE status = 'delivered'
                    GROUP BY user_id
                    HAVING COUNT(*) >= 15
                )
                SELECT u.tier, u.region, COUNT(*) AS vip_users,
                       SUM(s.spend) AS total_vip_spend, ROUND(AVG(s.cnt), 2) AS avg_orders
                FROM user_stats s
                JOIN users u ON u.id = s.user_id
                GROUP BY u.tier, u.region
                ORDER BY total_vip_spend DESC
            """,
        },
        "q5_parallel_heavy_agg": {
            "label": "全表スキャン重集計 (Parallel Query 検証)",
            "sql": """
                SELECT region, status, COUNT(*) AS cnt,
                       SUM(total_cents) AS total_rev,
                       ROUND(AVG(quantity), 4) AS avg_qty,
                       MAX(total_cents) AS max_order
                FROM orders
                GROUP BY region, status
                ORDER BY total_rev DESC
            """,
        },
    }

    conn = inst.connect()
    results = {}
    plans = {}

    for qid, qinfo in queries.items():
        sql = qinfo["sql"].strip()
        # Note: psycopg2 doesn't interpret %% when no params are passed; pymysql does not either.
        sql_exec = sql.replace("%%", "%")
        # 1 warmup run
        with conn.cursor() as cur:
            cur.execute(sql_exec)
            rows = cur.fetchall()
        conn.commit()

        # 5 measured runs + memory tracking
        sampler = MemorySampler(inst.pid, interval_sec=0.1)
        sampler.start()
        lats = []
        for _ in range(5):
            q0 = time.perf_counter_ns()
            with conn.cursor() as cur:
                cur.execute(sql_exec)
                rows = cur.fetchall()
            lats.append((time.perf_counter_ns() - q0) / 1e6)
        conn.commit()
        mem = sampler.stop()

        # Capture EXPLAIN ANALYZE
        with conn.cursor() as cur:
            if engine == "postgresql":
                cur.execute(f"EXPLAIN (ANALYZE, BUFFERS) {sql_exec}")
                plan_lines = [r[0] for r in cur.fetchall()]
            else:
                cur.execute(f"EXPLAIN ANALYZE {sql_exec}")
                plan_lines = [r[0] for r in cur.fetchall()]
        conn.commit()
        plans[qid] = "\n".join(plan_lines)

        # Deterministic checksum of first row / row count for cross-engine verification
        first_row_sig = [str(x) for x in rows[0]] if rows else []
        s = summarize_latencies_ms(lats)
        s["label"] = qinfo["label"]
        s["row_count"] = len(rows)
        s["first_row_sample"] = first_row_sig
        s["peak_pss_mb"] = mem.get("peak_pss_mb", 0.0)
        results[qid] = s

    conn.close()
    return results, plans


def benchmark_json_and_text(engine: str, inst) -> Dict[str, Any]:
    conn = inst.connect()
    out = {}

    # 1. Unindexed JSON filter on 500,000 orders (channel=ios AND coupon=VIP20)
    if engine == "postgresql":
        q_json_unidx = "SELECT COUNT(*), COALESCE(SUM(total_cents), 0) FROM orders WHERE metadata->>'channel' = 'ios' AND metadata->>'coupon' = 'VIP20'"
        q_json_array_unidx = "SELECT COUNT(*) FROM orders WHERE metadata @> '{\"flags\":[\"express\",\"b2b\"]}'::jsonb"
    else:
        q_json_unidx = "SELECT COUNT(*), COALESCE(SUM(total_cents), 0) FROM orders WHERE JSON_UNQUOTE(JSON_EXTRACT(metadata, '$.channel')) = 'ios' AND JSON_UNQUOTE(JSON_EXTRACT(metadata, '$.coupon')) = 'VIP20'"
        q_json_array_unidx = "SELECT COUNT(*) FROM orders WHERE JSON_CONTAINS(metadata->'$.flags', '\"express\"') AND JSON_CONTAINS(metadata->'$.flags', '\"b2b\"')"

    def time_query(sql: str, runs: int = 5) -> Dict[str, Any]:
        with conn.cursor() as cur:
            cur.execute(sql)
            res = cur.fetchone()
        conn.commit()
        lats = []
        for _ in range(runs):
            q0 = time.perf_counter_ns()
            with conn.cursor() as cur:
                cur.execute(sql)
                res = cur.fetchone()
            lats.append((time.perf_counter_ns() - q0) / 1e6)
        conn.commit()
        s = summarize_latencies_ms(lats)
        s["result"] = [int(x) if x is not None else 0 for x in res]
        return s

    out["json_kv_unindexed"] = time_query(q_json_unidx, runs=5)
    out["json_array_unindexed"] = time_query(q_json_array_unidx, runs=5)

    # 2. Build JSON Indexes (PG: single GIN jsonb_path_ops; MySQL: generated cols B-Tree + Multi-Valued Index)
    size_before = get_table_sizes_mb(engine, conn, ["orders"])["orders"]["index_mb"]
    t0 = time.perf_counter()
    with conn.cursor() as cur:
        if engine == "postgresql":
            cur.execute("CREATE INDEX idx_orders_meta_gin ON orders USING GIN (metadata jsonb_path_ops)")
            conn.commit()
        else:
            cur.execute("""
                ALTER TABLE orders
                  ADD COLUMN meta_channel VARCHAR(16) GENERATED ALWAYS AS (JSON_UNQUOTE(JSON_EXTRACT(metadata, '$.channel'))) VIRTUAL,
                  ADD COLUMN meta_coupon VARCHAR(24) GENERATED ALWAYS AS (JSON_UNQUOTE(JSON_EXTRACT(metadata, '$.coupon'))) VIRTUAL,
                  ADD INDEX idx_orders_meta_ch_cp (meta_channel, meta_coupon),
                  ADD INDEX idx_orders_meta_flags ((CAST(metadata->'$.flags' AS CHAR(20) ARRAY)))
            """)
            conn.commit()
    json_idx_build_ms = round((time.perf_counter() - t0) * 1000.0, 2)
    size_after = get_table_sizes_mb(engine, conn, ["orders"])["orders"]["index_mb"]
    out["json_index_build_ms"] = json_idx_build_ms
    out["json_index_size_delta_mb"] = round(max(0.0, size_after - size_before), 2)

    if engine == "postgresql":
        q_json_idx = "SELECT COUNT(*), COALESCE(SUM(total_cents), 0) FROM orders WHERE metadata @> '{\"channel\":\"ios\",\"coupon\":\"VIP20\"}'::jsonb"
        q_json_arr_idx = "SELECT COUNT(*) FROM orders WHERE metadata @> '{\"flags\":[\"express\",\"b2b\"]}'::jsonb"
    else:
        q_json_idx = "SELECT COUNT(*), COALESCE(SUM(total_cents), 0) FROM orders WHERE meta_channel = 'ios' AND meta_coupon = 'VIP20'"
        q_json_arr_idx = "SELECT COUNT(*) FROM orders WHERE 'express' MEMBER OF (metadata->'$.flags') AND 'b2b' MEMBER OF (metadata->'$.flags')"

    out["json_kv_indexed"] = time_query(q_json_idx, runs=25)
    out["json_array_indexed"] = time_query(q_json_arr_idx, runs=25)

    # 3. Substring / Text Pattern Search on 500,000 orders.note (matches 111 selective rows)
    q_like = "SELECT COUNT(*) FROM orders WHERE note LIKE '%Order #4821%'"
    out["text_like_unindexed"] = time_query(q_like, runs=5)

    t0 = time.perf_counter()
    with conn.cursor() as cur:
        if engine == "postgresql":
            cur.execute("CREATE INDEX idx_orders_note_trgm ON orders USING GIN (note gin_trgm_ops)")
            conn.commit()
        else:
            cur.execute("CREATE FULLTEXT INDEX idx_orders_note_ft ON orders (note)")
            conn.commit()
    text_idx_build_ms = round((time.perf_counter() - t0) * 1000.0, 2)
    out["text_index_build_ms"] = text_idx_build_ms

    if engine == "postgresql":
        out["text_indexed_search"] = time_query(q_like, runs=25)
        out["text_index_type"] = "pg_trgm GIN (supports arbitrary LIKE '%...%')"
    else:
        # MySQL FULLTEXT cannot accelerate LIKE '%...%', so measure FULLTEXT MATCH AGAINST (+4821* matches same 111 rows)
        q_ft = "SELECT COUNT(*) FROM orders WHERE MATCH(note) AGAINST('+4821*' IN BOOLEAN MODE)"
        out["text_indexed_search"] = time_query(q_ft, runs=25)
        out["text_like_with_ft_index"] = time_query(q_like, runs=3)
        out["text_index_type"] = "InnoDB FULLTEXT (word token MATCH AGAINST; LIKE '%...%' stays full scan)"

    conn.close()
    return out


def _conc_worker_proc(args: Tuple[str, int, str, int, int, float, float]) -> Tuple[List[float], int]:
    """Top-level OS-process worker avoiding Python GIL bottlenecks."""
    engine, port, mode, wid, n_clients, start_ts, end_ts = args
    if engine == "postgresql":
        c = psycopg2.connect(host="127.0.0.1", port=port, user="postgres", dbname=BENCH_DB)
    else:
        c = MySQLdb.connect(host="127.0.0.1", port=port, user="root", passwd="", db=BENCH_DB, charset="utf8mb4", autocommit=False)

    rng = random.Random(5000 + wid * 31 + n_clients)
    lats: List[float] = []
    errs = 0

    try:
        with c.cursor() as cur:
            # Warmup until synchronized start timestamp
            while time.time() < start_ts:
                cur.execute("SELECT total_cents FROM orders WHERE id = %s", (rng.randint(1, NUM_ORDERS),))
                cur.fetchone()
                c.commit()

            while time.time() < end_ts:
                q0 = time.perf_counter_ns()
                try:
                    if mode == "read_only":
                        if rng.random() < 0.70:
                            cur.execute(
                                "SELECT id, user_id, total_cents, status FROM orders WHERE id = %s",
                                (rng.randint(1, NUM_ORDERS),),
                            )
                            cur.fetchone()
                        else:
                            cur.execute(
                                "SELECT id, total_cents, status FROM orders WHERE user_id = %s LIMIT 10",
                                (rng.randint(1, NUM_USERS),),
                            )
                            cur.fetchall()
                        c.commit()
                    else:
                        r = rng.random()
                        if r < 0.70:
                            cur.execute(
                                "SELECT id, user_id, total_cents, status FROM orders WHERE id = %s",
                                (rng.randint(1, NUM_ORDERS),),
                            )
                            cur.fetchone()
                        elif r < 0.90:
                            oid = rng.randint(1, NUM_ORDERS)
                            cur.execute("UPDATE orders SET total_cents = total_cents + 1 WHERE id = %s", (oid,))
                        else:
                            cur.execute(
                                "INSERT INTO orders_rw_log (worker_id, order_ref, amount) VALUES (%s, %s, %s)",
                                (wid, rng.randint(1, NUM_ORDERS), rng.randint(100, 9999)),
                            )
                        c.commit()
                    lats.append((time.perf_counter_ns() - q0) / 1e6)
                except Exception:
                    errs += 1
                    try:
                        c.rollback()
                    except Exception:
                        pass
    finally:
        try:
            c.close()
        except Exception:
            pass
    return lats, errs


def benchmark_concurrency(engine: str, inst, duration_sec: float = 5.0) -> Dict[str, Any]:
    levels = [1, 4, 8, 16, 32]
    modes = ["read_only", "mixed_rw"]
    out = {}

    for mode in modes:
        mode_results = []
        for n_clients in levels:
            warmup_lead = 1.6 if n_clients >= 16 else 1.0
            start_ts = time.time() + warmup_lead
            end_ts = start_ts + duration_sec
            worker_args = [
                (engine, inst.port, mode, wid, n_clients, start_ts, end_ts)
                for wid in range(n_clients)
            ]

            sampler = MemorySampler(inst.pid, interval_sec=0.25)
            with concurrent.futures.ProcessPoolExecutor(max_workers=n_clients) as ex:
                futs = [ex.submit(_conc_worker_proc, wa) for wa in worker_args]
                sleep_to_start = start_ts - time.time()
                if sleep_to_start > 0:
                    time.sleep(sleep_to_start)
                cpu0 = read_cpu_jiffies(inst.pid)
                t0 = time.perf_counter()
                sampler.start()
                sleep_cpu = (end_ts - 0.15) - time.time()
                if sleep_cpu > 0:
                    time.sleep(sleep_cpu)
                cpu1 = read_cpu_jiffies(inst.pid)
                cpu_elapsed = time.perf_counter() - t0
                sleep_rem = end_ts - time.time()
                if sleep_rem > 0:
                    time.sleep(sleep_rem)
                elapsed = time.perf_counter() - t0
                mem = sampler.stop()

                all_lats = []
                total_errs = 0
                for fut in futs:
                    ls, e = fut.result()
                    all_lats.extend(ls)
                    total_errs += e

            cpu_sec = max(0.0, (cpu1 - cpu0) / float(CLK_TCK))
            cpu_cores_used = round(cpu_sec / cpu_elapsed, 2) if cpu_elapsed > 0 else 0.0

            summary = summarize_latencies_ms(all_lats, elapsed)
            summary["clients"] = n_clients
            summary["duration_sec"] = round(elapsed, 2)
            summary["errors"] = total_errs
            summary["peak_pss_mb"] = mem.get("peak_pss_mb", 0.0)
            summary["peak_rss_sum_mb"] = mem.get("peak_rss_sum_mb", 0.0)
            summary["peak_processes"] = mem.get("peak_processes", 0)
            summary["peak_threads"] = mem.get("peak_threads", 0)
            summary["server_cpu_cores"] = cpu_cores_used
            mode_results.append(summary)
            print(
                f"  [{engine}/{mode}] c={n_clients:2d} -> {summary['ops_per_sec']:8.1f} ops/s | "
                f"p50={summary['p50_ms']:.2f}ms p95={summary['p95_ms']:.2f}ms p99={summary['p99_ms']:.2f}ms | "
                f"PSS={summary['peak_pss_mb']:.1f}MB CPU={cpu_cores_used:.2f}c",
                flush=True,
            )
        out[mode] = mode_results

    return out


def benchmark_durability_modes(base_dir: str) -> Dict[str, Any]:
    """
    Surgical ACID durability comparison:
    - PostgreSQL: synchronous_commit=on (default single WAL fsync) vs off (async)
    - MySQL: trx_commit=1 + sync_binlog=1 (default 2PC Redo+Binlog fsync)
             vs trx_commit=1 + skip-log-bin (single Redo fsync, apples-to-apples with PG WAL)
             vs trx_commit=2 + skip-log-bin (OS page cache flush)
    Runs 500 single-row ACID INSERT commits per mode.
    """
    print("\n=== Running Durability / Commit-Sync Mini-Benchmark ===", flush=True)
    res = {}

    def run_commits(conn, engine: str, n: int = 500) -> Dict[str, Any]:
        lats = []
        t0 = time.perf_counter()
        with conn.cursor() as cur:
            for i in range(n):
                q0 = time.perf_counter_ns()
                cur.execute("INSERT INTO dur_test (v, payload) VALUES (%s, %s)", (i, f"dur-{i}-" + "Z" * 80))
                conn.commit()
                lats.append((time.perf_counter_ns() - q0) / 1e6)
        return summarize_latencies_ms(lats, time.perf_counter() - t0)

    # PostgreSQL
    pg = PostgresInstance(base_dir, profile="tuned")
    pg.start()
    try:
        conn = pg.connect()
        with conn.cursor() as cur:
            cur.execute("DROP TABLE IF EXISTS dur_test; CREATE TABLE dur_test (id BIGSERIAL PRIMARY KEY, v INT, payload VARCHAR(120));")
        conn.commit()
        with conn.cursor() as cur:
            cur.execute("SET synchronous_commit = on")
        conn.commit()
        res["pg_sync_on"] = run_commits(conn, "postgresql", 500)

        with conn.cursor() as cur:
            cur.execute("SET synchronous_commit = off")
        conn.commit()
        res["pg_sync_off"] = run_commits(conn, "postgresql", 500)
        conn.close()
    finally:
        pg.stop()

    # MySQL with default binlog (trx=1, sync_binlog=1)
    my = MysqlInstance(base_dir, profile="tuned", disable_binlog=False)
    my.start()
    try:
        conn = my.connect()
        with conn.cursor() as cur:
            cur.execute("DROP TABLE IF EXISTS dur_test")
            cur.execute("CREATE TABLE dur_test (id BIGINT AUTO_INCREMENT PRIMARY KEY, v INT, payload VARCHAR(120)) ENGINE=InnoDB")
        conn.commit()
        res["mysql_trx1_binlog1"] = run_commits(conn, "mysql", 500)
        conn.close()
    finally:
        my.stop()

    # MySQL with skip-log-bin (trx=1 single redo fsync, and trx=2)
    my_nb = MysqlInstance(base_dir, profile="tuned", disable_binlog=True)
    my_nb.init()
    my_nb.start()
    try:
        conn = my_nb.connect()
        with conn.cursor() as cur:
            cur.execute("CREATE TABLE dur_test (id BIGINT AUTO_INCREMENT PRIMARY KEY, v INT, payload VARCHAR(120)) ENGINE=InnoDB")
        conn.commit()
        res["mysql_trx1_nobinlog"] = run_commits(conn, "mysql", 500)

        with conn.cursor() as cur:
            cur.execute("SET GLOBAL innodb_flush_log_at_trx_commit = 2")
        conn.commit()
        res["mysql_trx2_nobinlog"] = run_commits(conn, "mysql", 500)
        conn.close()
    finally:
        my_nb.stop()

    print("Durability TPS:", {k: v["ops_per_sec"] for k, v in res.items()}, flush=True)
    return res


def run_engine_profile(engine: str, profile: str, duration_sec: float = 5.0) -> Tuple[Dict[str, Any], Dict[str, str]]:
    print(f"\n============================================================", flush=True)
    print(f"Running {engine.upper()} ({profile})", flush=True)
    print(f"============================================================", flush=True)

    inst = PostgresInstance(BASE_DATA_DIR, profile=profile) if engine == "postgresql" else MysqlInstance(BASE_DATA_DIR, profile=profile)

    # 1. Init & cold startup + fresh idle memory
    t_init0 = time.perf_counter()
    inst.init()
    init_ms = round((time.perf_counter() - t_init0) * 1000.0, 2)

    t_start0 = time.perf_counter()
    inst.start()
    startup_ms = round((time.perf_counter() - t_start0) * 1000.0, 2)
    time.sleep(2.0)

    try:
        settings = inst.get_settings()
        idle_fresh = sample_process_tree(inst.pid)
        print(
            f"[idle_fresh] PSS={idle_fresh['pss_mb']}MB SumRSS={idle_fresh['rss_sum_mb']}MB "
            f"USS={idle_fresh['uss_private_mb']}MB procs={idle_fresh['processes']} threads={idle_fresh['threads']}",
            flush=True,
        )

        # 2. Schema + bulk load + indexes
        print("[1/7] Bulk loading 555k+ rows & building indexes...", flush=True)
        load_res = create_schema_and_load(engine, inst, CSV_DIR)
        print(
            f"  orders load={load_res['load_orders_ms']}ms ({load_res['orders_rows_per_sec']} rows/s) | "
            f"idx={load_res['index_build_ms']}ms | data+idx={load_res['core_total_mb']}MB",
            flush=True,
        )

        # Clean restart to measure idle memory after data loaded (before query cache fills)
        t_rs0 = time.perf_counter()
        inst.restart()
        restart_ms = round((time.perf_counter() - t_rs0) * 1000.0, 2)
        time.sleep(2.0)
        idle_loaded = sample_process_tree(inst.pid)
        print(f"[idle_loaded] PSS={idle_loaded['pss_mb']}MB restart={restart_ms}ms", flush=True)

        # 3. Connection establishment & memory scaling
        print("[2/7] Connection scaling & memory footprint...", flush=True)
        conn_res = benchmark_connection_scaling(engine, inst, profile)
        print(
            f"  connect p50={conn_res['connect_select1_close']['p50_ms']}ms | "
            f"marginal PSS/conn bare={conn_res['marginal_pss_mb_per_conn_bare']}MB warm={conn_res['marginal_pss_mb_per_conn_warm']}MB",
            flush=True,
        )

        # 4. Single-thread core OLTP
        print("[3/7] Core OLTP single-thread latency...", flush=True)
        oltp_res = benchmark_oltp_single(engine, inst)
        for k, v in oltp_res.items():
            print(f"  {k:26s}: p50={v['p50_ms']:7.3f}ms p95={v['p95_ms']:7.3f}ms ops/s={v['ops_per_sec']:8.1f}", flush=True)

        # 5. Sequential BIGINT vs Random UUID PK
        print("[4/7] Sequential BIGINT vs Random UUID PK inserts...", flush=True)
        pk_res = benchmark_seq_vs_uuid_pk(engine, inst, CSV_DIR)
        print(
            f"  seq={pk_res['sequential_bigint_pk']['total_ms']}ms ({pk_res['sequential_bigint_pk']['size_mb']['total_mb']}MB) | "
            f"uuid={pk_res['random_uuid_char36_pk']['total_ms']}ms ({pk_res['random_uuid_char36_pk']['size_mb']['total_mb']}MB) | "
            f"slowdown={pk_res['uuid_slowdown_ratio']}x",
            flush=True,
        )

        # 6. MVCC Hot Update & Bloat + VACUUM/OPTIMIZE
        print("[5/7] MVCC hot UPDATE & disk bloat...", flush=True)
        mvcc_res = benchmark_mvcc_bloat(engine, inst)
        print(
            f"  non-idx={mvcc_res['phase1_non_indexed_30k']['total_ms']}ms | "
            f"idx={mvcc_res['phase2_indexed_30k']['total_ms']}ms | "
            f"size: {mvcc_res['size_initial_mb']['total_mb']} -> {mvcc_res['size_after_phase2_mb']['total_mb']}MB "
            f"(bloat {mvcc_res['bloat_ratio_after_updates']}x)",
            flush=True,
        )

        # 7. Analytical queries & EXPLAIN ANALYZE
        print("[6/7] Complex analytical queries & EXPLAIN ANALYZE...", flush=True)
        ana_res, plans = benchmark_analytical(engine, inst)
        for qid, v in ana_res.items():
            print(f"  {qid:22s}: median={v['p50_ms']:7.2f}ms mean={v['mean_ms']:7.2f}ms rows={v['row_count']} PSS={v['peak_pss_mb']}MB", flush=True)

        # 8. Concurrency scalability (before adding JSON/text indexes so orders indexes match baseline!)
        print("[7/8] Concurrency scalability (1..32 clients)...", flush=True)
        conc_res = benchmark_concurrency(engine, inst, duration_sec=duration_sec)

        # 9. JSON & Text search (adds GIN / generated+MVI / FULLTEXT indexes at end)
        print("[8/8] JSONB/JSON & Text search indexing...", flush=True)
        jt_res = benchmark_json_and_text(engine, inst)
        print(
            f"  JSON kv: {jt_res['json_kv_unindexed']['p50_ms']}ms -> {jt_res['json_kv_indexed']['p50_ms']}ms (idx build {jt_res['json_index_build_ms']}ms) | "
            f"JSON arr: {jt_res['json_array_unindexed']['p50_ms']}ms -> {jt_res['json_array_indexed']['p50_ms']}ms | "
            f"Text: {jt_res['text_like_unindexed']['p50_ms']}ms -> {jt_res['text_indexed_search']['p50_ms']}ms",
            flush=True,
        )

        payload = {
            "engine": engine,
            "profile": profile,
            "settings": settings,
            "lifecycle": {
                "init_ms": init_ms,
                "cold_startup_ms": startup_ms,
                "restart_ms": restart_ms,
            },
            "memory_baseline": {
                "idle_fresh": idle_fresh,
                "idle_loaded": idle_loaded,
            },
            "bulk_load_and_storage": load_res,
            "connection_scaling": conn_res,
            "oltp_single_thread": oltp_res,
            "pk_seq_vs_uuid": pk_res,
            "mvcc_bloat": mvcc_res,
            "analytical_queries": ana_res,
            "concurrency": conc_res,
            "json_and_text": jt_res,
        }
        return payload, plans
    finally:
        inst.stop()
        time.sleep(1.0)


def collect_environment() -> Dict[str, Any]:
    cpu_model = "Unknown"
    try:
        out = subprocess.check_output(["lscpu"], text=True)
        for line in out.splitlines():
            if line.startswith("Model name:"):
                cpu_model = line.split(":", 1)[1].strip()
                break
    except Exception:
        pass

    mem_gb = 0.0
    try:
        with open("/proc/meminfo", "r", encoding="utf-8") as f:
            for line in f:
                if line.startswith("MemTotal:"):
                    mem_gb = round(int(line.split()[1]) / (1024 * 1024), 2)
                    break
    except Exception:
        pass

    pg_ver = subprocess.check_output(["psql", "--version"], text=True).strip()
    my_ver = subprocess.check_output(["/usr/sbin/mysqld", "--version"], text=True).strip()
    os_pretty = platform.platform()
    try:
        with open("/etc/os-release", "r", encoding="utf-8") as f:
            for line in f:
                if line.startswith("PRETTY_NAME="):
                    os_pretty = line.split("=", 1)[1].strip().strip('"')
                    break
    except Exception:
        pass

    return {
        "measured_at_utc": datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "os": os_pretty,
        "kernel": platform.release(),
        "arch": platform.machine(),
        "cpu_model": cpu_model,
        "cpu_cores": os.cpu_count(),
        "memory_gb": mem_gb,
        "postgresql_version": pg_ver,
        "mysql_version": my_ver,
        "python_version": platform.python_version(),
        "psycopg2_version": psycopg2.__version__,
        "mysqldb_version": MySQLdb.__version__,
        "dataset": {
            "seed": 20261218,
            "users": NUM_USERS,
            "products": NUM_PRODUCTS,
            "orders": NUM_ORDERS,
            "bench_mvcc": 50_000,
            "bench_uuids": 50_000,
        },
    }


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--duration", type=float, default=5.0, help="Seconds per concurrency level")
    parser.add_argument("--profiles", nargs="+", default=["default", "tuned"], choices=["default", "tuned"])
    parser.add_argument("--merge", action="store_true", help="Merge into existing results JSON")
    parser.add_argument("--durability", action="store_true", help="Run ACID durability mode comparison")
    args = parser.parse_args()

    os.makedirs(RESULTS_DIR, exist_ok=True)
    res_path = os.path.join(RESULTS_DIR, "benchmark_results.json")
    plans_path = os.path.join(RESULTS_DIR, "explain_plans.json")
    env = collect_environment()

    if args.merge and os.path.exists(res_path):
        with open(res_path, "r", encoding="utf-8") as f:
            all_results = json.load(f)
        all_results["environment"] = env
    else:
        all_results = {"environment": env, "runs": {}, "durability_comparison": {}}

    if args.merge and os.path.exists(plans_path):
        with open(plans_path, "r", encoding="utf-8") as f:
            all_plans = json.load(f)
    else:
        all_plans = {}

    for profile in args.profiles:
        all_results["runs"][profile] = {}
        all_plans[profile] = {}
        for engine in ("postgresql", "mysql"):
            data, plans = run_engine_profile(engine, profile, duration_sec=args.duration)
            all_results["runs"][profile][engine] = data
            all_plans[profile][engine] = plans

            with open(res_path, "w", encoding="utf-8") as f:
                json.dump(all_results, f, indent=2, ensure_ascii=False)
            with open(plans_path, "w", encoding="utf-8") as f:
                json.dump(all_plans, f, indent=2, ensure_ascii=False)

    if args.durability or ("tuned" in args.profiles and not args.merge):
        all_results["durability_comparison"] = benchmark_durability_modes(BASE_DATA_DIR)
        with open(res_path, "w", encoding="utf-8") as f:
            json.dump(all_results, f, indent=2, ensure_ascii=False)

    # Cross-engine parity check for analytical queries
    print("\n=== Cross-Engine Analytical Result Verification ===", flush=True)
    for profile in args.profiles:
        pg_a = all_results["runs"][profile]["postgresql"]["analytical_queries"]
        my_a = all_results["runs"][profile]["mysql"]["analytical_queries"]
        for qid in pg_a:
            rc_ok = pg_a[qid]["row_count"] == my_a[qid]["row_count"]
            print(
                f"  [{profile}] {qid}: PG rows={pg_a[qid]['row_count']} sample={pg_a[qid]['first_row_sample'][:3]} "
                f"vs MySQL rows={my_a[qid]['row_count']} sample={my_a[qid]['first_row_sample'][:3]} -> {'OK' if rc_ok else 'MISMATCH!'}",
                flush=True,
            )

    print("\nAll requested benchmarks completed cleanly! Results saved to:", RESULTS_DIR, flush=True)


if __name__ == "__main__":
    main()
