#!/usr/bin/env python3
"""
Isolated PostgreSQL 16 and MySQL 8.0 instance lifecycle manager.
Runs each database engine cleanly as the current user with dedicated data
directories, ports, sockets, and explicit default vs tuned configurations so
both engines are measured on identical hardware without interfering with each
other.
"""

import os
import shutil
import signal
import subprocess
import time
from typing import Dict, Optional

import psycopg2
import MySQLdb

PG_BIN = "/usr/lib/postgresql/16/bin"
MYSQLD_BIN = "/usr/sbin/mysqld"

PG_PORT = 55432
MYSQL_PORT = 33306
BENCH_DB = "benchdb"


def _run(cmd, check=True, env=None):
    return subprocess.run(
        cmd,
        check=check,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
        env=env,
    )


class PostgresInstance:
    def __init__(self, base_dir: str, profile: str = "default", port: int = PG_PORT):
        self.base_dir = base_dir
        self.profile = profile
        self.port = port
        self.data_dir = os.path.join(base_dir, f"pg_{profile}")
        self.socket_dir = os.path.join(base_dir, f"pg_{profile}_sock")
        self.log_file = os.path.join(base_dir, f"pg_{profile}.log")
        self.pid: Optional[int] = None

    def init(self):
        self.stop()
        if os.path.exists(self.data_dir):
            shutil.rmtree(self.data_dir)
        if os.path.exists(self.socket_dir):
            shutil.rmtree(self.socket_dir)
        os.makedirs(self.socket_dir, exist_ok=True)
        os.makedirs(self.base_dir, exist_ok=True)

        _run([
            os.path.join(PG_BIN, "initdb"),
            "-D", self.data_dir,
            "--encoding=UTF8",
            "--locale=en_US.UTF-8",
            "--username=postgres",
            "--auth=trust",
            "--no-instructions",
        ])

        conf_path = os.path.join(self.data_dir, "postgresql.conf")
        extra_conf = [
            "\n# --- Benchmark harness settings ---",
            "listen_addresses = '127.0.0.1'",
            f"port = {self.port}",
            f"unix_socket_directories = '{self.socket_dir}'",
            "ssl = off",
            "logging_collector = off",
            "log_min_messages = warning",
        ]
        if self.profile == "default":
            # Explicitly keep Ubuntu 24.04 / initdb defaults:
            # shared_buffers = 128MB, max_connections = 100, work_mem = 4MB,
            # synchronous_commit = on, fsync = on, max_parallel_workers_per_gather = 2
            pass
        elif self.profile == "tuned":
            extra_conf.extend([
                "shared_buffers = '1GB'",
                "effective_cache_size = '3GB'",
                "work_mem = '16MB'",
                "maintenance_work_mem = '256MB'",
                "max_connections = 200",
                "wal_buffers = '16MB'",
                "checkpoint_completion_target = 0.9",
                "max_wal_size = '2GB'",
                "min_wal_size = '256MB'",
                "random_page_cost = 1.1",
                "effective_io_concurrency = 200",
                "max_parallel_workers = 4",
                "max_parallel_workers_per_gather = 2",
                "synchronous_commit = on",
                "fsync = on",
            ])
        else:
            raise ValueError(f"Unknown PG profile: {self.profile}")

        with open(conf_path, "a", encoding="utf-8") as f:
            f.write("\n".join(extra_conf) + "\n")

    def start(self) -> int:
        os.makedirs(self.socket_dir, exist_ok=True)
        _run([
            os.path.join(PG_BIN, "pg_ctl"),
            "-D", self.data_dir,
            "-l", self.log_file,
            "-w",
            "start",
        ])
        with open(os.path.join(self.data_dir, "postmaster.pid"), "r", encoding="utf-8") as f:
            self.pid = int(f.readline().strip())
        # Ensure benchdb exists
        conn = self.connect(dbname="postgres")
        conn.autocommit = True
        with conn.cursor() as cur:
            cur.execute("SELECT 1 FROM pg_database WHERE datname = %s", (BENCH_DB,))
            if not cur.fetchone():
                cur.execute(f"CREATE DATABASE {BENCH_DB}")
        conn.close()
        return self.pid

    def stop(self):
        pid_file = os.path.join(self.data_dir, "postmaster.pid")
        if os.path.exists(pid_file):
            try:
                _run([
                    os.path.join(PG_BIN, "pg_ctl"),
                    "-D", self.data_dir,
                    "-m", "fast",
                    "-w",
                    "stop",
                ], check=False)
            except Exception:
                pass
        self.pid = None

    def restart(self) -> int:
        self.stop()
        time.sleep(0.5)
        return self.start()

    def connect(self, dbname: str = BENCH_DB):
        return psycopg2.connect(
            host="127.0.0.1",
            port=self.port,
            user="postgres",
            dbname=dbname,
        )

    def get_settings(self) -> Dict[str, str]:
        keys = [
            "server_version",
            "shared_buffers",
            "effective_cache_size",
            "work_mem",
            "maintenance_work_mem",
            "max_connections",
            "synchronous_commit",
            "fsync",
            "wal_buffers",
            "max_wal_size",
            "random_page_cost",
            "max_worker_processes",
            "max_parallel_workers",
            "max_parallel_workers_per_gather",
            "autovacuum",
        ]
        conn = self.connect()
        res = {}
        with conn.cursor() as cur:
            for k in keys:
                cur.execute(f"SHOW {k}")
                res[k] = cur.fetchone()[0]
        conn.close()
        return res


class MysqlInstance:
    def __init__(self, base_dir: str, profile: str = "default", port: int = MYSQL_PORT, disable_binlog: bool = False):
        self.base_dir = base_dir
        self.profile = profile
        self.port = port
        self.disable_binlog = disable_binlog
        suffix = f"{profile}_nobinlog" if disable_binlog else profile
        self.data_dir = os.path.join(base_dir, f"mysql_{suffix}")
        self.run_dir = os.path.join(base_dir, f"mysql_{suffix}_run")
        self.cnf_file = os.path.join(base_dir, f"mysql_{suffix}.cnf")
        self.log_file = os.path.join(base_dir, f"mysql_{suffix}.log")
        self.socket_file = os.path.join(self.run_dir, "mysqld.sock")
        self.pid_file = os.path.join(self.run_dir, "mysqld.pid")
        self.pid: Optional[int] = None
        self._proc = None

    def _write_cnf(self):
        lines = [
            "[mysqld]",
            f"datadir={self.data_dir}",
            f"socket={self.socket_file}",
            f"pid-file={self.pid_file}",
            f"log-error={self.log_file}",
            "bind-address=127.0.0.1",
            f"port={self.port}",
            "tls_version=",
            "mysqlx=0",
            "local_infile=1",
            "secure-file-priv=",
        ]
        if self.disable_binlog:
            lines.append("skip-log-bin")

        if self.profile == "default":
            # Keep Ubuntu 24.04 / MySQL 8.0 defaults:
            # innodb_buffer_pool_size=128M, max_connections=151,
            # innodb_flush_log_at_trx_commit=1, sync_binlog=1, performance_schema=ON
            pass
        elif self.profile == "tuned":
            lines.extend([
                "innodb_buffer_pool_size=1G",
                "innodb_buffer_pool_instances=4",
                "innodb_redo_log_capacity=536870912",
                "innodb_flush_log_at_trx_commit=1",
                "sync_binlog=1",
                "max_connections=200",
                "innodb_io_capacity=1000",
                "innodb_io_capacity_max=2000",
                "sort_buffer_size=4M",
                "join_buffer_size=4M",
                "tmp_table_size=64M",
                "max_heap_table_size=64M",
                "table_open_cache=4000",
            ])
        else:
            raise ValueError(f"Unknown MySQL profile: {self.profile}")

        with open(self.cnf_file, "w", encoding="utf-8") as f:
            f.write("\n".join(lines) + "\n")

    def init(self):
        self.stop()
        if os.path.exists(self.data_dir):
            shutil.rmtree(self.data_dir)
        if os.path.exists(self.run_dir):
            shutil.rmtree(self.run_dir)
        os.makedirs(self.data_dir, exist_ok=True)
        os.makedirs(self.run_dir, exist_ok=True)
        os.makedirs(self.base_dir, exist_ok=True)
        self._write_cnf()

        _run([
            MYSQLD_BIN,
            f"--defaults-file={self.cnf_file}",
            "--initialize-insecure",
        ])

    def start(self) -> int:
        os.makedirs(self.run_dir, exist_ok=True)
        self._write_cnf()
        self._proc = subprocess.Popen(
            [MYSQLD_BIN, f"--defaults-file={self.cnf_file}"],
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
        )
        # Wait until MySQL accepts TCP connections
        deadline = time.time() + 45.0
        last_err = None
        while time.time() < deadline:
            if self._proc.poll() is not None:
                log_tail = ""
                if os.path.exists(self.log_file):
                    with open(self.log_file, "r", encoding="utf-8", errors="replace") as lf:
                        log_tail = lf.read()[-1500:]
                raise RuntimeError(f"mysqld exited early (code={self._proc.returncode}):\n{log_tail}")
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
                    cur.execute(f"CREATE DATABASE IF NOT EXISTS {BENCH_DB} CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_ai_ci")
                conn.close()
                break
            except Exception as e:
                last_err = e
                time.sleep(0.3)
        else:
            raise RuntimeError(f"Timed out waiting for mysqld: {last_err}")

        if os.path.exists(self.pid_file):
            with open(self.pid_file, "r", encoding="utf-8") as f:
                self.pid = int(f.read().strip())
        else:
            self.pid = self._proc.pid
        return self.pid

    def stop(self):
        if self._proc is not None:
            try:
                self._proc.terminate()
                self._proc.wait(timeout=30)
            except subprocess.TimeoutExpired:
                self._proc.kill()
                self._proc.wait(timeout=5)
            except Exception:
                pass
            self._proc = None
            self.pid = None
            return

        pid = self.pid
        if pid is None and os.path.exists(self.pid_file):
            try:
                with open(self.pid_file, "r", encoding="utf-8") as f:
                    pid = int(f.read().strip())
            except Exception:
                pid = None
        if pid is not None:
            try:
                os.kill(pid, signal.SIGTERM)
                deadline = time.time() + 30.0
                while time.time() < deadline:
                    try:
                        os.kill(pid, 0)
                        time.sleep(0.2)
                    except ProcessLookupError:
                        break
                else:
                    os.kill(pid, signal.SIGKILL)
            except ProcessLookupError:
                pass
        self.pid = None

    def restart(self) -> int:
        self.stop()
        time.sleep(0.5)
        return self.start()

    def connect(self, dbname: str = BENCH_DB):
        return MySQLdb.connect(
            host="127.0.0.1",
            port=self.port,
            user="root",
            passwd="",
            db=dbname,
            local_infile=1,
            charset="utf8mb4",
            autocommit=False,
        )

    def get_settings(self) -> Dict[str, str]:
        keys = [
            "version",
            "innodb_buffer_pool_size",
            "innodb_buffer_pool_instances",
            "innodb_redo_log_capacity",
            "innodb_flush_log_at_trx_commit",
            "log_bin",
            "sync_binlog",
            "max_connections",
            "performance_schema",
            "sort_buffer_size",
            "join_buffer_size",
            "tmp_table_size",
            "table_open_cache",
            "innodb_io_capacity",
            "transaction_isolation",
        ]
        conn = self.connect()
        res = {}
        with conn.cursor() as cur:
            for k in keys:
                cur.execute("SHOW VARIABLES LIKE %s", (k,))
                row = cur.fetchone()
                if row:
                    res[k] = row[1]
        conn.close()
        return res
