#!/usr/bin/env python3
"""
Polyglot Database Benchmark Runner: RDBMS vs NoSQL vs NewSQL.
Runs identical workloads on the exact same 555,000-row dataset and identical
hardware (Ubuntu 24.04, 4 vCPU, 15.1 GiB RAM) across:
  - NoSQL (In-Memory KVS):     Redis 7.0.15 (RAM default + AOF-always ACID)
  - NoSQL (Document Store):    MongoDB 8.0.6 (WiredTiger 1GB cache)
  - NewSQL (Distributed PG):   CockroachDB v25.1.0 (1-Node & 3-Node Local Raft Cluster)
  - NewSQL (Distributed MySQL): TiDB v8.5.0 (PD + TiKV 1GB + TiDB)
And merges our already-measured RDBMS (PostgreSQL 16.16 & MySQL 8.0.46 Tuned 1GB)
baselines into results/polyglot_results.json for an apples-to-apples 6-engine showdown.
"""

import argparse
import concurrent.futures
import csv
import datetime
import json
import math
import os
import random
import time
from typing import Any, Dict, List, Tuple

import MySQLdb
import psycopg2
import psycopg2.extras
import pymongo
from pymongo.write_concern import WriteConcern
import redis

from mem_monitor import MemorySampler, read_cpu_jiffies_multi, sample_process_trees
from polyglot_managers import (
    CRDB_PORT,
    MONGO_PORT,
    REDIS_PORT,
    TIDB_PORT,
    CockroachInstance,
    MongoInstance,
    RedisInstance,
    TiDBInstance,
)

CSV_DIR = "/home/antigravity/db_bench_data/csv"
POLY_DATA_DIR = "/home/antigravity/db_bench_data/polyglot"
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


def summarize_ms(lats: List[float], elapsed_sec: float = None) -> Dict[str, Any]:
    if not lats:
        return {"count": 0, "mean_ms": 0.0, "p50_ms": 0.0, "p95_ms": 0.0, "p99_ms": 0.0, "min_ms": 0.0, "max_ms": 0.0, "ops_per_sec": 0.0}
    s = sorted(lats)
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
            try:
                total += os.path.getsize(os.path.join(root, fn))
            except OSError:
                pass
    return round(total / (1024 * 1024), 2)


def parse_dt(s: str) -> datetime.datetime:
    return datetime.datetime.strptime(s, "%Y-%m-%d %H:%M:%S")


# /* ==========================================================================
#    Multiprocess Concurrency Workers (Top-level, GIL-free)
#    ========================================================================== */


def _worker_redis(args):
    port, mode, wid, n_clients, start_ts, end_ts, max_oid = args
    r = redis.Redis(host="127.0.0.1", port=port, decode_responses=False)
    rng = random.Random(7000 + wid * 31 + n_clients)
    lats = []
    errs = 0
    seq = 0
    try:
        while time.time() < start_ts:
            r.hgetall(f"o:{rng.randint(1, max_oid)}")
        while time.time() < end_ts:
            q0 = time.perf_counter_ns()
            try:
                if mode == "read_only":
                    if rng.random() < 0.70:
                        r.hgetall(f"o:{rng.randint(1, max_oid)}")
                    else:
                        uid = rng.randint(1, NUM_USERS)
                        oids = list(r.smembers(f"u:{uid}"))[:10]
                        if oids:
                            pipe = r.pipeline(transaction=False)
                            for oid in oids:
                                pipe.hgetall(b"o:" + oid)
                            pipe.execute()
                else:
                    rv = rng.random()
                    if rv < 0.70:
                        r.hgetall(f"o:{rng.randint(1, max_oid)}")
                    elif rv < 0.90:
                        r.hincrby(f"o:{rng.randint(1, max_oid)}", "tot", 1)
                    else:
                        seq += 1
                        r.hset(f"rw:{wid}:{seq}", mapping={"w": wid, "ref": rng.randint(1, max_oid), "amt": 1000})
                lats.append((time.perf_counter_ns() - q0) / 1e6)
            except Exception:
                errs += 1
    finally:
        r.close()
    return lats, errs


def _worker_mongo(args):
    port, mode, wid, n_clients, start_ts, end_ts, max_oid = args
    client = pymongo.MongoClient(host="127.0.0.1", port=port, directConnection=True)
    db = client["benchdb"]
    orders_r = db["orders"]
    orders_w = db["orders"].with_options(write_concern=WriteConcern(w=1, j=True))
    rwlog_w = db["orders_rw_log"].with_options(write_concern=WriteConcern(w=1, j=True))
    rng = random.Random(7000 + wid * 31 + n_clients)
    lats = []
    errs = 0
    try:
        while time.time() < start_ts:
            orders_r.find_one({"_id": rng.randint(1, max_oid)}, {"total_cents": 1})
        while time.time() < end_ts:
            q0 = time.perf_counter_ns()
            try:
                if mode == "read_only":
                    if rng.random() < 0.70:
                        orders_r.find_one(
                            {"_id": rng.randint(1, max_oid)},
                            {"user_id": 1, "total_cents": 1, "status": 1},
                        )
                    else:
                        list(
                            orders_r.find(
                                {"user_id": rng.randint(1, NUM_USERS)},
                                {"total_cents": 1, "status": 1},
                            ).limit(10)
                        )
                else:
                    rv = rng.random()
                    if rv < 0.70:
                        orders_r.find_one(
                            {"_id": rng.randint(1, max_oid)},
                            {"user_id": 1, "total_cents": 1, "status": 1},
                        )
                    elif rv < 0.90:
                        orders_w.update_one(
                            {"_id": rng.randint(1, max_oid)},
                            {"$inc": {"total_cents": 1}},
                        )
                    else:
                        rwlog_w.insert_one(
                            {"worker_id": wid, "order_ref": rng.randint(1, max_oid), "amount": rng.randint(100, 9999)}
                        )
                lats.append((time.perf_counter_ns() - q0) / 1e6)
            except Exception:
                errs += 1
    finally:
        client.close()
    return lats, errs


def _worker_crdb(args):
    ports, mode, wid, n_clients, start_ts, end_ts, max_oid = args
    port = ports[wid % len(ports)]
    conn = psycopg2.connect(host="127.0.0.1", port=port, user="root", dbname="benchdb", sslmode="disable")
    rng = random.Random(7000 + wid * 31 + n_clients)
    lats = []
    errs = 0
    try:
        with conn.cursor() as cur:
            while time.time() < start_ts:
                cur.execute("SELECT total_cents FROM orders WHERE id = %s", (rng.randint(1, max_oid),))
                cur.fetchone()
                conn.commit()
            while time.time() < end_ts:
                q0 = time.perf_counter_ns()
                try:
                    if mode == "read_only":
                        if rng.random() < 0.70:
                            cur.execute(
                                "SELECT id, user_id, total_cents, status FROM orders WHERE id = %s",
                                (rng.randint(1, max_oid),),
                            )
                            cur.fetchone()
                        else:
                            cur.execute(
                                "SELECT id, total_cents, status FROM orders WHERE user_id = %s LIMIT 10",
                                (rng.randint(1, NUM_USERS),),
                            )
                            cur.fetchall()
                        conn.commit()
                    else:
                        rv = rng.random()
                        if rv < 0.70:
                            cur.execute(
                                "SELECT id, user_id, total_cents, status FROM orders WHERE id = %s",
                                (rng.randint(1, max_oid),),
                            )
                            cur.fetchone()
                        elif rv < 0.90:
                            cur.execute("UPDATE orders SET total_cents = total_cents + 1 WHERE id = %s", (rng.randint(1, max_oid),))
                        else:
                            cur.execute(
                                "INSERT INTO orders_rw_log (worker_id, order_ref, amount) VALUES (%s, %s, %s)",
                                (wid, rng.randint(1, max_oid), rng.randint(100, 9999)),
                            )
                        conn.commit()
                    lats.append((time.perf_counter_ns() - q0) / 1e6)
                except Exception:
                    errs += 1
                    try:
                        conn.rollback()
                    except Exception:
                        pass
    finally:
        conn.close()
    return lats, errs


def _worker_tidb(args):
    port, mode, wid, n_clients, start_ts, end_ts, max_oid = args
    conn = MySQLdb.connect(host="127.0.0.1", port=port, user="root", passwd="", db="benchdb", charset="utf8mb4", autocommit=False)
    rng = random.Random(7000 + wid * 31 + n_clients)
    lats = []
    errs = 0
    try:
        with conn.cursor() as cur:
            while time.time() < start_ts:
                cur.execute("SELECT total_cents FROM orders WHERE id = %s", (rng.randint(1, max_oid),))
                cur.fetchone()
                conn.commit()
            while time.time() < end_ts:
                q0 = time.perf_counter_ns()
                try:
                    if mode == "read_only":
                        if rng.random() < 0.70:
                            cur.execute(
                                "SELECT id, user_id, total_cents, status FROM orders WHERE id = %s",
                                (rng.randint(1, max_oid),),
                            )
                            cur.fetchone()
                        else:
                            cur.execute(
                                "SELECT id, total_cents, status FROM orders WHERE user_id = %s LIMIT 10",
                                (rng.randint(1, NUM_USERS),),
                            )
                            cur.fetchall()
                        conn.commit()
                    else:
                        rv = rng.random()
                        if rv < 0.70:
                            cur.execute(
                                "SELECT id, user_id, total_cents, status FROM orders WHERE id = %s",
                                (rng.randint(1, max_oid),),
                            )
                            cur.fetchone()
                        elif rv < 0.90:
                            cur.execute("UPDATE orders SET total_cents = total_cents + 1 WHERE id = %s", (rng.randint(1, max_oid),))
                        else:
                            cur.execute(
                                "INSERT INTO orders_rw_log (worker_id, order_ref, amount) VALUES (%s, %s, %s)",
                                (wid, rng.randint(1, max_oid), rng.randint(100, 9999)),
                            )
                        conn.commit()
                    lats.append((time.perf_counter_ns() - q0) / 1e6)
                except Exception:
                    errs += 1
                    try:
                        conn.rollback()
                    except Exception:
                        pass
    finally:
        conn.close()
    return lats, errs


def run_concurrency_generic(label: str, worker_fn, conn_arg, pids: List[int], max_oid: int, duration_sec: float = 4.0) -> Dict[str, Any]:
    levels = [1, 4, 8, 16, 32]
    out = {}
    for mode in ("read_only", "mixed_rw"):
        mode_res = []
        for n_clients in levels:
            lead = 1.6 if n_clients >= 16 else 1.0
            start_ts = time.time() + lead
            end_ts = start_ts + duration_sec
            w_args = [(conn_arg, mode, wid, n_clients, start_ts, end_ts, max_oid) for wid in range(n_clients)]

            sampler = MemorySampler(pids, interval_sec=0.25)
            with concurrent.futures.ProcessPoolExecutor(max_workers=n_clients) as ex:
                futs = [ex.submit(worker_fn, wa) for wa in w_args]
                s1 = start_ts - time.time()
                if s1 > 0:
                    time.sleep(s1)
                cpu0 = read_cpu_jiffies_multi(pids)
                t0 = time.perf_counter()
                sampler.start()
                s_cpu = (end_ts - 0.15) - time.time()
                if s_cpu > 0:
                    time.sleep(s_cpu)
                cpu1 = read_cpu_jiffies_multi(pids)
                cpu_elapsed = time.perf_counter() - t0
                s_rem = end_ts - time.time()
                if s_rem > 0:
                    time.sleep(s_rem)
                elapsed = time.perf_counter() - t0
                mem = sampler.stop()

                all_lats = []
                total_errs = 0
                for fut in futs:
                    ls, e = fut.result()
                    all_lats.extend(ls)
                    total_errs += e

            cpu_cores = round(max(0.0, (cpu1 - cpu0) / float(CLK_TCK)) / cpu_elapsed, 2) if cpu_elapsed > 0 else 0.0
            s = summarize_ms(all_lats, elapsed)
            s["clients"] = n_clients
            s["duration_sec"] = round(elapsed, 2)
            s["errors"] = total_errs
            s["peak_pss_mb"] = mem.get("peak_pss_mb", 0.0)
            s["server_cpu_cores"] = cpu_cores
            mode_res.append(s)
            print(
                f"  [{label}/{mode}] c={n_clients:2d} -> {s['ops_per_sec']:9.1f} ops/s | "
                f"p50={s['p50_ms']:.3f}ms p95={s['p95_ms']:.3f}ms p99={s['p99_ms']:.3f}ms | "
                f"PSS={s['peak_pss_mb']:.1f}MB CPU={cpu_cores:.2f}c err={total_errs}",
                flush=True,
            )
        out[mode] = mode_res
    return out


# /* ==========================================================================
#    1. REDIS 7.0.15 BENCHMARK
#    ========================================================================== */


def bench_redis(duration_sec: float = 4.0) -> Dict[str, Any]:
    print("\n============================================================", flush=True)
    print("Running REDIS 7.0.15 (NoSQL In-Memory KVS)", flush=True)
    print("============================================================", flush=True)

    inst = RedisInstance(POLY_DATA_DIR, aof_always=False)
    inst.init()
    inst.start()
    time.sleep(0.8)

    try:
        idle_fresh = sample_process_trees(inst.get_pids())
        info = inst.get_info()
        print(f"[idle_fresh] PSS={idle_fresh['pss_mb']}MB procs={idle_fresh['processes']} thr={idle_fresh['threads']}", flush=True)

        # Load all 500,000 orders as Redis Hashes + manual secondary index set u:<uid>
        r = inst.connect()
        t0 = time.perf_counter()
        pipe = r.pipeline(transaction=False)
        cnt = 0
        with open(os.path.join(CSV_DIR, "orders.csv"), "r", encoding="utf-8") as f:
            for row in csv.reader(f):
                oid, uid, pid, st, qty, tot, reg, cat, uat, note, meta = row
                pipe.hset(f"o:{oid}", mapping={
                    "uid": uid, "pid": pid, "st": st, "tot": tot, "reg": reg, "cat": cat, "note": note,
                })
                pipe.sadd(f"u:{uid}", oid)
                cnt += 1
                if cnt % 5000 == 0:
                    pipe.execute()
                    pipe = r.pipeline(transaction=False)
        if cnt % 5000 != 0:
            pipe.execute()
        load_ms = round((time.perf_counter() - t0) * 1000.0, 2)
        time.sleep(0.5)
        idle_loaded = sample_process_trees(inst.get_pids())
        info_loaded = inst.get_info()
        print(
            f"[loaded 500k + sec sets] {load_ms}ms ({round(NUM_ORDERS / (load_ms / 1000), 1)} rows/s) | "
            f"PSS={idle_loaded['pss_mb']}MB (used_memory={info_loaded['used_memory_human']})",
            flush=True,
        )

        # Connection latency & scaling (0..100)
        c_lats = []
        for _ in range(100):
            q0 = time.perf_counter_ns()
            rc = inst.connect()
            rc.ping()
            rc.close()
            c_lats.append((time.perf_counter_ns() - q0) / 1e6)

        pts = [{"connections": 0, "pss_mb": idle_loaded["pss_mb"], "processes": idle_loaded["processes"], "threads": idle_loaded["threads"]}]
        conns = []
        try:
            for n in (1, 10, 25, 50, 100):
                while len(conns) < n:
                    rc = inst.connect()
                    rc.ping()
                    conns.append(rc)
                time.sleep(0.2)
                snap = sample_process_trees(inst.get_pids())
                pts.append({"connections": n, "pss_mb": snap["pss_mb"], "processes": snap["processes"], "threads": snap["threads"]})
        finally:
            for rc in conns:
                rc.close()
        time.sleep(0.4)
        after_close = sample_process_trees(inst.get_pids())
        mb_per_conn = round((pts[-1]["pss_mb"] - pts[1]["pss_mb"]) / 99.0, 3)
        print(f"[conn] p50={summarize_ms(c_lats)['p50_ms']}ms | marginal={mb_per_conn}MB/conn", flush=True)

        # Single-thread OLTP
        rng = random.Random(101)
        oltp = {}

        # PK Point Lookup
        ids = [rng.randint(1, NUM_ORDERS) for _ in range(2000)]
        lats = []
        t0 = time.perf_counter()
        for oid in ids:
            q0 = time.perf_counter_ns()
            r.hgetall(f"o:{oid}")
            lats.append((time.perf_counter_ns() - q0) / 1e6)
        oltp["pk_point_lookup"] = summarize_ms(lats, time.perf_counter() - t0)

        # PK Range 200 (pipelined 200 HGETALLs)
        starts = [rng.randint(1, NUM_ORDERS - 250) for _ in range(500)]
        lats = []
        t0 = time.perf_counter()
        for st in starts:
            q0 = time.perf_counter_ns()
            p = r.pipeline(transaction=False)
            for k in range(st, st + 200):
                p.hgetall(f"o:{k}")
            p.execute()
            lats.append((time.perf_counter_ns() - q0) / 1e6)
        oltp["pk_range_scan_200"] = summarize_ms(lats, time.perf_counter() - t0)

        # Secondary lookup via manual Set + pipeline HGETALL
        uids = [rng.randint(1, NUM_USERS) for _ in range(1000)]
        lats = []
        t0 = time.perf_counter()
        for uid in uids:
            q0 = time.perf_counter_ns()
            oids = r.smembers(f"u:{uid}")
            if oids:
                p = r.pipeline(transaction=False)
                for oid in oids:
                    p.hgetall(b"o:" + oid)
                p.execute()
            lats.append((time.perf_counter_ns() - q0) / 1e6)
        oltp["secondary_idx_lookup"] = summarize_ms(lats, time.perf_counter() - t0)

        # Single INSERT (volatile RAM default)
        lats = []
        t0 = time.perf_counter()
        for i in range(400):
            q0 = time.perf_counter_ns()
            r.hset(f"wt:{i}", mapping={"uid": i % NUM_USERS + 1, "st": "paid", "tot": 1500 + i})
            lats.append((time.perf_counter_ns() - q0) / 1e6)
        oltp["single_insert_default"] = summarize_ms(lats, time.perf_counter() - t0)

        # Batch INSERT 1,000 (pipelined)
        lats = []
        t0 = time.perf_counter()
        for b in range(10):
            q0 = time.perf_counter_ns()
            p = r.pipeline(transaction=False)
            for i in range(1000):
                p.hset(f"bt:{b}:{i}", mapping={"uid": i + 1, "st": "paid", "tot": 2000 + i})
            p.execute()
            lats.append((time.perf_counter_ns() - q0) / 1e6)
        el = time.perf_counter() - t0
        bs = summarize_ms(lats, el)
        bs["rows_per_sec"] = round(10_000 / el, 2)
        oltp["batch_insert_1000"] = bs

        # Point UPDATE (volatile RAM)
        up_ids = [rng.randint(1, NUM_ORDERS) for _ in range(400)]
        lats = []
        t0 = time.perf_counter()
        for oid in up_ids:
            q0 = time.perf_counter_ns()
            r.hincrby(f"o:{oid}", "tot", 1)
            lats.append((time.perf_counter_ns() - q0) / 1e6)
        oltp["point_update_non_indexed"] = summarize_ms(lats, time.perf_counter() - t0)
        r.close()

        for k, v in oltp.items():
            print(f"  {k:26s}: p50={v['p50_ms']:7.4f}ms p95={v['p95_ms']:7.4f}ms ops/s={v['ops_per_sec']:9.1f}", flush=True)

        # Concurrency
        conc = run_concurrency_generic("redis", _worker_redis, inst.port, inst.get_pids(), NUM_ORDERS, duration_sec)
        disk_mb = dir_size_mb(inst.data_dir)
    finally:
        inst.stop()

    # Dedicated strict durability (AOF appendfsync=always) test for apples-to-apples ACID write comparison
    inst_aof = RedisInstance(POLY_DATA_DIR, port=REDIS_PORT + 1, aof_always=True)
    inst_aof.init()
    inst_aof.start()
    try:
        ra = inst_aof.connect()
        lats = []
        t0 = time.perf_counter()
        for i in range(300):
            q0 = time.perf_counter_ns()
            ra.hset(f"aof:{i}", mapping={"uid": i + 1, "st": "paid", "tot": 1500 + i, "note": "aof-strict-fsync"})
            lats.append((time.perf_counter_ns() - q0) / 1e6)
        oltp["single_insert_acid"] = summarize_ms(lats, time.perf_counter() - t0)
        print(f"  [redis AOF always] p50={oltp['single_insert_acid']['p50_ms']:.3f}ms ops/s={oltp['single_insert_acid']['ops_per_sec']}", flush=True)
        ra.close()
    finally:
        inst_aof.stop()

    return {
        "engine_id": "redis",
        "name": "Redis 7.0.15",
        "category": "NoSQL (In-Memory KVS)",
        "settings": info,
        "memory": {
            "idle_fresh": idle_fresh,
            "idle_loaded": idle_loaded,
            "after_close": after_close,
            "scaling_points": pts,
            "connect_p50_ms": summarize_ms(c_lats)["p50_ms"],
            "connect_p95_ms": summarize_ms(c_lats)["p95_ms"],
            "marginal_pss_mb_per_conn": mb_per_conn,
        },
        "bulk_load": {
            "load_orders_500k_ms": load_ms,
            "orders_rows_per_sec": round(NUM_ORDERS / (load_ms / 1000.0), 2),
            "index_build_ms": 0.0,
            "datadir_total_mb": disk_mb,
            "note": "全50万行＋手動セカンダリSetをRAM常駐（ディスク0MB / 永続化オフ標準構成）",
        },
        "oltp": oltp,
        "analytics": {
            "supported": False,
            "note": "KVSは汎用SQL JOIN・GROUP BY・Window関数をネイティブ実装しない（集計はアプリ側処理またはRediSearch等モジュール併用）",
        },
        "json_nested": {
            "supported": False,
            "note": "標準RedisはHash/String主体（JSON索引検索にはRedisJSON + RediSearchモジュールが必要）",
        },
        "concurrency": conc,
    }


# /* ==========================================================================
#    2. MONGODB 8.0.6 BENCHMARK (WiredTiger 1GB Cache)
#    ========================================================================== */


def bench_mongodb(duration_sec: float = 4.0) -> Dict[str, Any]:
    print("\n============================================================", flush=True)
    print("Running MONGODB 8.0.6 (NoSQL Document Store, WiredTiger 1GB)", flush=True)
    print("============================================================", flush=True)

    inst = MongoInstance(POLY_DATA_DIR, cache_gb=1.0)
    inst.init()
    inst.start()
    time.sleep(1.5)

    try:
        idle_fresh = sample_process_trees(inst.get_pids())
        settings = inst.get_settings()
        print(f"[idle_fresh] PSS={idle_fresh['pss_mb']}MB procs={idle_fresh['processes']} thr={idle_fresh['threads']}", flush=True)

        client = inst.connect()
        db = client["benchdb"]

        # Load users (50k)
        batch = []
        with open(os.path.join(CSV_DIR, "users.csv"), "r", encoding="utf-8") as f:
            for row in csv.reader(f):
                batch.append({
                    "_id": int(row[0]), "email": row[1], "name": row[2],
                    "region": row[3], "tier": row[4], "created_at": parse_dt(row[5]),
                    "profile": json.loads(row[6]),
                })
                if len(batch) >= 5000:
                    db.users.insert_many(batch, ordered=False)
                    batch = []
        if batch:
            db.users.insert_many(batch, ordered=False)

        # Load products (5k)
        batch = []
        with open(os.path.join(CSV_DIR, "products.csv"), "r", encoding="utf-8") as f:
            for row in csv.reader(f):
                batch.append({
                    "_id": int(row[0]), "sku": row[1], "category": row[2],
                    "title": row[3], "price_cents": int(row[4]), "stock": int(row[5]),
                    "attributes": json.loads(row[6]),
                })
        db.products.insert_many(batch, ordered=False)

        # Load orders (500k) — timed
        t0 = time.perf_counter()
        batch = []
        with open(os.path.join(CSV_DIR, "orders.csv"), "r", encoding="utf-8") as f:
            for row in csv.reader(f):
                batch.append({
                    "_id": int(row[0]),
                    "user_id": int(row[1]),
                    "product_id": int(row[2]),
                    "status": row[3],
                    "quantity": int(row[4]),
                    "total_cents": int(row[5]),
                    "region": row[6],
                    "created_at": parse_dt(row[7]),
                    "updated_at": parse_dt(row[8]),
                    "note": row[9],
                    "metadata": json.loads(row[10]),
                })
                if len(batch) >= 5000:
                    db.orders.insert_many(batch, ordered=False)
                    batch = []
        if batch:
            db.orders.insert_many(batch, ordered=False)
        load_orders_ms = round((time.perf_counter() - t0) * 1000.0, 2)

        # Build equivalent secondary indexes
        ti0 = time.perf_counter()
        db.orders.create_index([("user_id", 1), ("created_at", 1)])
        db.orders.create_index([("product_id", 1)])
        db.orders.create_index([("status", 1)])
        db.orders.create_index([("created_at", 1)])
        db.users.create_index([("region", 1), ("tier", 1)])
        db.products.create_index([("category", 1)])
        index_build_ms = round((time.perf_counter() - ti0) * 1000.0, 2)

        orders_stats = db.command("collStats", "orders")
        disk_mb = dir_size_mb(inst.data_dir)
        client.close()

        # Clean restart for idle_loaded
        inst.restart()
        time.sleep(1.5)
        idle_loaded = sample_process_trees(inst.get_pids())
        print(
            f"[loaded] orders={load_orders_ms}ms ({round(NUM_ORDERS / (load_orders_ms / 1000), 1)}/s) | "
            f"idx={index_build_ms}ms | disk={disk_mb}MB | idle_loaded PSS={idle_loaded['pss_mb']}MB",
            flush=True,
        )

        # Connection latency & scaling
        c_lats = []
        for _ in range(100):
            q0 = time.perf_counter_ns()
            mc = inst.connect()
            mc.admin.command("ping")
            mc.close()
            c_lats.append((time.perf_counter_ns() - q0) / 1e6)

        pts = [{"connections": 0, "pss_mb": idle_loaded["pss_mb"], "processes": idle_loaded["processes"], "threads": idle_loaded["threads"]}]
        conns = []
        try:
            for n in (1, 10, 25, 50, 100):
                while len(conns) < n:
                    mc = inst.connect()
                    mc["benchdb"]["orders"].find_one({"_id": len(conns) + 1}, {"total_cents": 1})
                    conns.append(mc)
                time.sleep(0.3)
                snap = sample_process_trees(inst.get_pids())
                pts.append({"connections": n, "pss_mb": snap["pss_mb"], "processes": snap["processes"], "threads": snap["threads"]})
        finally:
            for mc in conns:
                mc.close()
        time.sleep(1.0)
        after_close = sample_process_trees(inst.get_pids())
        mb_per_conn = round((pts[-1]["pss_mb"] - pts[1]["pss_mb"]) / 99.0, 3)
        print(f"[conn] p50={summarize_ms(c_lats)['p50_ms']}ms | marginal={mb_per_conn}MB/conn", flush=True)

        # Single-thread OLTP
        client = inst.connect()
        db = client["benchdb"]
        # Warm cache
        list(db.orders.find({"_id": {"$lte": 30000}}, {"total_cents": 1}))

        rng = random.Random(101)
        oltp = {}

        # PK Point Lookup
        ids = [rng.randint(1, NUM_ORDERS) for _ in range(2000)]
        lats = []
        t0 = time.perf_counter()
        for oid in ids:
            q0 = time.perf_counter_ns()
            db.orders.find_one({"_id": oid}, {"user_id": 1, "product_id": 1, "status": 1, "total_cents": 1, "note": 1})
            lats.append((time.perf_counter_ns() - q0) / 1e6)
        oltp["pk_point_lookup"] = summarize_ms(lats, time.perf_counter() - t0)

        # PK Range Scan 200
        starts = [rng.randint(1, NUM_ORDERS - 250) for _ in range(500)]
        lats = []
        t0 = time.perf_counter()
        for st in starts:
            q0 = time.perf_counter_ns()
            list(db.orders.find({"_id": {"$gte": st, "$lte": st + 199}}, {"user_id": 1, "total_cents": 1, "status": 1}))
            lats.append((time.perf_counter_ns() - q0) / 1e6)
        oltp["pk_range_scan_200"] = summarize_ms(lats, time.perf_counter() - t0)

        # Secondary Index Lookup
        uids = [rng.randint(1, NUM_USERS) for _ in range(1000)]
        lats = []
        t0 = time.perf_counter()
        for uid in uids:
            q0 = time.perf_counter_ns()
            list(db.orders.find({"user_id": uid}, {"product_id": 1, "total_cents": 1, "status": 1}))
            lats.append((time.perf_counter_ns() - q0) / 1e6)
        oltp["secondary_idx_lookup"] = summarize_ms(lats, time.perf_counter() - t0)

        # Covering Index Lookup
        dt2025 = datetime.datetime(2025, 1, 1, 0, 0, 0)
        lats = []
        t0 = time.perf_counter()
        for uid in uids:
            q0 = time.perf_counter_ns()
            list(db.orders.find({"user_id": uid, "created_at": {"$gte": dt2025}}, {"_id": 0, "user_id": 1, "created_at": 1}))
            lats.append((time.perf_counter_ns() - q0) / 1e6)
        oltp["covering_idx_lookup"] = summarize_ms(lats, time.perf_counter() - t0)

        # Single INSERT (Strict journaled j=True vs Default j=False)
        wt_strict = db.orders_write_test.with_options(write_concern=WriteConcern(w=1, j=True))
        lats = []
        t0 = time.perf_counter()
        for i in range(300):
            q0 = time.perf_counter_ns()
            wt_strict.insert_one({"user_id": i % NUM_USERS + 1, "product_id": i % NUM_PRODUCTS + 1, "status": "paid", "total_cents": 1500 + i, "note": f"jtrue-{i}"})
            lats.append((time.perf_counter_ns() - q0) / 1e6)
        oltp["single_insert_acid"] = summarize_ms(lats, time.perf_counter() - t0)

        wt_default = db.orders_write_test.with_options(write_concern=WriteConcern(w=1, j=False))
        lats = []
        t0 = time.perf_counter()
        for i in range(300):
            q0 = time.perf_counter_ns()
            wt_default.insert_one({"user_id": i % NUM_USERS + 1, "product_id": i % NUM_PRODUCTS + 1, "status": "paid", "total_cents": 1500 + i, "note": f"jfalse-{i}"})
            lats.append((time.perf_counter_ns() - q0) / 1e6)
        oltp["single_insert_default"] = summarize_ms(lats, time.perf_counter() - t0)

        # Batch INSERT 1,000 (j=True)
        lats = []
        t0 = time.perf_counter()
        for b in range(10):
            docs = [{"user_id": (b * 1000 + i) % NUM_USERS + 1, "product_id": i % NUM_PRODUCTS + 1, "status": "paid", "total_cents": 2000 + i, "note": f"mb-{b}-{i}"} for i in range(1000)]
            q0 = time.perf_counter_ns()
            wt_strict.insert_many(docs, ordered=False)
            lats.append((time.perf_counter_ns() - q0) / 1e6)
        el = time.perf_counter() - t0
        bs = summarize_ms(lats, el)
        bs["rows_per_sec"] = round(10_000 / el, 2)
        oltp["batch_insert_1000"] = bs

        # Point UPDATE (j=True)
        ord_strict = db.orders.with_options(write_concern=WriteConcern(w=1, j=True))
        up_ids = [rng.randint(1, NUM_ORDERS) for _ in range(300)]
        lats = []
        t0 = time.perf_counter()
        for oid in up_ids:
            q0 = time.perf_counter_ns()
            ord_strict.update_one({"_id": oid}, {"$inc": {"total_cents": 1}})
            lats.append((time.perf_counter_ns() - q0) / 1e6)
        oltp["point_update_non_indexed"] = summarize_ms(lats, time.perf_counter() - t0)

        for k, v in oltp.items():
            print(f"  {k:26s}: p50={v['p50_ms']:7.3f}ms p95={v['p95_ms']:7.3f}ms ops/s={v['ops_per_sec']:8.1f}", flush=True)

        # Analytical Aggregation Pipelines (matching Q1, Q2, Q5!)
        def time_agg(fn, runs=3):
            res = fn()
            lats = []
            for _ in range(runs):
                q0 = time.perf_counter_ns()
                res = fn()
                lats.append((time.perf_counter_ns() - q0) / 1e6)
            return summarize_ms(lats), res

        ana = {"supported": True}
        s1, r1 = time_agg(lambda: db.orders.count_documents({}), runs=3)
        s1["row_count"] = 1
        s1["value"] = r1
        ana["q1_count_star"] = s1

        pipe_q5 = [
            {"$group": {
                "_id": {"region": "$region", "status": "$status"},
                "cnt": {"$sum": 1},
                "total_rev": {"$sum": "$total_cents"},
                "avg_qty": {"$avg": "$quantity"},
                "max_order": {"$max": "$total_cents"},
            }},
            {"$sort": {"total_rev": -1}},
        ]
        s5, r5 = time_agg(lambda: list(db.orders.aggregate(pipe_q5)), runs=3)
        s5["row_count"] = len(r5)
        s5["first_row_sample"] = [r5[0]["_id"]["region"], r5[0]["_id"]["status"], str(r5[0]["cnt"])] if r5 else []
        ana["q5_parallel_heavy_agg"] = s5

        # Q2: 3-collection $lookup JOIN (run 2x since $lookup on 288k docs is intentionally heavy!)
        pipe_q2 = [
            {"$match": {"status": {"$in": ["paid", "shipped", "delivered"]}, "created_at": {"$gte": dt2025}}},
            {"$lookup": {"from": "products", "localField": "product_id", "foreignField": "_id", "as": "p"}},
            {"$unwind": "$p"},
            {"$lookup": {"from": "users", "localField": "user_id", "foreignField": "_id", "as": "u"}},
            {"$unwind": "$u"},
            {"$group": {
                "_id": {"category": "$p.category", "region": "$u.region"},
                "order_cnt": {"$sum": 1},
                "revenue": {"$sum": "$total_cents"},
            }},
            {"$sort": {"revenue": -1}},
            {"$limit": 25},
        ]
        s2, r2 = time_agg(lambda: list(db.orders.aggregate(pipe_q2, allowDiskUse=True)), runs=2)
        s2["row_count"] = len(r2)
        s2["first_row_sample"] = [r2[0]["_id"]["category"], r2[0]["_id"]["region"], str(r2[0]["order_cnt"])] if r2 else []
        ana["q2_join_group"] = s2

        print(
            f"  [analytics] q1={s1['p50_ms']:.1f}ms (cnt={r1}) | q2_$lookup={s2['p50_ms']:.1f}ms ({s2['first_row_sample']}) | "
            f"q5_$group={s5['p50_ms']:.1f}ms ({s5['first_row_sample']})",
            flush=True,
        )

        # Concurrency before adding JSON indexes
        client.close()
        conc = run_concurrency_generic("mongodb", _worker_mongo, inst.port, inst.get_pids(), NUM_ORDERS, duration_sec)

        # Native BSON nested document & multikey array index test
        client = inst.connect()
        db = client["benchdb"]
        jt = {"supported": True}
        q_kv = {"metadata.channel": "ios", "metadata.coupon": "VIP20"}
        q_arr = {"metadata.flags": {"$all": ["express", "b2b"]}}

        s_kvu, r_kvu = time_agg(lambda: db.orders.count_documents(q_kv), runs=3)
        s_kvu["result"] = [r_kvu]
        jt["json_kv_unindexed"] = s_kvu

        s_aru, r_aru = time_agg(lambda: db.orders.count_documents(q_arr), runs=3)
        s_aru["result"] = [r_aru]
        jt["json_array_unindexed"] = s_aru

        t_ji0 = time.perf_counter()
        db.orders.create_index([("metadata.channel", 1), ("metadata.coupon", 1)])
        db.orders.create_index([("metadata.flags", 1)])
        jt["json_index_build_ms"] = round((time.perf_counter() - t_ji0) * 1000.0, 2)

        s_kvi, r_kvi = time_agg(lambda: db.orders.count_documents(q_kv), runs=15)
        s_kvi["result"] = [r_kvi]
        jt["json_kv_indexed"] = s_kvi

        s_ari, r_ari = time_agg(lambda: db.orders.count_documents(q_arr), runs=15)
        s_ari["result"] = [r_ari]
        jt["json_array_indexed"] = s_ari
        print(
            f"  [BSON nested] kv: {s_kvu['p50_ms']:.1f}->{s_kvi['p50_ms']:.2f}ms (cnt={r_kvi}) | "
            f"arr: {s_aru['p50_ms']:.1f}->{s_ari['p50_ms']:.2f}ms (cnt={r_ari}) | idx_build={jt['json_index_build_ms']}ms",
            flush=True,
        )
        client.close()
    finally:
        inst.stop()

    return {
        "engine_id": "mongodb",
        "name": "MongoDB 8.0.6",
        "category": "NoSQL (Document Store)",
        "settings": settings,
        "memory": {
            "idle_fresh": idle_fresh,
            "idle_loaded": idle_loaded,
            "after_close": after_close,
            "scaling_points": pts,
            "connect_p50_ms": summarize_ms(c_lats)["p50_ms"],
            "connect_p95_ms": summarize_ms(c_lats)["p95_ms"],
            "marginal_pss_mb_per_conn": mb_per_conn,
        },
        "bulk_load": {
            "load_orders_500k_ms": load_orders_ms,
            "orders_rows_per_sec": round(NUM_ORDERS / (load_orders_ms / 1000.0), 2),
            "index_build_ms": index_build_ms,
            "datadir_total_mb": disk_mb,
            "wiredtiger_orders_storage_mb": round(orders_stats.get("storageSize", 0) / 1048576.0, 2),
            "wiredtiger_orders_uncompressed_mb": round(orders_stats.get("size", 0) / 1048576.0, 2),
        },
        "oltp": oltp,
        "analytics": ana,
        "json_nested": jt,
        "concurrency": conc,
    }


# /* ==========================================================================
#    3. COCKROACHDB v25.1.0 BENCHMARK (1-Node & 3-Node Local Raft Cluster)
#    ========================================================================== */


def _load_sql_csv_batches(conn, engine_type: str, csv_path: str, sql_pg: str, sql_my: str, transform_fn, max_rows: int = None, batch_size: int = 2000) -> float:
    t0 = time.perf_counter()
    batch = []
    count = 0
    with conn.cursor() as cur:
        with open(csv_path, "r", encoding="utf-8") as f:
            for row in csv.reader(f):
                batch.append(transform_fn(row))
                count += 1
                if len(batch) >= batch_size:
                    if engine_type == "pg":
                        psycopg2.extras.execute_values(cur, sql_pg, batch, page_size=batch_size)
                    else:
                        cur.executemany(sql_my, batch)
                    conn.commit()
                    batch = []
                if max_rows and count >= max_rows:
                    break
        if batch:
            if engine_type == "pg":
                psycopg2.extras.execute_values(cur, sql_pg, batch, page_size=batch_size)
            else:
                cur.executemany(sql_my, batch)
            conn.commit()
    return round((time.perf_counter() - t0) * 1000.0, 2)


def bench_cockroach(nodes: int = 1, duration_sec: float = 4.0) -> Dict[str, Any]:
    label = f"cockroachdb_{nodes}n"
    print("\n============================================================", flush=True)
    print(f"Running COCKROACHDB v25.1.0 ({nodes}-Node NewSQL {'Raft Quorum' if nodes == 3 else 'Single-Node'})", flush=True)
    print("============================================================", flush=True)

    inst = CockroachInstance(POLY_DATA_DIR, nodes=nodes, cache_mb=1024)
    inst.init()
    inst.start()
    time.sleep(2.0)

    max_orders = NUM_ORDERS if nodes == 1 else 50_000

    try:
        idle_fresh = sample_process_trees(inst.get_pids())
        node_pss = [sample_process_trees([p])["pss_mb"] for p in inst.get_pids()]
        settings = inst.get_settings()
        print(f"[idle_fresh] total PSS={idle_fresh['pss_mb']}MB per_node={node_pss} thr={idle_fresh['threads']}", flush=True)

        conn = inst.connect()
        with conn.cursor() as cur:
            cur.execute("""
                CREATE TABLE users (
                    id INT8 PRIMARY KEY,
                    email VARCHAR(120) UNIQUE NOT NULL,
                    name VARCHAR(80) NOT NULL,
                    region VARCHAR(24) NOT NULL,
                    tier VARCHAR(16) NOT NULL,
                    created_at TIMESTAMP NOT NULL,
                    profile JSONB NOT NULL
                );
                CREATE TABLE products (
                    id INT8 PRIMARY KEY,
                    sku VARCHAR(32) UNIQUE NOT NULL,
                    category VARCHAR(32) NOT NULL,
                    title VARCHAR(160) NOT NULL,
                    price_cents INT4 NOT NULL,
                    stock INT4 NOT NULL,
                    attributes JSONB NOT NULL
                );
                CREATE TABLE orders (
                    id INT8 PRIMARY KEY,
                    user_id INT8 NOT NULL,
                    product_id INT8 NOT NULL,
                    status VARCHAR(16) NOT NULL,
                    quantity INT2 NOT NULL,
                    total_cents INT4 NOT NULL,
                    region VARCHAR(24) NOT NULL,
                    created_at TIMESTAMP NOT NULL,
                    updated_at TIMESTAMP NOT NULL,
                    note VARCHAR(160) NOT NULL,
                    metadata JSONB NOT NULL
                );
                CREATE TABLE orders_write_test (
                    id INT8 DEFAULT unique_rowid() PRIMARY KEY,
                    user_id INT8 NOT NULL,
                    product_id INT8 NOT NULL,
                    status VARCHAR(16) NOT NULL,
                    total_cents INT4 NOT NULL,
                    note VARCHAR(160) NOT NULL
                );
                CREATE TABLE orders_rw_log (
                    id INT8 DEFAULT unique_rowid() PRIMARY KEY,
                    worker_id INT4 NOT NULL,
                    order_ref INT8 NOT NULL,
                    amount INT4 NOT NULL
                );
            """)
        conn.commit()

        if nodes == 1:
            _load_sql_csv_batches(
                conn, "pg", os.path.join(CSV_DIR, "users.csv"),
                "INSERT INTO users VALUES %s", "",
                lambda r: (int(r[0]), r[1], r[2], r[3], r[4], r[5], r[6]),
                batch_size=2500,
            )
            _load_sql_csv_batches(
                conn, "pg", os.path.join(CSV_DIR, "products.csv"),
                "INSERT INTO products VALUES %s", "",
                lambda r: (int(r[0]), r[1], r[2], r[3], int(r[4]), int(r[5]), r[6]),
                batch_size=2500,
            )

        load_orders_ms = _load_sql_csv_batches(
            conn, "pg", os.path.join(CSV_DIR, "orders.csv"),
            "INSERT INTO orders VALUES %s", "",
            lambda r: (int(r[0]), int(r[1]), int(r[2]), r[3], int(r[4]), int(r[5]), r[6], r[7], r[8], r[9], r[10]),
            max_rows=max_orders,
            batch_size=2500,
        )

        ti0 = time.perf_counter()
        with conn.cursor() as cur:
            cur.execute("CREATE INDEX idx_orders_user_created ON orders (user_id, created_at)")
            cur.execute("CREATE INDEX idx_orders_product ON orders (product_id)")
            cur.execute("CREATE INDEX idx_orders_status ON orders (status)")
            cur.execute("CREATE INDEX idx_orders_created ON orders (created_at)")
            if nodes == 1:
                cur.execute("CREATE INDEX idx_users_region_tier ON users (region, tier)")
                cur.execute("CREATE INDEX idx_products_cat ON products (category)")
        conn.commit()
        index_build_ms = round((time.perf_counter() - ti0) * 1000.0, 2)

        conn.autocommit = True
        with conn.cursor() as cur:
            cur.execute("ANALYZE orders")
            if nodes == 1:
                cur.execute("ANALYZE users")
                cur.execute("ANALYZE products")
        conn.autocommit = False
        conn.close()

        time.sleep(1.5)
        idle_loaded = sample_process_trees(inst.get_pids())
        disk_mb = dir_size_mb(inst.cluster_dir)
        print(
            f"[loaded {max_orders}] orders={load_orders_ms}ms ({round(max_orders / (load_orders_ms / 1000), 1)}/s) | "
            f"idx={index_build_ms}ms | disk={disk_mb}MB | PSS={idle_loaded['pss_mb']}MB",
            flush=True,
        )

        # Connection latency & scaling
        c_lats = []
        for _ in range(100):
            q0 = time.perf_counter_ns()
            cc = inst.connect()
            with cc.cursor() as cur:
                cur.execute("SELECT 1")
                cur.fetchone()
            cc.close()
            c_lats.append((time.perf_counter_ns() - q0) / 1e6)

        pts = [{"connections": 0, "pss_mb": idle_loaded["pss_mb"], "processes": idle_loaded["processes"], "threads": idle_loaded["threads"]}]
        conns = []
        try:
            for n in (1, 10, 25, 50, 100):
                while len(conns) < n:
                    cc = inst.connect(node_idx=len(conns))
                    with cc.cursor() as cur:
                        cur.execute("SELECT total_cents FROM orders WHERE id = %s", ((len(conns) % max_orders) + 1,))
                        cur.fetchone()
                    cc.commit()
                    conns.append(cc)
                time.sleep(0.3)
                snap = sample_process_trees(inst.get_pids())
                pts.append({"connections": n, "pss_mb": snap["pss_mb"], "processes": snap["processes"], "threads": snap["threads"]})
        finally:
            for cc in conns:
                cc.close()
        time.sleep(1.0)
        after_close = sample_process_trees(inst.get_pids())
        mb_per_conn = round((pts[-1]["pss_mb"] - pts[1]["pss_mb"]) / 99.0, 3)
        print(f"[conn] p50={summarize_ms(c_lats)['p50_ms']}ms | marginal={mb_per_conn}MB/conn", flush=True)

        # Single-thread OLTP
        conn = inst.connect()
        rng = random.Random(101)
        oltp = {}

        with conn.cursor() as cur:
            cur.execute("SELECT COUNT(*) FROM orders WHERE id <= 20000")
            cur.fetchone()
        conn.commit()

        # PK point lookup
        ids = [rng.randint(1, max_orders) for _ in range(1500)]
        lats = []
        t0 = time.perf_counter()
        with conn.cursor() as cur:
            for oid in ids:
                q0 = time.perf_counter_ns()
                cur.execute("SELECT id, user_id, product_id, status, total_cents, note FROM orders WHERE id = %s", (oid,))
                cur.fetchone()
                lats.append((time.perf_counter_ns() - q0) / 1e6)
        conn.commit()
        oltp["pk_point_lookup"] = summarize_ms(lats, time.perf_counter() - t0)

        # PK range 200
        starts = [rng.randint(1, max_orders - 250) for _ in range(400)]
        lats = []
        t0 = time.perf_counter()
        with conn.cursor() as cur:
            for st in starts:
                q0 = time.perf_counter_ns()
                cur.execute("SELECT id, user_id, total_cents, status FROM orders WHERE id BETWEEN %s AND %s", (st, st + 199))
                cur.fetchall()
                lats.append((time.perf_counter_ns() - q0) / 1e6)
        conn.commit()
        oltp["pk_range_scan_200"] = summarize_ms(lats, time.perf_counter() - t0)

        # Secondary index lookup
        uids = [rng.randint(1, NUM_USERS) for _ in range(800)]
        lats = []
        t0 = time.perf_counter()
        with conn.cursor() as cur:
            for uid in uids:
                q0 = time.perf_counter_ns()
                cur.execute("SELECT id, product_id, total_cents, status FROM orders WHERE user_id = %s", (uid,))
                cur.fetchall()
                lats.append((time.perf_counter_ns() - q0) / 1e6)
        conn.commit()
        oltp["secondary_idx_lookup"] = summarize_ms(lats, time.perf_counter() - t0)

        # Single ACID INSERT (real Raft fsync / 3-node Raft quorum!)
        lats = []
        t0 = time.perf_counter()
        with conn.cursor() as cur:
            for i in range(300):
                q0 = time.perf_counter_ns()
                cur.execute(
                    "INSERT INTO orders_write_test (user_id, product_id, status, total_cents, note) VALUES (%s, %s, %s, %s, %s)",
                    ((i % NUM_USERS) + 1, (i % NUM_PRODUCTS) + 1, "paid", 1500 + i, f"crdb-{nodes}n-{i}"),
                )
                conn.commit()
                lats.append((time.perf_counter_ns() - q0) / 1e6)
        oltp["single_insert_acid"] = summarize_ms(lats, time.perf_counter() - t0)

        # Batch INSERT 1,000
        lats = []
        t0 = time.perf_counter()
        with conn.cursor() as cur:
            for b in range(10):
                rows = [((b * 1000 + i) % NUM_USERS + 1, i % NUM_PRODUCTS + 1, "paid", 2000 + i, f"cb-{b}-{i}") for i in range(1000)]
                q0 = time.perf_counter_ns()
                psycopg2.extras.execute_values(
                    cur, "INSERT INTO orders_write_test (user_id, product_id, status, total_cents, note) VALUES %s", rows, page_size=1000
                )
                conn.commit()
                lats.append((time.perf_counter_ns() - q0) / 1e6)
        el = time.perf_counter() - t0
        bs = summarize_ms(lats, el)
        bs["rows_per_sec"] = round(10_000 / el, 2)
        oltp["batch_insert_1000"] = bs

        # Point UPDATE (Raft quorum!)
        up_ids = [rng.randint(1, max_orders) for _ in range(300)]
        lats = []
        t0 = time.perf_counter()
        with conn.cursor() as cur:
            for oid in up_ids:
                q0 = time.perf_counter_ns()
                cur.execute("UPDATE orders SET total_cents = total_cents + 1 WHERE id = %s", (oid,))
                conn.commit()
                lats.append((time.perf_counter_ns() - q0) / 1e6)
        oltp["point_update_non_indexed"] = summarize_ms(lats, time.perf_counter() - t0)

        for k, v in oltp.items():
            print(f"  {k:26s}: p50={v['p50_ms']:7.3f}ms p95={v['p95_ms']:7.3f}ms ops/s={v['ops_per_sec']:8.1f}", flush=True)

        # Analytical queries & JSONB Inverted Index (on 1-node full 500k dataset)
        ana: Dict[str, Any] = {"supported": True}
        jt: Dict[str, Any] = {"supported": True}
        if nodes == 1:
            queries = {
                "q1_count_star": "SELECT COUNT(*) FROM orders",
                "q2_join_group": """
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
                "q3_window_rolling": """
                    WITH monthly AS (
                        SELECT p.category, to_char(o.created_at, 'YYYY-MM') AS ym, SUM(o.total_cents) AS rev
                        FROM orders o
                        JOIN products p ON o.product_id = p.id
                        WHERE o.status = 'delivered'
                        GROUP BY p.category, to_char(o.created_at, 'YYYY-MM')
                    )
                    SELECT category, ym, rev,
                           RANK() OVER (PARTITION BY ym ORDER BY rev DESC) AS cat_rank,
                           ROUND(AVG(rev) OVER (PARTITION BY category ORDER BY ym ROWS BETWEEN 2 PRECEDING AND CURRENT ROW), 2) AS ma3_rev
                    FROM monthly
                    ORDER BY ym DESC, cat_rank ASC
                    LIMIT 36
                """,
                "q4_cohort_cte": """
                    WITH user_stats AS (
                        SELECT user_id, COUNT(*) AS cnt, SUM(total_cents) AS spend
                        FROM orders WHERE status = 'delivered'
                        GROUP BY user_id HAVING COUNT(*) >= 15
                    )
                    SELECT u.tier, u.region, COUNT(*) AS vip_users,
                           SUM(s.spend) AS total_vip_spend, ROUND(AVG(s.cnt), 2) AS avg_orders
                    FROM user_stats s JOIN users u ON u.id = s.user_id
                    GROUP BY u.tier, u.region ORDER BY total_vip_spend DESC
                """,
                "q5_parallel_heavy_agg": """
                    SELECT region, status, COUNT(*) AS cnt,
                           SUM(total_cents) AS total_rev,
                           ROUND(AVG(quantity), 4) AS avg_qty,
                           MAX(total_cents) AS max_order
                    FROM orders GROUP BY region, status ORDER BY total_rev DESC
                """,
            }
            for qid, sql in queries.items():
                with conn.cursor() as cur:
                    cur.execute(sql)
                    rows = cur.fetchall()
                conn.commit()
                lats = []
                for _ in range(3):
                    q0 = time.perf_counter_ns()
                    with conn.cursor() as cur:
                        cur.execute(sql)
                        rows = cur.fetchall()
                    lats.append((time.perf_counter_ns() - q0) / 1e6)
                conn.commit()
                s = summarize_ms(lats)
                s["row_count"] = len(rows)
                s["first_row_sample"] = [str(x) for x in rows[0][:3]] if rows else []
                ana[qid] = s
                print(f"  [analytics] {qid:22s}: p50={s['p50_ms']:7.1f}ms rows={s['row_count']} sample={s['first_row_sample']}", flush=True)

            conn.close()
            conc = run_concurrency_generic(label, _worker_crdb, inst.ports, inst.get_pids(), max_orders, duration_sec)

            # JSONB + Inverted Index
            conn = inst.connect()
            def tq(sql, runs=3):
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
                s = summarize_ms(lats)
                s["result"] = [int(x) if x is not None else 0 for x in res]
                return s

            q_kv = "SELECT COUNT(*) FROM orders WHERE metadata @> '{\"channel\":\"ios\",\"coupon\":\"VIP20\"}'"
            q_arr = "SELECT COUNT(*) FROM orders WHERE metadata @> '{\"flags\":[\"express\",\"b2b\"]}'"
            jt["json_kv_unindexed"] = tq(q_kv, runs=3)
            jt["json_array_unindexed"] = tq(q_arr, runs=3)
            t_ji0 = time.perf_counter()
            with conn.cursor() as cur:
                cur.execute("CREATE INVERTED INDEX idx_orders_meta_inv ON orders (metadata)")
            conn.commit()
            jt["json_index_build_ms"] = round((time.perf_counter() - t_ji0) * 1000.0, 2)
            jt["json_kv_indexed"] = tq(q_kv, runs=15)
            jt["json_array_indexed"] = tq(q_arr, runs=15)
            print(
                f"  [JSONB INVERTED] kv: {jt['json_kv_unindexed']['p50_ms']:.1f}->{jt['json_kv_indexed']['p50_ms']:.2f}ms (cnt={jt['json_kv_indexed']['result']}) | "
                f"arr: {jt['json_array_unindexed']['p50_ms']:.1f}->{jt['json_array_indexed']['p50_ms']:.2f}ms | idx_build={jt['json_index_build_ms']}ms",
                flush=True,
            )
            conn.close()
        else:
            conn.close()
            conc = run_concurrency_generic(label, _worker_crdb, inst.ports, inst.get_pids(), max_orders, duration_sec)
            ana = {"supported": True, "note": "3ノードRaft構成はコンセンサス書込・分散読取・3ノード合算メモリ比較に特化（50万行分析SQLは1ノード版で実施）"}
            jt = {"supported": True, "note": "1ノード版と同一のJSONB Inverted Indexをサポート"}
    finally:
        inst.stop()

    return {
        "engine_id": label,
        "name": f"CockroachDB v25.1 ({'1-Node' if nodes == 1 else '3-Node Raft'})",
        "category": "NewSQL (Distributed SQL)",
        "settings": settings,
        "memory": {
            "idle_fresh": idle_fresh,
            "idle_loaded": idle_loaded,
            "per_node_fresh_pss_mb": node_pss,
            "after_close": after_close,
            "scaling_points": pts,
            "connect_p50_ms": summarize_ms(c_lats)["p50_ms"],
            "connect_p95_ms": summarize_ms(c_lats)["p95_ms"],
            "marginal_pss_mb_per_conn": mb_per_conn,
        },
        "bulk_load": {
            "rows_loaded": max_orders,
            "load_orders_500k_ms": load_orders_ms if nodes == 1 else None,
            "load_orders_ms": load_orders_ms,
            "orders_rows_per_sec": round(max_orders / (load_orders_ms / 1000.0), 2),
            "index_build_ms": index_build_ms,
            "datadir_total_mb": disk_mb,
        },
        "oltp": oltp,
        "analytics": ana,
        "json_nested": jt,
        "concurrency": conc,
    }


# /* ==========================================================================
#    4. TiDB v8.5.0 BENCHMARK (PD + TiKV 1GB + TiDB)
#    ========================================================================== */


def bench_tidb(duration_sec: float = 4.0) -> Dict[str, Any]:
    print("\n============================================================", flush=True)
    print("Running TiDB v8.5.0 (NewSQL: TiDB + TiKV 1GB + PD)", flush=True)
    print("============================================================", flush=True)

    inst = TiDBInstance(POLY_DATA_DIR, cache_mb=1024)
    inst.init()
    inst.start()
    time.sleep(2.5)

    try:
        idle_fresh = sample_process_trees(inst.get_pids())
        comp_fresh = {k: sample_process_trees([v])["pss_mb"] for k, v in inst.pids.items()}
        settings = inst.get_settings()
        print(f"[idle_fresh] total PSS={idle_fresh['pss_mb']}MB breakdown={comp_fresh} thr={idle_fresh['threads']}", flush=True)

        conn = inst.connect()
        with conn.cursor() as cur:
            for stmt in [
                """CREATE TABLE users (
                    id BIGINT PRIMARY KEY, email VARCHAR(120) UNIQUE NOT NULL, name VARCHAR(80) NOT NULL,
                    region VARCHAR(24) NOT NULL, tier VARCHAR(16) NOT NULL, created_at DATETIME NOT NULL, profile JSON NOT NULL
                )""",
                """CREATE TABLE products (
                    id BIGINT PRIMARY KEY, sku VARCHAR(32) UNIQUE NOT NULL, category VARCHAR(32) NOT NULL,
                    title VARCHAR(160) NOT NULL, price_cents INT NOT NULL, stock INT NOT NULL, attributes JSON NOT NULL
                )""",
                """CREATE TABLE orders (
                    id BIGINT PRIMARY KEY, user_id BIGINT NOT NULL, product_id BIGINT NOT NULL, status VARCHAR(16) NOT NULL,
                    quantity SMALLINT NOT NULL, total_cents INT NOT NULL, region VARCHAR(24) NOT NULL,
                    created_at DATETIME NOT NULL, updated_at DATETIME NOT NULL, note VARCHAR(160) NOT NULL, metadata JSON NOT NULL
                )""",
                """CREATE TABLE orders_write_test (
                    id BIGINT AUTO_RANDOM PRIMARY KEY, user_id BIGINT NOT NULL, product_id BIGINT NOT NULL,
                    status VARCHAR(16) NOT NULL, total_cents INT NOT NULL, note VARCHAR(160) NOT NULL
                )""",
                """CREATE TABLE orders_rw_log (
                    id BIGINT AUTO_RANDOM PRIMARY KEY, worker_id INT NOT NULL, order_ref BIGINT NOT NULL, amount INT NOT NULL
                )""",
            ]:
                cur.execute(stmt)
        conn.commit()

        _load_sql_csv_batches(
            conn, "my", os.path.join(CSV_DIR, "users.csv"), "",
            "INSERT INTO users VALUES (%s, %s, %s, %s, %s, %s, %s)",
            lambda r: (int(r[0]), r[1], r[2], r[3], r[4], r[5], r[6]),
            batch_size=2500,
        )
        _load_sql_csv_batches(
            conn, "my", os.path.join(CSV_DIR, "products.csv"), "",
            "INSERT INTO products VALUES (%s, %s, %s, %s, %s, %s, %s)",
            lambda r: (int(r[0]), r[1], r[2], r[3], int(r[4]), int(r[5]), r[6]),
            batch_size=2500,
        )
        load_orders_ms = _load_sql_csv_batches(
            conn, "my", os.path.join(CSV_DIR, "orders.csv"), "",
            "INSERT INTO orders VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s)",
            lambda r: (int(r[0]), int(r[1]), int(r[2]), r[3], int(r[4]), int(r[5]), r[6], r[7], r[8], r[9], r[10]),
            batch_size=2500,
        )

        ti0 = time.perf_counter()
        with conn.cursor() as cur:
            for stmt in [
                "CREATE INDEX idx_orders_user_created ON orders (user_id, created_at)",
                "CREATE INDEX idx_orders_product ON orders (product_id)",
                "CREATE INDEX idx_orders_status ON orders (status)",
                "CREATE INDEX idx_orders_created ON orders (created_at)",
                "CREATE INDEX idx_users_region_tier ON users (region, tier)",
                "CREATE INDEX idx_products_cat ON products (category)",
            ]:
                cur.execute(stmt)
            for t in ("users", "products", "orders"):
                cur.execute(f"ANALYZE TABLE {t}")
        conn.commit()
        index_build_ms = round((time.perf_counter() - ti0) * 1000.0, 2)
        conn.close()

        time.sleep(1.5)
        idle_loaded = sample_process_trees(inst.get_pids())
        comp_loaded = {k: sample_process_trees([v])["pss_mb"] for k, v in inst.pids.items()}
        disk_mb = dir_size_mb(inst.cluster_dir)
        print(
            f"[loaded 500k] orders={load_orders_ms}ms ({round(NUM_ORDERS / (load_orders_ms / 1000), 1)}/s) | "
            f"idx={index_build_ms}ms | disk={disk_mb}MB | PSS={idle_loaded['pss_mb']}MB {comp_loaded}",
            flush=True,
        )

        # Connection latency & scaling
        c_lats = []
        for _ in range(100):
            q0 = time.perf_counter_ns()
            tc = inst.connect()
            with tc.cursor() as cur:
                cur.execute("SELECT 1")
                cur.fetchone()
            tc.close()
            c_lats.append((time.perf_counter_ns() - q0) / 1e6)

        pts = [{"connections": 0, "pss_mb": idle_loaded["pss_mb"], "processes": idle_loaded["processes"], "threads": idle_loaded["threads"]}]
        conns = []
        try:
            for n in (1, 10, 25, 50, 100):
                while len(conns) < n:
                    tc = inst.connect()
                    with tc.cursor() as cur:
                        cur.execute("SELECT total_cents FROM orders WHERE id = %s", (len(conns) + 1,))
                        cur.fetchone()
                    tc.commit()
                    conns.append(tc)
                time.sleep(0.3)
                snap = sample_process_trees(inst.get_pids())
                pts.append({"connections": n, "pss_mb": snap["pss_mb"], "processes": snap["processes"], "threads": snap["threads"]})
        finally:
            for tc in conns:
                tc.close()
        time.sleep(1.0)
        after_close = sample_process_trees(inst.get_pids())
        mb_per_conn = round((pts[-1]["pss_mb"] - pts[1]["pss_mb"]) / 99.0, 3)
        print(f"[conn] p50={summarize_ms(c_lats)['p50_ms']}ms | marginal={mb_per_conn}MB/conn", flush=True)

        # Single-thread OLTP
        conn = inst.connect()
        rng = random.Random(101)
        oltp = {}
        with conn.cursor() as cur:
            cur.execute("SELECT COUNT(*) FROM orders WHERE id <= 20000")
            cur.fetchone()
        conn.commit()

        # PK Point Lookup
        ids = [rng.randint(1, NUM_ORDERS) for _ in range(1500)]
        lats = []
        t0 = time.perf_counter()
        with conn.cursor() as cur:
            for oid in ids:
                q0 = time.perf_counter_ns()
                cur.execute("SELECT id, user_id, product_id, status, total_cents, note FROM orders WHERE id = %s", (oid,))
                cur.fetchone()
                lats.append((time.perf_counter_ns() - q0) / 1e6)
        conn.commit()
        oltp["pk_point_lookup"] = summarize_ms(lats, time.perf_counter() - t0)

        # PK Range 200
        starts = [rng.randint(1, NUM_ORDERS - 250) for _ in range(400)]
        lats = []
        t0 = time.perf_counter()
        with conn.cursor() as cur:
            for st in starts:
                q0 = time.perf_counter_ns()
                cur.execute("SELECT id, user_id, total_cents, status FROM orders WHERE id BETWEEN %s AND %s", (st, st + 199))
                cur.fetchall()
                lats.append((time.perf_counter_ns() - q0) / 1e6)
        conn.commit()
        oltp["pk_range_scan_200"] = summarize_ms(lats, time.perf_counter() - t0)

        # Secondary Index Lookup
        uids = [rng.randint(1, NUM_USERS) for _ in range(800)]
        lats = []
        t0 = time.perf_counter()
        with conn.cursor() as cur:
            for uid in uids:
                q0 = time.perf_counter_ns()
                cur.execute("SELECT id, product_id, total_cents, status FROM orders WHERE user_id = %s", (uid,))
                cur.fetchall()
                lats.append((time.perf_counter_ns() - q0) / 1e6)
        conn.commit()
        oltp["secondary_idx_lookup"] = summarize_ms(lats, time.perf_counter() - t0)

        # Single ACID INSERT (Percolator 2PC + TiKV sync-log)
        lats = []
        t0 = time.perf_counter()
        with conn.cursor() as cur:
            for i in range(300):
                q0 = time.perf_counter_ns()
                cur.execute(
                    "INSERT INTO orders_write_test (user_id, product_id, status, total_cents, note) VALUES (%s, %s, %s, %s, %s)",
                    ((i % NUM_USERS) + 1, (i % NUM_PRODUCTS) + 1, "paid", 1500 + i, f"tidb-{i}"),
                )
                conn.commit()
                lats.append((time.perf_counter_ns() - q0) / 1e6)
        oltp["single_insert_acid"] = summarize_ms(lats, time.perf_counter() - t0)

        # Batch INSERT 1,000
        lats = []
        t0 = time.perf_counter()
        with conn.cursor() as cur:
            for b in range(10):
                rows = [((b * 1000 + i) % NUM_USERS + 1, i % NUM_PRODUCTS + 1, "paid", 2000 + i, f"tb-{b}-{i}") for i in range(1000)]
                q0 = time.perf_counter_ns()
                cur.executemany(
                    "INSERT INTO orders_write_test (user_id, product_id, status, total_cents, note) VALUES (%s, %s, %s, %s, %s)",
                    rows,
                )
                conn.commit()
                lats.append((time.perf_counter_ns() - q0) / 1e6)
        el = time.perf_counter() - t0
        bs = summarize_ms(lats, el)
        bs["rows_per_sec"] = round(10_000 / el, 2)
        oltp["batch_insert_1000"] = bs

        # Point UPDATE
        up_ids = [rng.randint(1, NUM_ORDERS) for _ in range(300)]
        lats = []
        t0 = time.perf_counter()
        with conn.cursor() as cur:
            for oid in up_ids:
                q0 = time.perf_counter_ns()
                cur.execute("UPDATE orders SET total_cents = total_cents + 1 WHERE id = %s", (oid,))
                conn.commit()
                lats.append((time.perf_counter_ns() - q0) / 1e6)
        oltp["point_update_non_indexed"] = summarize_ms(lats, time.perf_counter() - t0)

        for k, v in oltp.items():
            print(f"  {k:26s}: p50={v['p50_ms']:7.3f}ms p95={v['p95_ms']:7.3f}ms ops/s={v['ops_per_sec']:8.1f}", flush=True)

        # Analytical SQL (exact same 5 queries!)
        queries = {
            "q1_count_star": "SELECT COUNT(*) FROM orders",
            "q2_join_group": """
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
            "q3_window_rolling": """
                WITH monthly AS (
                    SELECT p.category, DATE_FORMAT(o.created_at, '%Y-%m') AS ym, SUM(o.total_cents) AS rev
                    FROM orders o
                    JOIN products p ON o.product_id = p.id
                    WHERE o.status = 'delivered'
                    GROUP BY p.category, DATE_FORMAT(o.created_at, '%Y-%m')
                )
                SELECT category, ym, rev,
                       RANK() OVER (PARTITION BY ym ORDER BY rev DESC) AS cat_rank,
                       ROUND(AVG(rev) OVER (PARTITION BY category ORDER BY ym ROWS BETWEEN 2 PRECEDING AND CURRENT ROW), 2) AS ma3_rev
                FROM monthly
                ORDER BY ym DESC, cat_rank ASC
                LIMIT 36
            """,
            "q4_cohort_cte": """
                WITH user_stats AS (
                    SELECT user_id, COUNT(*) AS cnt, SUM(total_cents) AS spend
                    FROM orders WHERE status = 'delivered'
                    GROUP BY user_id HAVING COUNT(*) >= 15
                )
                SELECT u.tier, u.region, COUNT(*) AS vip_users,
                       SUM(s.spend) AS total_vip_spend, ROUND(AVG(s.cnt), 2) AS avg_orders
                FROM user_stats s JOIN users u ON u.id = s.user_id
                GROUP BY u.tier, u.region ORDER BY total_vip_spend DESC
            """,
            "q5_parallel_heavy_agg": """
                SELECT region, status, COUNT(*) AS cnt,
                       SUM(total_cents) AS total_rev,
                       ROUND(AVG(quantity), 4) AS avg_qty,
                       MAX(total_cents) AS max_order
                FROM orders GROUP BY region, status ORDER BY total_rev DESC
            """,
        }
        ana: Dict[str, Any] = {"supported": True}
        for qid, sql in queries.items():
            with conn.cursor() as cur:
                cur.execute(sql)
                rows = cur.fetchall()
            conn.commit()
            lats = []
            for _ in range(3):
                q0 = time.perf_counter_ns()
                with conn.cursor() as cur:
                    cur.execute(sql)
                    rows = cur.fetchall()
                lats.append((time.perf_counter_ns() - q0) / 1e6)
            conn.commit()
            s = summarize_ms(lats)
            s["row_count"] = len(rows)
            s["first_row_sample"] = [str(x) for x in rows[0][:3]] if rows else []
            ana[qid] = s
            print(f"  [analytics] {qid:22s}: p50={s['p50_ms']:7.1f}ms rows={s['row_count']} sample={s['first_row_sample']}", flush=True)

        conn.close()
        conc = run_concurrency_generic("tidb", _worker_tidb, inst.port, inst.get_pids(), NUM_ORDERS, duration_sec)

        # JSON generated column + index test on TiDB
        conn = inst.connect()
        def tq(sql, runs=3):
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
            s = summarize_ms(lats)
            s["result"] = [int(x) if x is not None else 0 for x in res]
            return s

        jt: Dict[str, Any] = {"supported": True}
        q_kv_u = "SELECT COUNT(*) FROM orders WHERE JSON_UNQUOTE(JSON_EXTRACT(metadata, '$.channel')) = 'ios' AND JSON_UNQUOTE(JSON_EXTRACT(metadata, '$.coupon')) = 'VIP20'"
        q_arr_u = "SELECT COUNT(*) FROM orders WHERE JSON_CONTAINS(metadata->'$.flags', '\"express\"') AND JSON_CONTAINS(metadata->'$.flags', '\"b2b\"')"
        jt["json_kv_unindexed"] = tq(q_kv_u, runs=3)
        jt["json_array_unindexed"] = tq(q_arr_u, runs=3)

        t_ji0 = time.perf_counter()
        with conn.cursor() as cur:
            cur.execute("ALTER TABLE orders ADD COLUMN meta_channel VARCHAR(16) GENERATED ALWAYS AS (JSON_UNQUOTE(JSON_EXTRACT(metadata, '$.channel'))) VIRTUAL")
            cur.execute("ALTER TABLE orders ADD COLUMN meta_coupon VARCHAR(24) GENERATED ALWAYS AS (JSON_UNQUOTE(JSON_EXTRACT(metadata, '$.coupon'))) VIRTUAL")
            cur.execute("CREATE INDEX idx_orders_meta_ch_cp ON orders (meta_channel, meta_coupon)")
            cur.execute("CREATE INDEX idx_orders_meta_flags ON orders ((CAST(metadata->'$.flags' AS CHAR(20) ARRAY)))")
        conn.commit()
        jt["json_index_build_ms"] = round((time.perf_counter() - t_ji0) * 1000.0, 2)
        jt["json_kv_indexed"] = tq("SELECT COUNT(*) FROM orders WHERE meta_channel = 'ios' AND meta_coupon = 'VIP20'", runs=15)
        jt["json_array_indexed"] = tq("SELECT COUNT(*) FROM orders WHERE 'express' MEMBER OF (metadata->'$.flags') AND 'b2b' MEMBER OF (metadata->'$.flags')", runs=15)
        print(
            f"  [TiDB JSON] kv: {jt['json_kv_unindexed']['p50_ms']:.1f}->{jt['json_kv_indexed']['p50_ms']:.2f}ms (cnt={jt['json_kv_indexed']['result']}) | "
            f"arr: {jt['json_array_unindexed']['p50_ms']:.1f}->{jt['json_array_indexed']['p50_ms']:.2f}ms (cnt={jt['json_array_indexed']['result']}) | idx_build={jt['json_index_build_ms']}ms",
            flush=True,
        )
        conn.close()
    finally:
        inst.stop()

    return {
        "engine_id": "tidb",
        "name": "TiDB v8.5.0 (PD+TiKV+TiDB)",
        "category": "NewSQL (Distributed SQL)",
        "settings": settings,
        "memory": {
            "idle_fresh": idle_fresh,
            "idle_loaded": idle_loaded,
            "component_fresh_pss_mb": comp_fresh,
            "component_loaded_pss_mb": comp_loaded,
            "after_close": after_close,
            "scaling_points": pts,
            "connect_p50_ms": summarize_ms(c_lats)["p50_ms"],
            "connect_p95_ms": summarize_ms(c_lats)["p95_ms"],
            "marginal_pss_mb_per_conn": mb_per_conn,
        },
        "bulk_load": {
            "load_orders_500k_ms": load_orders_ms,
            "orders_rows_per_sec": round(NUM_ORDERS / (load_orders_ms / 1000.0), 2),
            "index_build_ms": index_build_ms,
            "datadir_total_mb": disk_mb,
        },
        "oltp": oltp,
        "analytics": ana,
        "json_nested": jt,
        "concurrency": conc,
    }


def extract_rdbms_baselines() -> Dict[str, Any]:
    """Pull exact already-measured PostgreSQL 16 & MySQL 8.0 (Tuned 1GB) numbers into the unified schema."""
    bench_path = os.path.join(RESULTS_DIR, "benchmark_results.json")
    with open(bench_path, "r", encoding="utf-8") as f:
        d = json.load(f)

    out = {}
    for eng, name in (("postgresql", "PostgreSQL 16.16"), ("mysql", "MySQL 8.0.46 (InnoDB)")):
        r = d["runs"]["tuned"][eng]
        pts = [
            {
                "connections": p["connections"],
                "pss_mb": p["warm"]["pss_mb"],
                "processes": p["warm"]["processes"],
                "threads": p["warm"]["threads"],
            }
            for p in r["connection_scaling"]["scaling_points"]
            if p["connections"] <= 100
        ]
        out[eng] = {
            "engine_id": eng,
            "name": name,
            "category": "RDBMS",
            "settings": r["settings"],
            "memory": {
                "idle_fresh": r["memory_baseline"]["idle_fresh"],
                "idle_fresh_default_mb": d["runs"]["default"][eng]["memory_baseline"]["idle_fresh"]["pss_mb"],
                "idle_loaded": r["memory_baseline"]["idle_loaded"],
                "after_close": r["connection_scaling"]["after_close"],
                "scaling_points": pts,
                "connect_p50_ms": r["connection_scaling"]["connect_select1_close"]["p50_ms"],
                "connect_p95_ms": r["connection_scaling"]["connect_select1_close"]["p95_ms"],
                "marginal_pss_mb_per_conn": r["connection_scaling"]["marginal_pss_mb_per_conn_warm"],
            },
            "bulk_load": {
                "load_orders_500k_ms": r["bulk_load_and_storage"]["load_orders_ms"],
                "orders_rows_per_sec": r["bulk_load_and_storage"]["orders_rows_per_sec"],
                "index_build_ms": r["bulk_load_and_storage"]["index_build_ms"],
                "datadir_total_mb": r["bulk_load_and_storage"]["datadir_total_mb"],
                "core_total_mb": r["bulk_load_and_storage"]["core_total_mb"],
            },
            "oltp": r["oltp_single_thread"],
            "analytics": {"supported": True, **r["analytical_queries"]},
            "json_nested": {"supported": True, **r["json_and_text"]},
            "concurrency": r["concurrency"],
        }
    return out


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--engines", nargs="+", default=["redis", "mongodb", "cockroachdb_1n", "cockroachdb_3n", "tidb"])
    parser.add_argument("--duration", type=float, default=4.0)
    parser.add_argument("--merge", action="store_true")
    args = parser.parse_args()

    os.makedirs(RESULTS_DIR, exist_ok=True)
    out_path = os.path.join(RESULTS_DIR, "polyglot_results.json")

    if args.merge and os.path.exists(out_path):
        with open(out_path, "r", encoding="utf-8") as f:
            payload = json.load(f)
    else:
        payload = {
            "measured_at_utc": datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
            "reference_profile": "1GB Cache / Strict ACID (where supported)",
            "engines": extract_rdbms_baselines(),
        }

    # Always refresh RDBMS baseline extraction cleanly
    payload["engines"].update(extract_rdbms_baselines())

    runners = {
        "redis": lambda: bench_redis(args.duration),
        "mongodb": lambda: bench_mongodb(args.duration),
        "cockroachdb_1n": lambda: bench_cockroach(nodes=1, duration_sec=args.duration),
        "cockroachdb_3n": lambda: bench_cockroach(nodes=3, duration_sec=args.duration),
        "tidb": lambda: bench_tidb(args.duration),
    }

    for eng in args.engines:
        if eng not in runners:
            raise ValueError(f"Unknown engine: {eng}")
        payload["engines"][eng] = runners[eng]()
        payload["measured_at_utc"] = datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
        with open(out_path, "w", encoding="utf-8") as f:
            json.dump(payload, f, indent=2, ensure_ascii=False)

    print("\nPolyglot benchmark finished cleanly! Saved to:", out_path, flush=True)


if __name__ == "__main__":
    main()
