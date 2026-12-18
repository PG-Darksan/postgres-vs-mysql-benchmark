# PostgreSQL 16 vs MySQL 8.0 実測パフォーマンス＆メモリ徹底比較レポート

PostgreSQL 16.16 と MySQL 8.0.46（InnoDB）を同一の Ubuntu 24.04 Linux 環境へ実際にインストールし、**応答時間分布（p50 / p95 / p99）・実物理メモリ消費量（PSS / USS / Sum-RSS）・接続数スケーリング・同時実行・バルクロード・UUID主キー・MVCCディスク肥大化・複雑分析SQL（実測 `EXPLAIN ANALYZE`）・JSON/テキスト検索・ACID永続性モード**を同一データセット・同一条件で実測比較した再現可能なベンチマーク＆GitHub Pagesレポートです。

- **公開レポート（GitHub Pages）**: https://pg-darksan.github.io/postgres-vs-mysql-benchmark/

---

## 計測環境・公平性条件

| 項目 | 内容 |
|---|---|
| OS / Kernel | Ubuntu 24.04.5 LTS (x86_64, Linux 6.18.65) |
| ハードウェア | Intel Xeon @ 2.30GHz (4 vCPU) / 15.1 GiB RAM |
| PostgreSQL | `16.16 (Ubuntu 16.16-0ubuntu0.24.04.1)` + `pg_trgm` |
| MySQL | `8.0.46-0ubuntu0.24.04.6` (InnoDB / `utf8mb4_0900_ai_ci`) |
| クライアントドライバ | C拡張ライブラリ対称比較: `psycopg2` (`libpq`) vs `MySQLdb` (`libmysqlclient`) |
| ネットワーク条件 | TCP `127.0.0.1`・両エンジン Plain TCP 統一（PG `ssl=off` / MySQL `tls_version=""`） |
| 稼働分離 | 常に片方のDBサーバーのみを起動し CPU / RAM / OS ページキャッシュ競合を排除 |
| データセット | 決定論シード `20261218`（`users` 5万行・`products` 5千行・`orders` 50万行・`bench_mvcc` 5万行・`bench_uuids` 5万行） |
| メモリ計測方式 | Linux `/proc/<pid>/smaps_rollup` から全サーバープロセスツリーの **PSS（実物理RAM）**・USS・Sum-RSS・プロセス/スレッド数を集計 |

---

## 主な実測ハイライト

### 1. メモリ消費量と接続スケーリング（プロセス型 vs スレッド型）

| 指標 | PostgreSQL 16 (Default / Tuned 1GB) | MySQL 8.0 (Default / Tuned 1GB) | 違いの本質 |
|---|---:|---:|---|
| 起動直後 実メモリ (PSS) | **22.5 MB** / **51.8 MB** | 382.3 MB / 460.0 MB | PGは起動直後が最大 **17倍軽量** |
| 接続確立時間 (`connect→SELECT 1→close` p50) | 4.30 ms / 4.58 ms | **0.76 ms** / **0.85 ms** | スレッド生成のMySQLが **約5.5倍高速** |
| 1接続あたり実メモリ増分 (Warm PSS) | +1.29 MB / +1.30 MB | **+0.56 MB** / **+0.39 MB** | 多接続時の勾配はMySQLが **2.3〜3.4倍省メモリ** |
| 150接続時 実メモリ PSS (Tuned) | **254.3 MB** (Sum-RSS: 2,654 MB) | 552.2 MB (Sum-RSS: 555 MB) | PGの単純Sum-RSSは共有メモリを **10.4倍過大評価** |
| 全接続クローズ後の残留メモリ (Tuned) | **55.4 MB**（即座に約199MB返却） | 549.1 MB（バッファ常駐） | プロセス終了で即返却するPG vs 常駐するMySQL |

### 2. 応答時間・同時実行・分析SQL・ストレージ実測（Default / Tuned 1GB）

| ワークロード | PostgreSQL 16 | MySQL 8.0 | 特徴・要因 |
|---|---:|---:|---|
| 主キー点参照 p50 (Default / Tuned) | 0.213 ms / **0.190 ms** | 0.213 ms / 0.222 ms | 僅差（Default p95はMySQL優位） |
| 主キー範囲200行スキャン p50 (Default) | 0.686 ms | **0.583 ms** | InnoDBクラスタードPKのリーフ連続走査 |
| セカンダリ索引参照 p50 (Tuned) | **0.223 ms** | 0.385 ms | PGのHeap直アクセス vs InnoDBのPK再探索 |
| 並列 Read-Only OLTP 16c (Tuned) | 13,695 ops/s (p99 2.91ms) | **14,045 ops/s** (p99 2.20ms) | 高並列読取はMySQLが堅調＆メモリ消費フラット |
| 単発 ACID INSERT 500回 (Tuned標準) | **286.0 TPS** (p50 3.38ms) | 70.0 TPS (p50 13.75ms) | 単一WAL fsync vs Redo＋Binlog 2PC同期（`skip-log-bin`で135.3 TPS） |
| 50万行バルクロード (Tuned) | **3.59 s** (139k rows/s) | 12.62 s (40k rows/s) | `COPY` vs `LOAD DATA LOCAL INFILE` |
| MVCC 6万回集中UPDATE後の容量倍率 | 1.44x (14.6 → 21.1 MB) | **1.04x** (15.0 → 15.6 MB) | 追記型MVCC（`VACUUM FULL`で14.5MB回収）vs Undoログ |
| 3テーブルJOIN＋集計 Q2 (Default / Tuned) | **146.5 ms** / **158.5 ms** | 1,789 ms / 2,277 ms | PGの `Parallel Hash Join` vs MySQLの単一スレッドNested Loop |
| 全表スキャン重集計 Q5 (Default / Tuned) | **99.7 ms** / **107.5 ms** | 932.8 ms / 975.2 ms | PG `Parallel Seq Scan`（約9倍高速） |
| JSON配列包含検索 索引あり (Tuned) | **13.6 ms** (単一GIN 0.65s構築) | 291.3 ms (生成列＋MVI 9.2s構築) | `JSONB + GIN` の設計柔軟性と構築速度 |
| 50万行テキスト検索 索引あり (Tuned) | 15.7 ms (`LIKE '%...%'` `pg_trgm`) | **0.57 ms** (`MATCH AGAINST` `FULLTEXT`) | 単語検索はMySQL FULLTEXT超高速、任意中間一致はPGのみ索引化 |

---

## リポジトリ構成と再現手順

```text
├── benchmark/
│   ├── generate_data.py    # 決定論シードCSVデータ生成器（55.5万行＋MVCC/UUID）
│   ├── db_manager.py       # PostgreSQL 16 / MySQL 8.0 独立インスタンス管理
│   ├── mem_monitor.py      # /proc/<pid>/smaps_rollup によるPSS/USS/RSS/CPU計測器
│   └── run_benchmark.py    # 全8スイート＋永続性比較ベンチマークランナー
├── results/
│   ├── benchmark_results.json  # 全実測メトリクス（Default / Tuned / Durability）
│   └── explain_plans.json      # 両エンジンの実測 EXPLAIN ANALYZE 実行計画
├── index.html / styles.css / app.js  # 静的GitHub Pagesインタラクティブレポート
```

### 手元で再現する方法（Ubuntu 24.04）

```bash
sudo apt-get update
sudo apt-get install -y postgresql postgresql-contrib mysql-server python3-psycopg2 python3-mysqldb

python3 benchmark/generate_data.py /home/antigravity/db_bench_data/csv
ulimit -n 4096
/usr/bin/python3 benchmark/run_benchmark.py --duration 5.0 --profiles default
/usr/bin/python3 benchmark/run_benchmark.py --duration 5.0 --profiles tuned --durability --merge
```
