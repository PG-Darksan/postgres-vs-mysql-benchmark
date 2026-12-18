# RDBMS・NoSQL・NewSQL 6大データベース実測徹底比較レポート

**PostgreSQL 16.16・MySQL 8.0.46（RDBMS）**、**Redis 7.0.15・MongoDB 8.0.6（NoSQL）**、**CockroachDB v25.1.0［1ノード＆3ノードローカルRaft］・TiDB v8.5.0［PD＋TiKV＋TiDB］（NewSQL）**の6大エンジンを同一の Ubuntu 24.04 Linux 環境（4 vCPU / 15.1 GiB RAM）へ実際にインストールし、同一の55.5万行データセットで**応答時間分布（p50/p95/p99）・実物理メモリ（PSS/USS/Sum-RSS）・接続拡張・同時実行・MVCC肥大化・UUID主キー・複雑分析SQL（`EXPLAIN ANALYZE`）・JSON/BSON・ACID永続性＆Raft合意コスト**を完全実測した再現可能なベンチマーク＆GitHub Pagesレポートです。

- **公開レポート（GitHub Pages）**: https://pg-darksan.github.io/postgres-vs-mysql-benchmark/

---

## 計測環境・公平性ルール

| 項目 | 内容 |
|---|---|
| OS / Hardware | Ubuntu 24.04.5 LTS (Linux 6.18.65, x86_64) / Intel Xeon 4 vCPU / 15.1 GiB RAM |
| RDBMS | PostgreSQL `16.16` (`pg_trgm`付) / MySQL `8.0.46` (InnoDB) — 初期設定 & 1GB Tuned |
| NoSQL | Redis `7.0.15` (RAM既定 + AOF always) / MongoDB `8.0.6` (WiredTiger 1GB) |
| NewSQL | CockroachDB `v25.1.0` (1-Node 1GB & 3-Node Local Raft Quorum) / TiDB `v8.5.0` (PD + TiKV 1GB + TiDB) |
| クライアント・並行実行 | C拡張クライアント統一（`psycopg2` / `MySQLdb` / `hiredis` / `pymongo _cbson`）＋マルチプロセス（GIL排除） |
| ネットワーク・単独稼働 | 全構成を1つずつ単独起動。ローカル TCP `127.0.0.1` 平文統一（PG `ssl=off` / MySQL `tls_version=""` / CRDB `--insecure`） |
| メモリ計測方式 | Linux `/proc/<pid>/smaps_rollup` から全サーバープロセスツリーの **PSS（実物理RAM）** を集計 |
| キャッシュ公平化 | TiDB の分析SQL・JSON比較は既定の Coprocessor Result Cache を無効化した純粋実行時間で比較（有効時の値も併記） |

---

## 6大データベース（7構成）横断実測サマリー（1GBキャッシュ基準）

| データベース構成 | 分類 | 起動時PSS | 50万行後PSS | 1接続増分 | PK参照 p50 | ACID書込 p50 | 最高 Read / Mix (ops/s) | 3表JOIN Q2 | 全表集計 Q5 |
|---|---|---:|---:|---:|---:|---:|---:|---:|---:|
| **PostgreSQL 16.16** | RDBMS | 51.8 MB *(Def 22.5)* | 55.4 MB | +1.30 MB | 0.190 ms | **3.05 ms** | **16,424** / 8,314 | **158.5 ms** | **107.5 ms** |
| **MySQL 8.0.46** | RDBMS | 460.0 MB *(Def 382)* | 483.3 MB | +0.39 MB | 0.222 ms | 14.34 ms *(nb 6.91)* | 15,113 / 2,913 | 2,277.0 ms | 975.2 ms |
| **Redis 7.0.15** | NoSQL (KVS) | **5.7 MB** | 131.8 MB | **+0.009 MB** | **0.162 ms** | 7.30 ms *(RAM 0.16)* | 12,233 / **19,145** | N/A | N/A |
| **MongoDB 8.0.6** | NoSQL (Doc) | 162.4 MB | 162.5 MB | +0.27 MB | 0.869 ms | 4.07 ms *(j:false 0.52)* | 6,932 / 5,262 | 25,024.1 ms | 494.8 ms |
| **CockroachDB 1N** | NewSQL (PG) | 460.9 MB | 1,092.7 MB | +0.057 MB | 0.989 ms | 6.47 ms | 3,128 / 1,752 | 763.2 ms | 555.5 ms |
| **CockroachDB 3N Raft** | NewSQL (Raft) | 1,048.9 MB | 1,539.2 MB | +0.038 MB | 0.980 ms | 22.10 ms *(3x Raft)* | 1,578 / 858 | (1N実施) | (1N実施) |
| **TiDB v8.5 Stack** | NewSQL (My) | 2,641.7 MB | 4,622.3 MB | < 0.05 MB | 1.082 ms | 6.95 ms | 2,395 / 2,090 | 1,008.6 ms *(cache 176)* | 597.8 ms *(cache 2.9)* |

### 実測から浮かび上がった決定的な違い

1. **起動メモリの464倍差とデータ常駐コスト**：Redis は起動直後 `5.7 MB` と極小だが50万行を全件RAMへ載せると `131.8 MB` へ比例増加。NewSQL は分散合意・LSM・分離プロセス群を常駐させるため CockroachDB 3N で `1.05 GB`、TiDB スタック（PD `130 MB` + TiKV `2,312 MB` + TiDB `200 MB`）では起動直後だけで `2.64 GB` を消費します。
2. **接続モデルの3類型**：OSプロセス型の PostgreSQL（`+1.30 MB/接続`）に対し、スレッド型の MySQL/MongoDB（`+0.27〜0.39 MB`）、epoll/Goゴルーチン型の Redis・CockroachDB・TiDB（`+0.009〜0.057 MB`）と1接続あたりメモリ単価が大きく異なります。
3. **永続性と分散合意（Raft）の遅延コスト**：RAM書込の Redis（`0.16ms`）も `AOF always` で `7.30ms`（46倍）、MongoDB も既定 `j:false`（`0.52ms`）から厳密 `j:true`（`4.07ms`・7.9倍）へ増加。NewSQL の CockroachDB は 1ノード（`6.47ms`）→ 3ノードRaft過半数合意（`22.10ms`・3.4倍）と分散ACIDのコストが明確に可視化されました。
4. **3テーブルJOIN（RDBMS vs Document `$lookup` vs NewSQL）**：PostgreSQL の Parallel Hash Join（`158.5ms`）が圧勝。NewSQL の CockroachDB（`763ms`）・TiDB（`1,009ms`）もベクトル並列実行で MySQL 単体（`2,277ms`）を上回る一方、MongoDB の `$lookup` は `25.0秒`（PG比158倍）を要し、ドキュメント型では非正規化（埋め込み）設計が不可欠であることを実証しました。一方、ネイティブBSON複合索引検索は MongoDB が `5.69ms` で最速でした。

---

## リポジトリ構成と再現手順

```text
├── benchmark/
│   ├── generate_data.py       # 決定論シードCSVデータ生成器（55.5万行＋MVCC/UUID）
│   ├── db_manager.py          # PostgreSQL 16 / MySQL 8.0 独立インスタンス管理
│   ├── polyglot_managers.py   # Redis 7 / MongoDB 8 / CockroachDB (1N&3N) / TiDB (PD+TiKV+TiDB) 管理
│   ├── mem_monitor.py         # /proc/<pid>/smaps_rollup によるマルチプロセス・クラスタPSS/CPU計測器
│   ├── run_benchmark.py       # PG vs MySQL 徹底比較ベンチマーク（Default / Tuned / Durability）
│   └── run_polyglot.py        # 6大DB横断ベンチマーク（NoSQL & NewSQL）
├── results/
│   ├── benchmark_results.json # PG vs MySQL 詳細実測JSON
│   ├── explain_plans.json     # PG vs MySQL 実測 EXPLAIN ANALYZE 実行計画
│   └── polyglot_results.json  # 6大DB（7構成）横断実測JSON
├── index.html / styles.css / app.js  # GitHub Pages インタラクティブレポート
```
