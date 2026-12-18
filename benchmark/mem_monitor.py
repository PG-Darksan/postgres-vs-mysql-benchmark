#!/usr/bin/env python3
"""
Accurate Linux memory and process/thread profiler for PostgreSQL (multi-process)
and MySQL (multi-threaded) using /proc/<pid>/smaps_rollup and /proc/<pid>/status.

Why PSS matters:
- PostgreSQL forks multiple OS processes sharing `shared_buffers`.
  Summing VmRSS across processes double-counts shared memory.
  PSS (Proportional Set Size) divides shared pages across sharing processes,
  yielding the true physical RAM footprint.
- MySQL runs a single multi-threaded `mysqld` process where PSS ~= RSS.
"""

import os
import threading
import time
from typing import Dict, List, Set


def get_descendant_pids(root_pid: int) -> List[int]:
    """Return root_pid plus all descendant PIDs by scanning /proc."""
    children_map: Dict[int, List[int]] = {}
    for entry in os.listdir("/proc"):
        if not entry.isdigit():
            continue
        pid = int(entry)
        try:
            with open(f"/proc/{pid}/stat", "r", encoding="utf-8") as f:
                data = f.read()
            # Format: pid (comm) state ppid ...
            rparen = data.rfind(")")
            if rparen == -1:
                continue
            fields = data[rparen + 2:].split()
            ppid = int(fields[1])
            children_map.setdefault(ppid, []).append(pid)
        except OSError:
            continue

    result: List[int] = []
    visited: Set[int] = set()
    stack = [root_pid]
    while stack:
        p = stack.pop()
        if p in visited:
            continue
        if not os.path.exists(f"/proc/{p}"):
            continue
        visited.add(p)
        result.append(p)
        stack.extend(children_map.get(p, []))
    return result


def read_pid_metrics(pid: int) -> Dict[str, int]:
    """Read memory metrics (in KiB) and thread count for a single PID."""
    metrics = {
        "rss_kb": 0,
        "pss_kb": 0,
        "pss_anon_kb": 0,
        "pss_file_kb": 0,
        "pss_shmem_kb": 0,
        "shared_kb": 0,
        "private_kb": 0,
        "swap_kb": 0,
        "threads": 1,
    }
    try:
        with open(f"/proc/{pid}/smaps_rollup", "r", encoding="utf-8") as f:
            for line in f:
                parts = line.split()
                if len(parts) < 2 or not parts[0].endswith(":"):
                    continue
                key = parts[0]
                if not parts[1].isdigit():
                    continue
                val = int(parts[1])
                if key == "Rss:":
                    metrics["rss_kb"] = val
                elif key == "Pss:":
                    metrics["pss_kb"] = val
                elif key == "Pss_Anon:":
                    metrics["pss_anon_kb"] = val
                elif key == "Pss_File:":
                    metrics["pss_file_kb"] = val
                elif key == "Pss_Shmem:":
                    metrics["pss_shmem_kb"] = val
                elif key in ("Shared_Clean:", "Shared_Dirty:"):
                    metrics["shared_kb"] += val
                elif key in ("Private_Clean:", "Private_Dirty:"):
                    metrics["private_kb"] += val
                elif key == "Swap:":
                    metrics["swap_kb"] = val
    except OSError:
        return {}

    try:
        with open(f"/proc/{pid}/status", "r", encoding="utf-8") as f:
            for line in f:
                if line.startswith("Threads:"):
                    metrics["threads"] = int(line.split()[1])
                    break
    except OSError:
        pass
    return metrics


def sample_process_tree(root_pid: int) -> Dict[str, float]:
    """Aggregate memory and process/thread metrics for the entire server tree."""
    pids = get_descendant_pids(root_pid)
    totals = {
        "rss_kb": 0,
        "pss_kb": 0,
        "pss_anon_kb": 0,
        "pss_file_kb": 0,
        "pss_shmem_kb": 0,
        "shared_kb": 0,
        "private_kb": 0,
        "swap_kb": 0,
        "processes": 0,
        "threads": 0,
    }
    for pid in pids:
        m = read_pid_metrics(pid)
        if not m:
            continue
        totals["processes"] += 1
        totals["threads"] += m["threads"]
        for k in ("rss_kb", "pss_kb", "pss_anon_kb", "pss_file_kb", "pss_shmem_kb", "shared_kb", "private_kb", "swap_kb"):
            totals[k] += m[k]

    def kb_to_mb(v: int) -> float:
        return round(v / 1024.0, 2)

    return {
        "pss_mb": kb_to_mb(totals["pss_kb"]),
        "rss_sum_mb": kb_to_mb(totals["rss_kb"]),
        "uss_private_mb": kb_to_mb(totals["private_kb"]),
        "shared_sum_mb": kb_to_mb(totals["shared_kb"]),
        "pss_anon_mb": kb_to_mb(totals["pss_anon_kb"]),
        "pss_shmem_mb": kb_to_mb(totals["pss_shmem_kb"]),
        "pss_file_mb": kb_to_mb(totals["pss_file_kb"]),
        "swap_mb": kb_to_mb(totals["swap_kb"]),
        "processes": totals["processes"],
        "threads": totals["threads"],
    }


def sample_process_trees(root_pids: List[int]) -> Dict[str, float]:
    """Aggregate memory and process/thread metrics across multiple root PIDs without double-counting PIDs."""
    all_pids: Set[int] = set()
    for rpid in root_pids:
        if rpid:
            all_pids.update(get_descendant_pids(rpid))
    totals = {
        "rss_kb": 0, "pss_kb": 0, "pss_anon_kb": 0, "pss_file_kb": 0,
        "pss_shmem_kb": 0, "shared_kb": 0, "private_kb": 0, "swap_kb": 0,
        "processes": 0, "threads": 0,
    }
    for pid in all_pids:
        m = read_pid_metrics(pid)
        if not m:
            continue
        totals["processes"] += 1
        totals["threads"] += m["threads"]
        for k in ("rss_kb", "pss_kb", "pss_anon_kb", "pss_file_kb", "pss_shmem_kb", "shared_kb", "private_kb", "swap_kb"):
            totals[k] += m[k]

    def kb_to_mb(v: int) -> float:
        return round(v / 1024.0, 2)

    return {
        "pss_mb": kb_to_mb(totals["pss_kb"]),
        "rss_sum_mb": kb_to_mb(totals["rss_kb"]),
        "uss_private_mb": kb_to_mb(totals["private_kb"]),
        "shared_sum_mb": kb_to_mb(totals["shared_kb"]),
        "pss_anon_mb": kb_to_mb(totals["pss_anon_kb"]),
        "pss_shmem_mb": kb_to_mb(totals["pss_shmem_kb"]),
        "pss_file_mb": kb_to_mb(totals["pss_file_kb"]),
        "swap_mb": kb_to_mb(totals["swap_kb"]),
        "processes": totals["processes"],
        "threads": totals["threads"],
    }


def read_cpu_jiffies(root_pid: int) -> int:
    """Total utime + stime across root_pid and descendants, plus reaped cutime+cstime on root_pid."""
    return read_cpu_jiffies_multi([root_pid])


def read_cpu_jiffies_multi(root_pids: List[int]) -> int:
    """Total CPU jiffies across multiple root PIDs and all descendants."""
    root_set = {p for p in root_pids if p}
    all_pids: Set[int] = set()
    for rpid in root_set:
        all_pids.update(get_descendant_pids(rpid))
    total = 0
    for pid in all_pids:
        try:
            with open(f"/proc/{pid}/stat", "r", encoding="utf-8") as f:
                data = f.read()
            rparen = data.rfind(")")
            fields = data[rparen + 2:].split()
            total += int(fields[11]) + int(fields[12])
            if pid in root_set:
                total += int(fields[13]) + int(fields[14])
        except OSError:
            continue
    return total


class MemorySampler:
    """Background sampler tracking peak and mean PSS/RSS/threads during a workload."""

    def __init__(self, root_pid, interval_sec: float = 0.2):
        self.root_pids = [root_pid] if isinstance(root_pid, int) else list(root_pid)
        self.interval_sec = interval_sec
        self._stop = threading.Event()
        self._thread = None
        self.samples: List[Dict[str, float]] = []

    def start(self):
        self.samples = [sample_process_trees(self.root_pids)]
        self._stop.clear()
        self._thread = threading.Thread(target=self._run, daemon=True)
        self._thread.start()

    def _run(self):
        while not self._stop.wait(self.interval_sec):
            try:
                self.samples.append(sample_process_trees(self.root_pids))
            except Exception:
                pass

    def stop(self) -> Dict[str, float]:
        self._stop.set()
        if self._thread:
            self._thread.join(timeout=2.0)
        try:
            self.samples.append(sample_process_trees(self.root_pids))
        except Exception:
            pass
        if not self.samples:
            return {}
        pss_vals = [s["pss_mb"] for s in self.samples]
        rss_vals = [s["rss_sum_mb"] for s in self.samples]
        uss_vals = [s["uss_private_mb"] for s in self.samples]
        proc_vals = [s["processes"] for s in self.samples]
        thr_vals = [s["threads"] for s in self.samples]
        return {
            "start_pss_mb": round(pss_vals[0], 2),
            "peak_pss_mb": round(max(pss_vals), 2),
            "mean_pss_mb": round(sum(pss_vals) / len(pss_vals), 2),
            "end_pss_mb": round(pss_vals[-1], 2),
            "peak_rss_sum_mb": round(max(rss_vals), 2),
            "peak_uss_mb": round(max(uss_vals), 2),
            "peak_processes": max(proc_vals),
            "peak_threads": max(thr_vals),
            "sample_count": len(self.samples),
        }
