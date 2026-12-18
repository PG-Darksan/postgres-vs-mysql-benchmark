#!/usr/bin/env python3
"""
Isolated native lifecycle managers for NoSQL and NewSQL engines:
- Redis 7 (In-Memory Key-Value Store)
- MongoDB 8.0 (WiredTiger Document Store)
- CockroachDB v25.1 (Distributed NewSQL, Single-Node and 3-Node Local Raft Cluster)
- TiDB v8.5 (Compute/Storage-Separated Distributed NewSQL: PD + TiKV + TiDB)

Each manager exposes .init(), .start(), .stop(), and .get_pids() so our /proc
memory & CPU profiler captures exact PSS/USS/Sum-RSS/threads across every
server process (including multi-process/multi-node NewSQL clusters).
"""

import glob
import os
import shutil
import signal
import subprocess
import time
from typing import Dict, List, Optional

import MySQLdb
import psycopg2
import pymongo
import redis

TOOLS_DIR = "/home/antigravity/db_bench_tools"
MONGOD_BIN = os.path.join(TOOLS_DIR, "mongodb/bin/mongod")
COCKROACH_BIN = os.path.join(TOOLS_DIR, "cockroach/cockroach")
REDIS_BIN = "/usr/bin/redis-server"
TIUP_COMP_DIR = os.path.expanduser("~/.tiup/components")

REDIS_PORT = 63790
MONGO_PORT = 27018
CRDB_PORT = 26257
TIDB_PORT = 4000


def _find_tiup_bin(name: str) -> str:
    matches = sorted(glob.glob(os.path.join(TIUP_COMP_DIR, name, "*", f"{name}-server")))
    if not matches:
        raise FileNotFoundError(f"Could not find TiUP binary for {name}-server under {TIUP_COMP_DIR}")
    return matches[-1]


def _stop_proc(proc: Optional[subprocess.Popen], timeout: float = 20.0):
    if proc is None:
        return
    try:
        if proc.poll() is None:
            proc.terminate()
            try:
                proc.wait(timeout=timeout)
            except subprocess.TimeoutExpired:
                proc.kill()
                proc.wait(timeout=5)
    except Exception:
        pass


class RedisInstance:
    def __init__(self, base_dir: str, port: int = REDIS_PORT, aof_always: bool = False):
        self.base_dir = base_dir
        self.port = port
        self.aof_always = aof_always
        suffix = "aof" if aof_always else "mem"
        self.data_dir = os.path.join(base_dir, f"redis_{suffix}")
        self.log_file = os.path.join(base_dir, f"redis_{suffix}.log")
        self._proc: Optional[subprocess.Popen] = None
        self.pid: Optional[int] = None

    def init(self):
        self.stop()
        if os.path.exists(self.data_dir):
            shutil.rmtree(self.data_dir)
        os.makedirs(self.data_dir, exist_ok=True)

    def start(self) -> int:
        os.makedirs(self.data_dir, exist_ok=True)
        cmd = [
            REDIS_BIN,
            "--bind", "127.0.0.1",
            "--port", str(self.port),
            "--dir", self.data_dir,
            "--logfile", self.log_file,
            "--daemonize", "no",
            "--save", "",
            "--protected-mode", "no",
            "--maxclients", "1000",
        ]
        if self.aof_always:
            cmd.extend(["--appendonly", "yes", "--appendfsync", "always"])
        else:
            cmd.extend(["--appendonly", "no"])

        self._proc = subprocess.Popen(cmd, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        deadline = time.time() + 15.0
        while time.time() < deadline:
            if self._proc.poll() is not None:
                raise RuntimeError(f"redis-server exited early (code={self._proc.returncode})")
            try:
                r = self.connect()
                if r.ping():
                    r.close()
                    break
            except Exception:
                time.sleep(0.1)
        else:
            raise RuntimeError("Timed out waiting for redis-server")
        self.pid = self._proc.pid
        return self.pid

    def stop(self):
        _stop_proc(self._proc)
        self._proc = None
        self.pid = None

    def get_pids(self) -> List[int]:
        return [self.pid] if self.pid else []

    def connect(self):
        return redis.Redis(host="127.0.0.1", port=self.port, decode_responses=False)

    def get_info(self) -> Dict[str, str]:
        r = self.connect()
        info = r.info()
        r.close()
        return {
            "redis_version": str(info.get("redis_version", "")),
            "used_memory_human": str(info.get("used_memory_human", "")),
            "used_memory_rss_human": str(info.get("used_memory_rss_human", "")),
            "mem_allocator": str(info.get("mem_allocator", "")),
            "aof_enabled": str(info.get("aof_enabled", 0)),
        }


class MongoInstance:
    def __init__(self, base_dir: str, port: int = MONGO_PORT, cache_gb: float = 1.0):
        self.base_dir = base_dir
        self.port = port
        self.cache_gb = cache_gb
        self.data_dir = os.path.join(base_dir, "mongo_data")
        self.log_file = os.path.join(base_dir, "mongod.log")
        self._proc: Optional[subprocess.Popen] = None
        self.pid: Optional[int] = None

    def init(self):
        self.stop()
        if os.path.exists(self.data_dir):
            shutil.rmtree(self.data_dir)
        os.makedirs(self.data_dir, exist_ok=True)

    def start(self) -> int:
        os.makedirs(self.data_dir, exist_ok=True)
        cmd = [
            MONGOD_BIN,
            "--dbpath", self.data_dir,
            "--bind_ip", "127.0.0.1",
            "--port", str(self.port),
            "--logpath", self.log_file,
            "--wiredTigerCacheSizeGB", str(self.cache_gb),
            "--quiet",
        ]
        self._proc = subprocess.Popen(cmd, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        deadline = time.time() + 30.0
        while time.time() < deadline:
            if self._proc.poll() is not None:
                tail = open(self.log_file, errors="replace").read()[-1200:] if os.path.exists(self.log_file) else ""
                raise RuntimeError(f"mongod exited early (code={self._proc.returncode}):\n{tail}")
            try:
                client = self.connect()
                client.admin.command("ping")
                client.close()
                break
            except Exception:
                time.sleep(0.25)
        else:
            raise RuntimeError("Timed out waiting for mongod")
        self.pid = self._proc.pid
        return self.pid

    def stop(self):
        _stop_proc(self._proc, timeout=25.0)
        self._proc = None
        self.pid = None

    def restart(self) -> int:
        self.stop()
        time.sleep(0.6)
        return self.start()

    def get_pids(self) -> List[int]:
        return [self.pid] if self.pid else []

    def connect(self):
        return pymongo.MongoClient(
            host="127.0.0.1",
            port=self.port,
            serverSelectionTimeoutMS=5000,
            directConnection=True,
        )

    def get_settings(self) -> Dict[str, str]:
        c = self.connect()
        bi = c.admin.command("buildInfo")
        ss = c.admin.command("serverStatus")
        c.close()
        wt = ss.get("wiredTiger", {}).get("cache", {})
        return {
            "version": bi.get("version", ""),
            "storage_engine": ss.get("storageEngine", {}).get("name", ""),
            "wiredTiger_max_cache_mb": str(round(wt.get("maximum bytes configured", 0) / 1048576.0, 1)),
            "write_concern_bench": "w:1, j:true (strict journaled) + j:false comparison",
        }


class CockroachInstance:
    def __init__(self, base_dir: str, nodes: int = 1, base_port: int = CRDB_PORT, cache_mb: int = 1024):
        self.base_dir = base_dir
        self.nodes = nodes
        self.base_port = base_port
        self.cache_mb = cache_mb
        self.cluster_dir = os.path.join(base_dir, f"crdb_{nodes}n")
        self._procs: List[subprocess.Popen] = []
        self.pids: List[int] = []
        self.ports: List[int] = [base_port + i for i in range(nodes)]

    def init(self):
        self.stop()
        if os.path.exists(self.cluster_dir):
            shutil.rmtree(self.cluster_dir)
        os.makedirs(self.cluster_dir, exist_ok=True)

    def start(self) -> List[int]:
        os.makedirs(self.cluster_dir, exist_ok=True)
        self._procs = []
        self.pids = []

        if self.nodes == 1:
            store_dir = os.path.join(self.cluster_dir, "node1")
            log_file = os.path.join(self.cluster_dir, "node1.log")
            lf = open(log_file, "ab")
            cmd = [
                COCKROACH_BIN, "start-single-node",
                "--insecure",
                f"--listen-addr=127.0.0.1:{self.ports[0]}",
                f"--http-addr=127.0.0.1:{self.ports[0] + 1000}",
                f"--store={store_dir}",
                f"--cache={self.cache_mb}MiB",
                f"--max-sql-memory={self.cache_mb}MiB",
            ]
            p = subprocess.Popen(cmd, stdout=lf, stderr=lf)
            self._procs.append(p)
            self.pids.append(p.pid)
        else:
            join_str = ",".join(f"127.0.0.1:{pt}" for pt in self.ports)
            per_node_cache = max(256, self.cache_mb // self.nodes)
            for idx, pt in enumerate(self.ports):
                store_dir = os.path.join(self.cluster_dir, f"node{idx + 1}")
                log_file = os.path.join(self.cluster_dir, f"node{idx + 1}.log")
                lf = open(log_file, "ab")
                cmd = [
                    COCKROACH_BIN, "start",
                    "--insecure",
                    f"--listen-addr=127.0.0.1:{pt}",
                    f"--http-addr=127.0.0.1:{pt + 1000}",
                    f"--store={store_dir}",
                    f"--join={join_str}",
                    f"--cache={per_node_cache}MiB",
                    f"--max-sql-memory={per_node_cache}MiB",
                ]
                p = subprocess.Popen(cmd, stdout=lf, stderr=lf)
                self._procs.append(p)
                self.pids.append(p.pid)

            time.sleep(2.5)
            subprocess.run(
                [COCKROACH_BIN, "init", "--insecure", f"--host=127.0.0.1:{self.ports[0]}"],
                check=False,
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
            )

        # Wait until SQL port accepts connections
        deadline = time.time() + 45.0
        last_err = None
        while time.time() < deadline:
            try:
                conn = self.connect(dbname="defaultdb")
                conn.autocommit = True
                with conn.cursor() as cur:
                    cur.execute("CREATE DATABASE IF NOT EXISTS benchdb")
                conn.close()
                break
            except Exception as e:
                last_err = e
                time.sleep(0.4)
        else:
            raise RuntimeError(f"Timed out waiting for CockroachDB ({self.nodes}n): {last_err}")

        # Give cluster ranges a moment to settle for 3-node
        if self.nodes > 1:
            time.sleep(3.0)
        return self.pids

    def stop(self):
        for p in self._procs:
            _stop_proc(p, timeout=20.0)
        self._procs = []
        self.pids = []

    def get_pids(self) -> List[int]:
        return list(self.pids)

    def connect(self, dbname: str = "benchdb", node_idx: int = 0):
        return psycopg2.connect(
            host="127.0.0.1",
            port=self.ports[node_idx % len(self.ports)],
            user="root",
            dbname=dbname,
            sslmode="disable",
        )

    def get_settings(self) -> Dict[str, str]:
        conn = self.connect()
        conn.autocommit = True
        with conn.cursor() as cur:
            cur.execute("SELECT version()")
            ver = cur.fetchone()[0]
        conn.close()
        return {
            "version": ver,
            "nodes": str(self.nodes),
            "storage_engine": "Pebble (LSM-Tree) + Multi-Raft Consensus",
            "cache_total_mib": str(self.cache_mb),
            "wire_protocol": "PostgreSQL v3 compatible (psycopg2)",
        }


class TiDBInstance:
    """
    Runs a real standalone TiDB stack: PD (Placement Driver) + TiKV (Rust Raft/RocksDB) + TiDB (Go SQL).
    """

    def __init__(self, base_dir: str, port: int = TIDB_PORT, cache_mb: int = 1024):
        self.base_dir = base_dir
        self.port = port
        self.cache_mb = cache_mb
        self.cluster_dir = os.path.join(base_dir, "tidb_1n")
        self._procs: Dict[str, subprocess.Popen] = {}
        self.pids: Dict[str, int] = {}

    def init(self):
        self.stop()
        if os.path.exists(self.cluster_dir):
            shutil.rmtree(self.cluster_dir)
        os.makedirs(self.cluster_dir, exist_ok=True)

    def start(self) -> List[int]:
        os.makedirs(self.cluster_dir, exist_ok=True)
        pd_bin = _find_tiup_bin("pd")
        tikv_bin = _find_tiup_bin("tikv")
        tidb_bin = _find_tiup_bin("tidb")

        pd_data = os.path.join(self.cluster_dir, "pd_data")
        tikv_data = os.path.join(self.cluster_dir, "tikv_data")
        tikv_cfg = os.path.join(self.cluster_dir, "tikv.toml")
        os.makedirs(pd_data, exist_ok=True)
        os.makedirs(tikv_data, exist_ok=True)

        with open(tikv_cfg, "w", encoding="utf-8") as f:
            f.write(f"""
[storage.block-cache]
capacity = "{self.cache_mb}MB"
[raftstore]
sync-log = true
[rocksdb]
max-open-files = 1000
[raftdb]
max-open-files = 1000
""")

        # 1. Start PD
        pd_log = open(os.path.join(self.cluster_dir, "pd.log"), "ab")
        p_pd = subprocess.Popen(
            [
                pd_bin,
                "--name=pd1",
                f"--data-dir={pd_data}",
                "--client-urls=http://127.0.0.1:2379",
                "--peer-urls=http://127.0.0.1:2380",
                "--initial-cluster=pd1=http://127.0.0.1:2380",
            ],
            stdout=pd_log,
            stderr=pd_log,
        )
        self._procs["pd"] = p_pd
        self.pids["pd"] = p_pd.pid
        time.sleep(2.5)

        # 2. Start TiKV
        tikv_log = open(os.path.join(self.cluster_dir, "tikv.log"), "ab")
        p_kv = subprocess.Popen(
            [
                tikv_bin,
                "--addr=127.0.0.1:20160",
                "--status-addr=127.0.0.1:20180",
                f"--data-dir={tikv_data}",
                "--pd=127.0.0.1:2379",
                f"--config={tikv_cfg}",
            ],
            stdout=tikv_log,
            stderr=tikv_log,
        )
        self._procs["tikv"] = p_kv
        self.pids["tikv"] = p_kv.pid
        time.sleep(3.0)

        # 3. Start TiDB
        tidb_log = open(os.path.join(self.cluster_dir, "tidb.log"), "ab")
        p_db = subprocess.Popen(
            [
                tidb_bin,
                "--store=tikv",
                "--path=127.0.0.1:2379",
                "--host=127.0.0.1",
                f"-P={self.port}",
                "--status=10080",
            ],
            stdout=tidb_log,
            stderr=tidb_log,
        )
        self._procs["tidb"] = p_db
        self.pids["tidb"] = p_db.pid

        # Wait until TiDB accepts MySQL connections
        deadline = time.time() + 60.0
        last_err = None
        while time.time() < deadline:
            for comp, proc in self._procs.items():
                if proc.poll() is not None:
                    logp = os.path.join(self.cluster_dir, f"{comp}.log")
                    tail = open(logp, errors="replace").read()[-1200:] if os.path.exists(logp) else ""
                    raise RuntimeError(f"TiDB component '{comp}' exited early (code={proc.returncode}):\n{tail}")
            try:
                conn = MySQLdb.connect(
                    host="127.0.0.1",
                    port=self.port,
                    user="root",
                    passwd="",
                    connect_timeout=2,
                    charset="utf8mb4",
                )
                with conn.cursor() as cur:
                    cur.execute("CREATE DATABASE IF NOT EXISTS benchdb")
                conn.close()
                break
            except Exception as e:
                last_err = e
                time.sleep(0.5)
        else:
            raise RuntimeError(f"Timed out waiting for TiDB: {last_err}")

        return list(self.pids.values())

    def stop(self):
        for comp in ("tidb", "tikv", "pd"):
            if comp in self._procs:
                _stop_proc(self._procs[comp], timeout=20.0)
        self._procs = {}
        self.pids = {}

    def get_pids(self) -> List[int]:
        return list(self.pids.values())

    def connect(self, dbname: str = "benchdb"):
        return MySQLdb.connect(
            host="127.0.0.1",
            port=self.port,
            user="root",
            passwd="",
            db=dbname,
            charset="utf8mb4",
            autocommit=False,
        )

    def get_settings(self) -> Dict[str, str]:
        conn = self.connect()
        with conn.cursor() as cur:
            cur.execute("SELECT VERSION()")
            ver = cur.fetchone()[0]
        conn.close()
        return {
            "version": ver,
            "architecture": "TiDB (Go SQL) + TiKV (Rust Raft/RocksDB) + PD",
            "tikv_block_cache_mb": str(self.cache_mb),
            "wire_protocol": "MySQL 8.0 compatible (MySQLdb)",
        }
