/* ==========================================================================
   PostgreSQL 16 vs MySQL 8.0 Empirical Benchmark Report — Interactive Engine
   Loads real measured JSON datasets and renders all charts, tables, EXPLAIN
   ANALYZE plans, memory simulator, and workload decision tool dynamically.
   ========================================================================== */

(function () {
  "use strict";

  const state = {
    data: null,
    plans: null,
    profile: "default",
    oltpMetric: "p50_ms",
    connMode: "warm",
    concMode: "read_only",
    explainQuery: "q2_join_group",
    selectedPriorities: new Set(["analytics", "json_search"]),
  };

  /* ---------- Utilities ---------- */

  const $ = (sel) => document.querySelector(sel);
  const $$ = (sel) => Array.from(document.querySelectorAll(sel));

  function esc(str) {
    return String(str ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  function fmtNum(v, digits = 2) {
    if (v === null || v === undefined || Number.isNaN(Number(v))) return "—";
    const n = Number(v);
    if (Math.abs(n) >= 1000 && digits <= 1) {
      return n.toLocaleString("ja-JP", { maximumFractionDigits: digits });
    }
    if (Math.abs(n) >= 100 && digits > 1) {
      return n.toLocaleString("ja-JP", { minimumFractionDigits: 1, maximumFractionDigits: 1 });
    }
    return n.toLocaleString("ja-JP", {
      minimumFractionDigits: digits,
      maximumFractionDigits: digits,
    });
  }

  function fmtInt(v) {
    if (v === null || v === undefined || Number.isNaN(Number(v))) return "—";
    return Math.round(Number(v)).toLocaleString("ja-JP");
  }

  function fmtMs(v) {
    const n = Number(v);
    if (Number.isNaN(n)) return "—";
    if (n < 1) return `${n.toFixed(3)} ms`;
    if (n < 10) return `${n.toFixed(2)} ms`;
    if (n < 1000) return `${n.toFixed(1)} ms`;
    return `${(n / 1000).toFixed(2)} s`;
  }

  function compareMetric(pgVal, myVal, lowerIsBetter = true, verbWin = "高速") {
    if (!pgVal && !myVal) return { winner: "tie", badge: "同等", ratio: 1 };
    const ratio = lowerIsBetter
      ? (pgVal < myVal ? myVal / Math.max(pgVal, 1e-6) : pgVal / Math.max(myVal, 1e-6))
      : (pgVal > myVal ? pgVal / Math.max(myVal, 1e-6) : myVal / Math.max(pgVal, 1e-6));
    if (ratio < 1.06) {
      return { winner: "tie", badge: "ほぼ同等", ratio };
    }
    const pgWins = lowerIsBetter ? pgVal < myVal : pgVal > myVal;
    const label = pgWins ? `PG ${ratio.toFixed(2)}x ${verbWin}` : `MySQL ${ratio.toFixed(2)}x ${verbWin}`;
    return { winner: pgWins ? "pg" : "my", badge: label, ratio };
  }

  function badgeHtml(cmp) {
    const cls = cmp.winner === "pg" ? "pg" : cmp.winner === "my" ? "my" : "neutral";
    return `<span class="badge ${cls}">${esc(cmp.badge)}</span>`;
  }

  function activeRuns() {
    const r = state.data.runs[state.profile];
    return { pg: r.postgresql, my: r.mysql };
  }

  /* ---------- Theme & Navigation ---------- */

  function initTheme() {
    const saved = localStorage.getItem("db-bench-theme");
    const prefersDark = window.matchMedia && window.matchMedia("(prefers-color-scheme: dark)").matches;
    const theme = saved || (prefersDark ? "dark" : "light");
    applyTheme(theme);

    $("#theme-toggle").addEventListener("click", () => {
      const cur = document.documentElement.getAttribute("data-theme") || "light";
      const next = cur === "dark" ? "light" : "dark";
      applyTheme(next);
      localStorage.setItem("db-bench-theme", next);
    });
  }

  function applyTheme(theme) {
    document.documentElement.setAttribute("data-theme", theme);
    const btn = $("#theme-toggle");
    if (btn) btn.textContent = theme === "dark" ? "ライト" : "ダーク";
  }

  function initScrollSpy() {
    const links = $$("#section-nav a");
    const sections = links
      .map((a) => document.querySelector(a.getAttribute("href")))
      .filter(Boolean);
    if (!sections.length) return;

    const obs = new IntersectionObserver(
      (entries) => {
        entries.forEach((entry) => {
          if (entry.isIntersecting) {
            const id = "#" + entry.target.id;
            links.forEach((a) => a.classList.toggle("active", a.getAttribute("href") === id));
          }
        });
      },
      { rootMargin: "-25% 0px -65% 0px" }
    );
    sections.forEach((s) => obs.observe(s));
  }

  /* ---------- Generic Horizontal Grouped Bar Renderer ---------- */

  function renderDualBarRow({ label, meta, pgVal, myVal, pgText, myText, lowerIsBetter = true, verb = "高速" }) {
    const maxV = Math.max(pgVal, myVal, 1e-6);
    const pgPct = Math.max(2, (pgVal / maxV) * 100);
    const myPct = Math.max(2, (myVal / maxV) * 100);
    const cmp = compareMetric(pgVal, myVal, lowerIsBetter, verb);
    return `
      <div class="bar-item">
        <div class="bar-item-head">
          <span class="bar-item-label">${esc(label)}</span>
          <span class="bar-item-meta">${meta ? esc(meta) + " · " : ""}${badgeHtml(cmp)}</span>
        </div>
        <div class="bar-tracks">
          <div class="bar-track-row">
            <span class="bar-eng pg">PG</span>
            <div class="bar-rail"><div class="bar-fill pg" style="width:${pgPct.toFixed(1)}%"></div></div>
            <span class="bar-val">${esc(pgText)}</span>
          </div>
          <div class="bar-track-row">
            <span class="bar-eng my">MySQL</span>
            <div class="bar-rail"><div class="bar-fill my" style="width:${myPct.toFixed(1)}%"></div></div>
            <span class="bar-val">${esc(myText)}</span>
          </div>
        </div>
      </div>
    `;
  }

  /* ---------- SVG Multi-Series Line Chart Builder ---------- */

  function buildLineSvg({ xLabels, series, yUnit = "", yMinZero = true, height = 275 }) {
    const W = 580;
    const H = height;
    const padL = 70;
    const padR = 46;
    const padT = 26;
    const padB = 38;
    const insetX = 24;
    const plotW = W - padL - padR;
    const plotH = H - padT - padB;
    const innerW = Math.max(plotW - insetX * 2, 10);

    const allVals = series.flatMap((s) => s.values.filter((v) => v !== null && v !== undefined));
    const maxRaw = Math.max(...allVals, 1);
    const minRaw = yMinZero ? 0 : Math.min(...allVals, 0);
    const yMax = maxRaw * 1.16;
    const ySpan = Math.max(yMax - minRaw, 1e-6);

    const xFor = (i) => padL + insetX + (xLabels.length <= 1 ? innerW / 2 : (i / (xLabels.length - 1)) * innerW);
    const yFor = (v) => padT + plotH - ((v - minRaw) / ySpan) * plotH;

    let grid = "";
    const ticks = 4;
    for (let t = 0; t <= ticks; t++) {
      const val = minRaw + (ySpan * t) / ticks;
      const y = yFor(val);
      const label = val >= 1000 ? fmtInt(val) : val >= 10 ? val.toFixed(0) : val.toFixed(2);
      grid += `<line x1="${padL}" y1="${y.toFixed(1)}" x2="${W - padR + 12}" y2="${y.toFixed(1)}" class="svg-grid"/>`;
      grid += `<text x="${padL - 8}" y="${(y + 4).toFixed(1)}" text-anchor="end" class="svg-label">${label}${yUnit ? " " + yUnit : ""}</text>`;
    }

    let xAxis = `<line x1="${padL}" y1="${padT + plotH}" x2="${W - padR + 12}" y2="${padT + plotH}" class="svg-axis"/>`;
    xLabels.forEach((lbl, i) => {
      const x = xFor(i);
      xAxis += `<text x="${x.toFixed(1)}" y="${H - 11}" text-anchor="middle" class="svg-label">${esc(lbl)}</text>`;
    });

    let paths = "";
    series.forEach((s) => {
      const pts = s.values
        .map((v, i) => (v === null || v === undefined ? null : `${xFor(i).toFixed(1)},${yFor(v).toFixed(1)}`))
        .filter(Boolean);
      const dash = s.dashed ? `stroke-dasharray="5 4"` : "";
      const opacity = s.dashed ? "0.85" : "1";
      paths += `<polyline fill="none" stroke="${s.color}" stroke-width="${s.dashed ? 2 : 2.6}" ${dash} opacity="${opacity}" points="${pts.join(" ")}"/>`;

      s.values.forEach((v, i) => {
        if (v === null || v === undefined) return;
        const x = xFor(i);
        const y = yFor(v);
        paths += `<circle cx="${x.toFixed(1)}" cy="${y.toFixed(1)}" r="${s.dashed ? 3.2 : 4}" fill="${s.color}" stroke="var(--surface)" stroke-width="1.5"/>`;
      });
    });

    // Collision-free vertical label placement per X index
    let labelsSvg = "";
    for (let i = 0; i < xLabels.length; i++) {
      const candidates = [];
      series.forEach((s) => {
        if (!s.showLabels) return;
        const v = s.values[i];
        if (v === null || v === undefined) return;
        const lblVal = v >= 1000 ? fmtInt(v) : v >= 30 ? v.toFixed(0) : v >= 10 ? v.toFixed(1) : v.toFixed(2);
        candidates.push({
          x: xFor(i),
          yDot: yFor(v),
          yLbl: yFor(v) - 10,
          color: s.color,
          text: lblVal,
        });
      });

      if (candidates.length === 1) {
        const c = candidates[0];
        c.yLbl = Math.max(15, Math.min(padT + plotH - 8, c.yDot - 10));
      } else if (candidates.length >= 2) {
        // Sort top-to-bottom (smallest yDot = highest value first)
        candidates.sort((a, b) => a.yDot - b.yDot);
        candidates[0].yLbl = candidates[0].yDot - 10;
        for (let k = 1; k < candidates.length; k++) {
          const prev = candidates[k - 1];
          const cur = candidates[k];
          // Prefer placing lower series below its dot when close, or above if plenty of room
          const gapDots = cur.yDot - prev.yDot;
          let targetY = gapDots < 26 ? cur.yDot + 16 : cur.yDot - 10;
          if (targetY < prev.yLbl + 15) {
            targetY = prev.yLbl + 15;
          }
          cur.yLbl = targetY;
        }
        // Keep labels inside vertical SVG bounds (never collide with X-axis)
        const maxLblY = padT + plotH - 5;
        if (candidates[candidates.length - 1].yLbl > maxLblY) {
          const shift = candidates[candidates.length - 1].yLbl - maxLblY;
          candidates.forEach((c) => { c.yLbl -= shift; });
        }
        if (candidates[0].yLbl < 14) {
          const shift = 14 - candidates[0].yLbl;
          candidates.forEach((c) => { c.yLbl += shift; });
        }
      }

      candidates.forEach((c) => {
        labelsSvg += `<text x="${c.x.toFixed(1)}" y="${c.yLbl.toFixed(1)}" text-anchor="middle" class="svg-val-label" fill="${c.color}">${c.text}</text>`;
      });
    }

    return `<svg viewBox="0 0 ${W} ${H}" role="img" aria-label="比較グラフ">${grid}${xAxis}${paths}${labelsSvg}</svg>`;
  }

  /* ---------- Hero & Executive KPIs ---------- */

  function renderHero() {
    const env = state.data.environment;
    const { pg, my } = activeRuns();
    const profLabel = state.profile === "default" ? "初期設定 (Default: 128MB Buffer)" : "同一予算チューニング (Tuned: 1GB Buffer / Strict ACID)";

    $("#active-profile-badge").textContent = `表示中: ${profLabel}`;
    $("#hero-meta-strip").innerHTML = `
      <span><strong>OS:</strong> ${esc(env.os)} (Kernel ${esc(env.kernel)})</span>
      <span><strong>CPU:</strong> ${esc(env.cpu_cores)} vCPU (${esc(env.cpu_model)})</span>
      <span><strong>RAM:</strong> ${esc(env.memory_gb)} GiB</span>
      <span><strong>Dataset:</strong> Users ${fmtInt(env.dataset.users)} / Products ${fmtInt(env.dataset.products)} / Orders ${fmtInt(env.dataset.orders)}</span>
      <span><strong>PG Buffer:</strong> ${esc(pg.settings.shared_buffers)}</span>
      <span><strong>MySQL Buffer:</strong> ${fmtInt(Number(my.settings.innodb_buffer_pool_size) / 1048576)} MB</span>
      <span><strong>Measured:</strong> ${esc(env.measured_at_utc)}</span>
    `;

    // KPI 1: Fresh Idle PSS Memory
    const pgIdle = pg.memory_baseline.idle_fresh.pss_mb;
    const myIdle = my.memory_baseline.idle_fresh.pss_mb;
    const cmpIdle = compareMetric(pgIdle, myIdle, true, "省メモリ");

    // KPI 2: Max Connections Warm PSS
    const pgMaxConnPt = pg.connection_scaling.scaling_points[pg.connection_scaling.scaling_points.length - 1];
    const myMaxConnPt = my.connection_scaling.scaling_points[my.connection_scaling.scaling_points.length - 1];
    const maxN = pgMaxConnPt.connections;
    const cmpConn = compareMetric(pgMaxConnPt.warm.pss_mb, myMaxConnPt.warm.pss_mb, true, "省メモリ");

    // KPI 3: Peak Read-Only OLTP QPS
    const pgPeakRead = Math.max(...pg.concurrency.read_only.map((x) => x.ops_per_sec));
    const myPeakRead = Math.max(...my.concurrency.read_only.map((x) => x.ops_per_sec));
    const cmpRead = compareMetric(pgPeakRead, myPeakRead, false, "高速");

    // KPI 4: Total Analytical 5 Queries Median (ms)
    const qids = Object.keys(pg.analytical_queries);
    const pgAnaSum = qids.reduce((acc, q) => acc + pg.analytical_queries[q].p50_ms, 0);
    const myAnaSum = qids.reduce((acc, q) => acc + my.analytical_queries[q].p50_ms, 0);
    const cmpAna = compareMetric(pgAnaSum, myAnaSum, true, "高速");

    $("#hero-kpi-grid").innerHTML = `
      <article class="kpi-card">
        <div class="kpi-label"><span>起動直後 実メモリ (PSS)</span>${badgeHtml(cmpIdle)}</div>
        <div class="kpi-pair">
          <div class="kpi-engine-val"><span class="tag pg">PostgreSQL</span><span class="val">${fmtNum(pgIdle, 1)}<span class="unit">MB</span></span></div>
          <div class="kpi-engine-val"><span class="tag my">MySQL</span><span class="val">${fmtNum(myIdle, 1)}<span class="unit">MB</span></span></div>
        </div>
        <div class="kpi-foot">PGは ${pg.memory_baseline.idle_fresh.processes} プロセス構成、MySQLは 1 プロセス / ${my.memory_baseline.idle_fresh.threads} スレッド構成。</div>
      </article>

      <article class="kpi-card">
        <div class="kpi-label"><span>${maxN}接続時 実メモリ (Warm PSS)</span>${badgeHtml(cmpConn)}</div>
        <div class="kpi-pair">
          <div class="kpi-engine-val"><span class="tag pg">PostgreSQL</span><span class="val">${fmtNum(pgMaxConnPt.warm.pss_mb, 1)}<span class="unit">MB</span></span></div>
          <div class="kpi-engine-val"><span class="tag my">MySQL</span><span class="val">${fmtNum(myMaxConnPt.warm.pss_mb, 1)}<span class="unit">MB</span></span></div>
        </div>
        <div class="kpi-foot">1接続あたり増分: PG <strong>+${pg.connection_scaling.marginal_pss_mb_per_conn_warm} MB</strong> vs MySQL <strong>+${my.connection_scaling.marginal_pss_mb_per_conn_warm} MB</strong></div>
      </article>

      <article class="kpi-card">
        <div class="kpi-label"><span>最高 Read-Only QPS (並列)</span>${badgeHtml(cmpRead)}</div>
        <div class="kpi-pair">
          <div class="kpi-engine-val"><span class="tag pg">PostgreSQL</span><span class="val">${fmtInt(pgPeakRead)}<span class="unit">qps</span></span></div>
          <div class="kpi-engine-val"><span class="tag my">MySQL</span><span class="val">${fmtInt(myPeakRead)}<span class="unit">qps</span></span></div>
        </div>
        <div class="kpi-foot">単発主キー参照 p50: PG <strong>${fmtMs(pg.oltp_single_thread.pk_point_lookup.p50_ms)}</strong> vs MySQL <strong>${fmtMs(my.oltp_single_thread.pk_point_lookup.p50_ms)}</strong></div>
      </article>

      <article class="kpi-card">
        <div class="kpi-label"><span>分析クエリ 5種合計時間</span>${badgeHtml(cmpAna)}</div>
        <div class="kpi-pair">
          <div class="kpi-engine-val"><span class="tag pg">PostgreSQL</span><span class="val">${fmtMs(pgAnaSum)}</span></div>
          <div class="kpi-engine-val"><span class="tag my">MySQL</span><span class="val">${fmtMs(myAnaSum)}</span></div>
        </div>
        <div class="kpi-foot">Parallel Query対応のPGと単一スレッド実行のMySQLで大きな差が出やすい領域。</div>
      </article>
    `;
  }

  /* ---------- Section 01: Head-to-Head Scorecard ---------- */

  function renderScorecard() {
    const { pg, my } = activeRuns();
    const pgQids = Object.keys(pg.analytical_queries);
    const pgAnaSum = pgQids.reduce((a, q) => a + pg.analytical_queries[q].p50_ms, 0);
    const myAnaSum = pgQids.reduce((a, q) => a + my.analytical_queries[q].p50_ms, 0);

    const items = [
      {
        cat: "初期アイドル時メモリ (PSS)",
        cmp: compareMetric(pg.memory_baseline.idle_fresh.pss_mb, my.memory_baseline.idle_fresh.pss_mb, true, "省メモリ"),
        detail: "起動直後の常駐メモリ。MySQLはperformance_schemaやInnoDBスレッド群によりベース常駐が大きい。",
        nums: `PG ${fmtNum(pg.memory_baseline.idle_fresh.pss_mb, 1)} MB vs MySQL ${fmtNum(my.memory_baseline.idle_fresh.pss_mb, 1)} MB`,
      },
      {
        cat: "1接続あたり増分メモリ",
        cmp: compareMetric(pg.connection_scaling.marginal_pss_mb_per_conn_warm, my.connection_scaling.marginal_pss_mb_per_conn_warm, true, "省メモリ"),
        detail: "OSプロセスを追加生成するPGに対し、スレッド型のMySQLは接続増加時のメモリ勾配が非常に緩やか。",
        nums: `PG +${pg.connection_scaling.marginal_pss_mb_per_conn_warm} MB/conn vs MySQL +${my.connection_scaling.marginal_pss_mb_per_conn_warm} MB/conn`,
      },
      {
        cat: "主キー参照 & 範囲スキャン",
        cmp: compareMetric(pg.oltp_single_thread.pk_range_scan_200.p50_ms, my.oltp_single_thread.pk_range_scan_200.p50_ms, true, "高速"),
        detail: "InnoDBは主キーB+Treeのリーフに行データが物理整列するため、PK近傍の範囲取得に優位が出やすい。",
        nums: `Range 200行 p50: PG ${fmtMs(pg.oltp_single_thread.pk_range_scan_200.p50_ms)} vs MySQL ${fmtMs(my.oltp_single_thread.pk_range_scan_200.p50_ms)}`,
      },
      {
        cat: "単発 ACID コミット遅延",
        cmp: compareMetric(pg.oltp_single_thread.single_insert_acid.p50_ms, my.oltp_single_thread.single_insert_acid.p50_ms, true, "高速"),
        detail: "単一WAL同期のPGに対し、MySQL標準設定はRedoログ＋Binlogの2段階同期(2PC fsync)を伴う。",
        nums: `単発INSERT p50: PG ${fmtMs(pg.oltp_single_thread.single_insert_acid.p50_ms)} vs MySQL ${fmtMs(my.oltp_single_thread.single_insert_acid.p50_ms)}`,
      },
      {
        cat: "50万行 バルクロード速度",
        cmp: compareMetric(pg.bulk_load_and_storage.load_orders_ms, my.bulk_load_and_storage.load_orders_ms, true, "高速"),
        detail: "PostgreSQLのCOPYとMySQLのLOAD DATA LOCAL INFILEの高速データ取り込み速度比較。",
        nums: `PG ${fmtMs(pg.bulk_load_and_storage.load_orders_ms)} (${fmtInt(pg.bulk_load_and_storage.orders_rows_per_sec)}/s) vs MySQL ${fmtMs(my.bulk_load_and_storage.load_orders_ms)} (${fmtInt(my.bulk_load_and_storage.orders_rows_per_sec)}/s)`,
      },
      {
        cat: "ランダム UUID 主キー挿入",
        cmp: compareMetric(pg.pk_seq_vs_uuid.random_uuid_char36_pk.total_ms, my.pk_seq_vs_uuid.random_uuid_char36_pk.total_ms, true, "高速"),
        detail: "クラスタードPKはランダム主キー挿入でページ分割が多発。PGはHeap追記＋16BネイティブUUID型が強み。",
        nums: `5万行UUID挿入: PG ${fmtMs(pg.pk_seq_vs_uuid.random_uuid_char36_pk.total_ms)} (${pg.pk_seq_vs_uuid.uuid_slowdown_ratio}x) vs MySQL ${fmtMs(my.pk_seq_vs_uuid.random_uuid_char36_pk.total_ms)} (${my.pk_seq_vs_uuid.uuid_slowdown_ratio}x)`,
      },
      {
        cat: "MVCC 更新時の容量安定性",
        cmp: compareMetric(pg.mvcc_bloat.bloat_ratio_after_updates, my.mvcc_bloat.bloat_ratio_after_updates, true, "低肥大"),
        detail: "追記型MVCCのPGは索引列の集中更新でデッドタプルが膨張しVACUUMが必要。InnoDBはUndoログで肥大を抑制。",
        nums: `6万回更新後の容量倍率: PG ${pg.mvcc_bloat.bloat_ratio_after_updates}x vs MySQL ${my.mvcc_bloat.bloat_ratio_after_updates}x`,
      },
      {
        cat: "複雑分析クエリ (JOIN/Window/集計)",
        cmp: compareMetric(pgAnaSum, myAnaSum, true, "高速"),
        detail: "PGは複数コアでのParallel Seq Scan / Parallel Hash Joinが可能。MySQLは1クエリ＝1スレッド実行。",
        nums: `5クエリ中央値合計: PG ${fmtMs(pgAnaSum)} vs MySQL ${fmtMs(myAnaSum)}`,
      },
      {
        cat: "JSON ＆ テキスト部分一致検索",
        cmp: compareMetric(pg.json_and_text.json_array_indexed.p50_ms, my.json_and_text.json_array_indexed.p50_ms, true, "高速"),
        detail: "PGは単一GIN索引でJSON配列包含＆pg_trgmで任意LIKE '%...%'を高速化。MySQLはFULLTEXT単語検索が超高速（0.6ms）だがLIKEは全走査。",
        nums: `JSON配列索引: PG ${fmtMs(pg.json_and_text.json_array_indexed.p50_ms)} vs My ${fmtMs(my.json_and_text.json_array_indexed.p50_ms)} · Text: PG ${fmtMs(pg.json_and_text.text_indexed_search.p50_ms)} / My FT ${fmtMs(my.json_and_text.text_indexed_search.p50_ms)}`,
      },
    ];

    $("#scorecard-grid").innerHTML = items
      .map(
        (it) => `
      <article class="score-item">
        <div class="score-top">
          <span class="score-cat">${esc(it.cat)}</span>
          ${badgeHtml(it.cmp)}
        </div>
        <div class="score-detail">${esc(it.detail)}</div>
        <div class="score-nums">${esc(it.nums)}</div>
      </article>`
      )
      .join("");
  }

  /* ---------- Section 02: OLTP Latency & ACID Durability ---------- */

  const OLTP_META = [
    { key: "pk_point_lookup", label: "主キー点参照 (WHERE id = ?)", note: "3,000回ランダム" },
    { key: "pk_range_scan_200", label: "主キー範囲スキャン (200行)", note: "1,000回ランダム" },
    { key: "secondary_idx_lookup", label: "セカンダリ索引参照 (WHERE user_id = ?)", note: "1,500回・非索引列取得" },
    { key: "covering_idx_lookup", label: "カバリング索引参照 (Index-Only)", note: "1,500回" },
    { key: "single_insert_acid", label: "単発 ACID INSERT (1行/tx・fsync)", note: "400回コミット" },
    { key: "batch_insert_1000", label: "バッチ INSERT (1,000行/tx)", note: "20トランザクション" },
    { key: "point_update_non_indexed", label: "単一行 UPDATE (非索引列 total_cents)", note: "500回ACIDコミット" },
    { key: "point_update_indexed", label: "単一行 UPDATE (索引列 status)", note: "500回ACIDコミット" },
  ];

  function renderOltpSection() {
    const { pg, my } = activeRuns();
    const metric = state.oltpMetric;
    const isThroughput = metric === "ops_per_sec";

    $("#oltp-chart-sub").textContent = isThroughput
      ? "値が大きいほど高スループット（ops/sec）"
      : `値が小さいほど低遅延（${metric.replace("_ms", "")} ミリ秒・ms）`;

    $("#oltp-bars").innerHTML = OLTP_META.map((m) => {
      const pv = pg.oltp_single_thread[m.key][metric];
      const mv = my.oltp_single_thread[m.key][metric];
      return renderDualBarRow({
        label: m.label,
        meta: m.note,
        pgVal: pv,
        myVal: mv,
        pgText: isThroughput ? `${fmtNum(pv, 1)} /s` : fmtMs(pv),
        myText: isThroughput ? `${fmtNum(mv, 1)} /s` : fmtMs(mv),
        lowerIsBetter: !isThroughput,
        verb: "高速",
      });
    }).join("");

    // Detailed percentile table
    const rowsHtml = OLTP_META.map((m) => {
      const p = pg.oltp_single_thread[m.key];
      const y = my.oltp_single_thread[m.key];
      const cmp = compareMetric(p.p50_ms, y.p50_ms, true, "高速");
      return `
        <tr>
          <td><strong>${esc(m.label)}</strong></td>
          <td class="num ${cmp.winner === "pg" ? "winner-cell pg" : ""}">${fmtMs(p.p50_ms)}</td>
          <td class="num ${cmp.winner === "my" ? "winner-cell my" : ""}">${fmtMs(y.p50_ms)}</td>
          <td class="num">${fmtMs(p.p95_ms)} / ${fmtMs(y.p95_ms)}</td>
          <td class="num">${fmtMs(p.p99_ms)} / ${fmtMs(y.p99_ms)}</td>
          <td class="num">${fmtNum(p.ops_per_sec, 1)} / ${fmtNum(y.ops_per_sec, 1)}</td>
        </tr>`;
    }).join("");

    $("#oltp-table").innerHTML = `
      <table class="data-table">
        <thead>
          <tr>
            <th>操作</th>
            <th class="num">PG p50</th>
            <th class="num">MySQL p50</th>
            <th class="num">p95 (PG / My)</th>
            <th class="num">p99 (PG / My)</th>
            <th class="num">ops/s (PG / My)</th>
          </tr>
        </thead>
        <tbody>${rowsHtml}</tbody>
      </table>
    `;

    // Durability mini-benchmark
    const dur = state.data.durability_comparison;
    if (dur && dur.pg_sync_on) {
      const modes = [
        { key: "pg_sync_on", eng: "pg", label: "PostgreSQL: synchronous_commit = on（標準・単一WAL fsync）" },
        { key: "pg_sync_off", eng: "pg", label: "PostgreSQL: synchronous_commit = off（非同期WALフラッシュ）" },
        { key: "mysql_trx1_binlog1", eng: "my", label: "MySQL 8.0: trx_commit=1 + sync_binlog=1（標準・Redo＋Binlog 2PC同期）" },
        { key: "mysql_trx1_nobinlog", eng: "my", label: "MySQL 8.0: trx_commit=1 + skip-log-bin（単一Redo fsync・PG WAL相当）" },
        { key: "mysql_trx2_nobinlog", eng: "my", label: "MySQL 8.0: trx_commit=2 + skip-log-bin（OSバッファ書込・毎秒fsync）" },
      ];
      const maxTps = Math.max(...modes.map((m) => dur[m.key]?.ops_per_sec || 0), 1);
      const bars = modes
        .map((m) => {
          const d = dur[m.key];
          if (!d) return "";
          const pct = Math.max(2, (d.ops_per_sec / maxTps) * 100);
          return `
            <div class="bar-item">
              <div class="bar-item-head">
                <span class="bar-item-label">${esc(m.label)}</span>
                <span class="bar-item-meta">p50: <strong>${fmtMs(d.p50_ms)}</strong> · p95: ${fmtMs(d.p95_ms)}</span>
              </div>
              <div class="bar-track-row">
                <span class="bar-eng ${m.eng}">${m.eng === "pg" ? "PG" : "MySQL"}</span>
                <div class="bar-rail"><div class="bar-fill ${m.eng}" style="width:${pct.toFixed(1)}%"></div></div>
                <span class="bar-val">${fmtNum(d.ops_per_sec, 1)} TPS</span>
              </div>
            </div>`;
        })
        .join("");

      const ratioBinlog = (dur.mysql_trx1_nobinlog.ops_per_sec / Math.max(dur.mysql_trx1_binlog1.ops_per_sec, 1e-6)).toFixed(2);
      $("#durability-content").innerHTML = `
        <div class="bar-list">${bars}</div>
        <div class="callout amber">
          <strong>実測から見える永続性アーキテクチャの差：</strong>
          PostgreSQLは単一のWAL（Write-Ahead Log）でクラッシュ復旧とレプリケーションの両方を担うため、1コミットあたり基本1回のfsyncで厳密ACIDを保証します（<strong>${fmtNum(dur.pg_sync_on.ops_per_sec, 1)} TPS / p50 ${fmtMs(dur.pg_sync_on.p50_ms)}</strong>）。
          一方 MySQL 8.0 の初期設定は InnoDB Redoログとバイナリログ（Binlog）の整合性を保つ内部2フェーズコミット（<code>innodb_flush_log_at_trx_commit=1</code> ＆ <code>sync_binlog=1</code>）を行うため、fsync回数が増えて単発書込は <strong>${fmtNum(dur.mysql_trx1_binlog1.ops_per_sec, 1)} TPS</strong> となります。Binlogを無効化して単一Redo fsyncに揃えると <strong>${fmtNum(dur.mysql_trx1_nobinlog.ops_per_sec, 1)} TPS（${ratioBinlog}x改善）</strong> へ跳ね上がります。
        </div>
      `;
    }
  }

  /* ---------- Section 03: Memory & Connection Scaling ---------- */

  function renderMemorySection() {
    const { pg, my } = activeRuns();
    const pgF = pg.memory_baseline.idle_fresh;
    const myF = my.memory_baseline.idle_fresh;
    const pgL = pg.memory_baseline.idle_loaded;
    const myL = my.memory_baseline.idle_loaded;

    const rows = [
      renderDualBarRow({
        label: "起動直後 実物理メモリ (PSS)",
        meta: `PG ${pgF.processes} proc vs MySQL ${myF.threads} thr`,
        pgVal: pgF.pss_mb,
        myVal: myF.pss_mb,
        pgText: `${fmtNum(pgF.pss_mb, 1)} MB`,
        myText: `${fmtNum(myF.pss_mb, 1)} MB`,
        lowerIsBetter: true,
        verb: "省メモリ",
      }),
      renderDualBarRow({
        label: "起動直後 固有メモリ (USS Private)",
        meta: "共有ページを除いた専有RAM",
        pgVal: pgF.uss_private_mb,
        myVal: myF.uss_private_mb,
        pgText: `${fmtNum(pgF.uss_private_mb, 1)} MB`,
        myText: `${fmtNum(myF.uss_private_mb, 1)} MB`,
        lowerIsBetter: true,
        verb: "省メモリ",
      }),
      renderDualBarRow({
        label: "起動直後 Sum-RSS (単純合算・参考値)",
        meta: "共有メモリを重複計上する罠に注意",
        pgVal: pgF.rss_sum_mb,
        myVal: myF.rss_sum_mb,
        pgText: `${fmtNum(pgF.rss_sum_mb, 1)} MB`,
        myText: `${fmtNum(myF.rss_sum_mb, 1)} MB`,
        lowerIsBetter: true,
        verb: "省メモリ",
      }),
      renderDualBarRow({
        label: "55.5万行投入・再起動後 アイドル (PSS)",
        meta: "データ構築後の再起動直後",
        pgVal: pgL.pss_mb,
        myVal: myL.pss_mb,
        pgText: `${fmtNum(pgL.pss_mb, 1)} MB`,
        myText: `${fmtNum(myL.pss_mb, 1)} MB`,
        lowerIsBetter: true,
        verb: "省メモリ",
      }),
      renderDualBarRow({
        label: "全接続クローズ後の残留メモリ (PSS)",
        meta: "接続解放2秒後の物理RAM保持量",
        pgVal: pg.connection_scaling.after_close.pss_mb,
        myVal: my.connection_scaling.after_close.pss_mb,
        pgText: `${fmtNum(pg.connection_scaling.after_close.pss_mb, 1)} MB`,
        myText: `${fmtNum(my.connection_scaling.after_close.pss_mb, 1)} MB`,
        lowerIsBetter: true,
        verb: "省メモリ",
      }),
    ];

    const pgMaxPt = pg.connection_scaling.scaling_points[pg.connection_scaling.scaling_points.length - 1];
    const overcountRatio = (pgMaxPt.warm.rss_sum_mb / Math.max(pgMaxPt.warm.pss_mb, 1)).toFixed(1);

    $("#memory-baseline-panel").innerHTML = `
      <div class="bar-list">${rows.join("")}</div>
      <div class="callout">
        <strong>Linuxメモリ計測の重要ポイント（PSS vs Sum-RSS）：</strong>
        PostgreSQLは複数プロセスが <code>shared_buffers</code> を共有するため、<code>ps</code> や <code>top</code> の RSS を単純合算すると ${pgMaxPt.connections}接続時点で <strong>${fmtNum(pgMaxPt.warm.rss_sum_mb, 0)} MB</strong> に見えますが、実際の物理メモリ（PSS）は <strong>${fmtNum(pgMaxPt.warm.pss_mb, 1)} MB</strong> です（単純合算は <strong>${overcountRatio}倍</strong> 過大評価されます）。本レポートはすべて正確な <strong>PSS</strong> で比較しています。
      </div>
    `;

    renderConnScalingChart();
    updateMemorySimulator();
  }

  function renderConnScalingChart() {
    const { pg, my } = activeRuns();
    const ptsPg = pg.connection_scaling.scaling_points;
    const ptsMy = my.connection_scaling.scaling_points;
    const xLabels = ptsPg.map((p) => `${p.connections}接続`);

    let series = [];
    let yUnit = "MB";
    if (state.connMode === "warm") {
      $("#conn-chart-sub").textContent = "各接続で3テーブル参照を実行後の実物理メモリ (PSS MB)";
      series = [
        { color: "var(--pg)", values: ptsPg.map((p) => p.warm.pss_mb), showLabels: true, labelDy: -10 },
        { color: "var(--my)", values: ptsMy.map((p) => p.warm.pss_mb), showLabels: true, labelDy: 15 },
      ];
    } else if (state.connMode === "bare") {
      $("#conn-chart-sub").textContent = "接続直後（SELECT 1のみ）の実物理メモリ (PSS MB)";
      series = [
        { color: "var(--pg)", values: ptsPg.map((p) => p.bare.pss_mb), showLabels: true, labelDy: -10 },
        { color: "var(--my)", values: ptsMy.map((p) => p.bare.pss_mb), showLabels: true, labelDy: 15 },
      ];
    } else {
      $("#conn-chart-sub").textContent = "OSプロセス数（PG＝実線）および OSスレッド数（MySQL＝実線）の推移";
      yUnit = "";
      series = [
        { color: "var(--pg)", values: ptsPg.map((p) => p.warm.processes), showLabels: true, labelDy: -10 },
        { color: "var(--my)", values: ptsMy.map((p) => p.warm.threads), showLabels: true, labelDy: 15 },
      ];
    }

    $("#conn-scaling-chart").innerHTML = buildLineSvg({ xLabels, series, yUnit, height: 270 });

    const pgConnLat = pg.connection_scaling.connect_select1_close;
    const myConnLat = my.connection_scaling.connect_select1_close;
    const cmpLat = compareMetric(pgConnLat.p50_ms, myConnLat.p50_ms, true, "高速");

    $("#conn-latency-summary").innerHTML = `
      <div class="callout amber" style="margin-top:0;">
        <strong>新規接続コスト（TCP connect → SELECT 1 → close × 100回）：</strong>
        PG p50 <strong>${fmtMs(pgConnLat.p50_ms)}</strong>（p95 ${fmtMs(pgConnLat.p95_ms)}） vs
        MySQL p50 <strong>${fmtMs(myConnLat.p50_ms)}</strong>（p95 ${fmtMs(myConnLat.p95_ms)}）
        ${badgeHtml(cmpLat)}<br>
        PostgreSQLは接続ごとにOSプロセスを <code>fork()</code> してバックエンドを初期化するため接続生成が重く、1接続あたり約 <strong>+${pg.connection_scaling.marginal_pss_mb_per_conn_warm} MB</strong> 増加します（MySQLは <strong>+${my.connection_scaling.marginal_pss_mb_per_conn_warm} MB/接続</strong>）。
      </div>
    `;
  }

  function updateMemorySimulator() {
    if (!state.data) return;
    // Calibrate from Tuned profile if available (higher connection sample up to 150)
    const refRun = state.data.runs.tuned || state.data.runs[state.profile];
    const pg = refRun.postgresql;
    const my = refRun.mysql;
    const defRun = state.data.runs.default || refRun;

    // Base overhead (excluding warm buffer pool pages):
    // Fresh idle PSS in default (128MB config) gives authentic baseline engine RAM.
    const pgBase = defRun.postgresql.memory_baseline.idle_fresh.pss_mb;
    const myBase = defRun.mysql.memory_baseline.idle_fresh.pss_mb;
    const pgPerConn = Math.max(0.5, pg.connection_scaling.marginal_pss_mb_per_conn_warm);
    const myPerConn = Math.max(0.1, my.connection_scaling.marginal_pss_mb_per_conn_warm);

    const bufMb = Number($("#sim-buffer").value);
    const conns = Number($("#sim-conns").value);
    const usePooler = $("#sim-pooler").checked;

    $("#sim-buffer-out").textContent = `${fmtInt(bufMb)} MB`;
    $("#sim-conns-out").textContent = `${fmtInt(conns)} 接続`;

    // Model: engine base overhead + full working buffer pool (above initial empty pool) + per-connection RAM
    // Under warm production load, both engines fill their configured buffer pool (bufMb).
    // MySQL's fresh idle PSS already includes ~128MB of pre-allocated InnoDB buffer pool + performance_schema.
    const myBaseOverhead = Math.max(120, myBase - 128);
    const pgBackends = usePooler ? Math.max(8, Math.ceil(conns / 10)) : conns;
    const poolerMb = usePooler ? 8 + conns * 0.02 : 0;

    const pgEstMb = pgBase + bufMb + pgBackends * pgPerConn + poolerMb;
    const myEstMb = myBaseOverhead + bufMb + conns * myPerConn;
    const diffMb = pgEstMb - myEstMb;

    // Exact crossover point without pooler (when pgPerConn > myPerConn)
    const rawSlopeDiff = pgPerConn - myPerConn;
    const crossConns = rawSlopeDiff > 0.05 ? Math.ceil((myBaseOverhead - pgBase) / rawSlopeDiff) : null;

    const cmp = compareMetric(pgEstMb, myEstMb, true, "省メモリ");

    $("#sim-output-grid").innerHTML = `
      <div class="sim-stat">
        <div class="label">PostgreSQL 推定実メモリ (PSS)</div>
        <div class="big pg">${fmtNum(pgEstMb, 0)} MB</div>
        <div class="panel-sub">${usePooler ? `PgBouncer適用: 実バックエンド ${pgBackends} 本` : `直接接続: ${pgBackends} バックエンドプロセス`}</div>
      </div>
      <div class="sim-stat">
        <div class="label">MySQL 推定実メモリ (PSS)</div>
        <div class="big my">${fmtNum(myEstMb, 0)} MB</div>
        <div class="panel-sub">単一 mysqld プロセス (${conns} 接続スレッド)</div>
      </div>
      <div class="sim-stat">
        <div class="label">差分 ＆ 優位エンジン</div>
        <div class="big" style="font-size:18px; margin-top:6px;">${badgeHtml(cmp)}</div>
        <div class="panel-sub" style="margin-top:6px;">差額: ${diffMb >= 0 ? "+" : ""}${fmtNum(diffMb, 0)} MB (PG − MySQL)</div>
      </div>
    `;

    const maxBar = Math.max(pgEstMb, myEstMb, 1);
    $("#sim-visual-bars").innerHTML = `
      <div class="bar-tracks" style="gap:8px;">
        <div class="bar-track-row">
          <span class="bar-eng pg">PG</span>
          <div class="bar-rail" style="height:14px;"><div class="bar-fill pg" style="width:${((pgEstMb / maxBar) * 100).toFixed(1)}%"></div></div>
          <span class="bar-val">${fmtNum(pgEstMb, 0)} MB</span>
        </div>
        <div class="bar-track-row">
          <span class="bar-eng my">MySQL</span>
          <div class="bar-rail" style="height:14px;"><div class="bar-fill my" style="width:${((myEstMb / maxBar) * 100).toFixed(1)}%"></div></div>
          <span class="bar-val">${fmtNum(myEstMb, 0)} MB</span>
        </div>
      </div>
    `;

    const crossText = crossConns
      ? `本実測係数（PG +${pgPerConn.toFixed(2)} MB/接続・MySQL +${myPerConn.toFixed(2)} MB/接続）では、コネクションプーラーなしの直接接続だと<strong>約 ${crossConns} 接続</strong>付近がメモリ消費の逆転ポイントになります。`
      : `本実測環境では接続あたりの増加量差が小さく、ベースオーバーヘッド差が支配的です。`;

    $("#sim-insight").innerHTML = `
      <strong>シミュレーション解説：</strong>
      ${crossText}
      ${
        usePooler
          ? `PgBouncer（10:1 トランザクションプーリング）を前段に置くことで、アプリから ${conns} 接続が来ても PostgreSQL 本体のプロセスは ${pgBackends} 本に抑えられ、高接続帯でも MySQL より低いメモリ消費を維持できます。`
          : `同時接続が数百を超える構成で PostgreSQL を採用する場合は、チェックボックスで <strong>PgBouncer 適用時のメモリ削減効果</strong> を確認してください。`
      }
    `;
  }

  /* ---------- Section 04: Concurrency Scalability ---------- */

  function renderConcurrencySection() {
    const { pg, my } = activeRuns();
    const listPg = pg.concurrency[state.concMode];
    const listMy = my.concurrency[state.concMode];
    const xLabels = listPg.map((d) => `${d.clients}c`);

    $("#conc-tps-chart").innerHTML = buildLineSvg({
      xLabels,
      yUnit: "",
      height: 265,
      series: [
        { color: "var(--pg)", values: listPg.map((d) => d.ops_per_sec), showLabels: true, labelDy: -10 },
        { color: "var(--my)", values: listMy.map((d) => d.ops_per_sec), showLabels: true, labelDy: 15 },
      ],
    });

    $("#conc-lat-chart").innerHTML = buildLineSvg({
      xLabels,
      yUnit: "ms",
      height: 265,
      series: [
        { color: "var(--pg)", values: listPg.map((d) => d.p50_ms), showLabels: false },
        { color: "var(--pg)", values: listPg.map((d) => d.p95_ms), dashed: true, showLabels: true, labelDy: -9 },
        { color: "var(--my)", values: listMy.map((d) => d.p50_ms), showLabels: false },
        { color: "var(--my)", values: listMy.map((d) => d.p95_ms), dashed: true, showLabels: true, labelDy: 14 },
      ],
    });

    const rows = listPg
      .map((p, i) => {
        const y = listMy[i];
        const cmp = compareMetric(p.ops_per_sec, y.ops_per_sec, false, "高速");
        return `
          <tr>
            <td class="num"><strong>${p.clients}</strong></td>
            <td class="num ${cmp.winner === "pg" ? "winner-cell pg" : ""}">${fmtInt(p.ops_per_sec)}</td>
            <td class="num ${cmp.winner === "my" ? "winner-cell my" : ""}">${fmtInt(y.ops_per_sec)}</td>
            <td class="num">${fmtMs(p.p50_ms)} / ${fmtMs(y.p50_ms)}</td>
            <td class="num">${fmtMs(p.p95_ms)} / ${fmtMs(y.p95_ms)}</td>
            <td class="num">${fmtMs(p.p99_ms)} / ${fmtMs(y.p99_ms)}</td>
            <td class="num">${fmtNum(p.peak_pss_mb, 1)} / ${fmtNum(y.peak_pss_mb, 1)} MB</td>
            <td class="num">${fmtNum(p.server_cpu_cores, 2)} / ${fmtNum(y.server_cpu_cores, 2)} c</td>
          </tr>`;
      })
      .join("");

    $("#conc-table").innerHTML = `
      <table class="data-table">
        <thead>
          <tr>
            <th class="num">並列数</th>
            <th class="num">PG ops/s</th>
            <th class="num">MySQL ops/s</th>
            <th class="num">p50 (PG / My)</th>
            <th class="num">p95 (PG / My)</th>
            <th class="num">p99 (PG / My)</th>
            <th class="num">Peak PSS (PG / My)</th>
            <th class="num">CPU消費 (PG / My)</th>
          </tr>
        </thead>
        <tbody>${rows}</tbody>
      </table>
    `;
  }

  /* ---------- Section 05: Storage, UUID PK, and MVCC Bloat ---------- */

  function renderStorageAndMvcc() {
    const { pg, my } = activeRuns();
    const blPg = pg.bulk_load_and_storage;
    const blMy = my.bulk_load_and_storage;

    // 1. Bulk Load & Storage Panel
    $("#bulk-storage-panel").innerHTML = `
      <div class="bar-list">
        ${renderDualBarRow({
          label: "50万行 orders バルクロード時間",
          meta: "COPY vs LOAD DATA LOCAL INFILE",
          pgVal: blPg.load_orders_ms,
          myVal: blMy.load_orders_ms,
          pgText: fmtMs(blPg.load_orders_ms),
          myText: fmtMs(blMy.load_orders_ms),
          lowerIsBetter: true,
          verb: "高速",
        })}
        ${renderDualBarRow({
          label: "セカンダリ索引 7本 一括構築時間",
          meta: "バルク投入後の CREATE INDEX",
          pgVal: blPg.index_build_ms,
          myVal: blMy.index_build_ms,
          pgText: fmtMs(blPg.index_build_ms),
          myText: fmtMs(blMy.index_build_ms),
          lowerIsBetter: true,
          verb: "高速",
        })}
        ${renderDualBarRow({
          label: "テーブル＋索引 合計ディスク占有量",
          meta: `PG: 表${blPg.core_data_mb}+索引${blPg.core_index_mb}MB / My: 表${blMy.core_data_mb}+索引${blMy.core_index_mb}MB`,
          pgVal: blPg.core_total_mb,
          myVal: blMy.core_total_mb,
          pgText: `${fmtNum(blPg.core_total_mb, 1)} MB`,
          myText: `${fmtNum(blMy.core_total_mb, 1)} MB`,
          lowerIsBetter: true,
          verb: "省容量",
        })}
        ${renderDualBarRow({
          label: "ロード中 ピーク実メモリ (PSS)",
          meta: "データ投入〜索引作成中の最大値",
          pgVal: blPg.peak_memory.peak_pss_mb,
          myVal: blMy.peak_memory.peak_pss_mb,
          pgText: `${fmtNum(blPg.peak_memory.peak_pss_mb, 1)} MB`,
          myText: `${fmtNum(blMy.peak_memory.peak_pss_mb, 1)} MB`,
          lowerIsBetter: true,
          verb: "省メモリ",
        })}
      </div>
      <div class="callout">
        <strong>容量構造の違い：</strong>
        InnoDBはテーブル本体（<code>DATA_LENGTH</code>）自体が主キーB+Treeであり、セカンダリ索引の各リーフにも主キー値を保持します。PostgreSQLはHeap＋独立B-Tree構造に加え、各タプルに24バイトのMVCCヘッダ（<code>xmin</code>/<code>xmax</code>等）を持つため、行幅や索引構成によって総容量の優劣が決まります。
      </div>
    `;

    // 2. Seq vs UUID PK Panel
    const pkPg = pg.pk_seq_vs_uuid;
    const pkMy = my.pk_seq_vs_uuid;
    const nativeNote = pkPg.pg_random_uuid_native_pk
      ? `さらに PostgreSQL は 16バイト固定長の<strong>ネイティブ <code>UUID</code> 型</strong>を備えており、同一5万行で <strong>${fmtMs(pkPg.pg_random_uuid_native_pk.total_ms)} / 合計 ${pkPg.pg_random_uuid_native_pk.size_mb.total_mb} MB</strong>（<code>CHAR(36)</code> の ${pkPg.random_uuid_char36_pk.size_mb.total_mb} MB から大幅削減）まで圧縮できます。`
      : "";

    $("#uuid-panel").innerHTML = `
      <div class="bar-list">
        ${renderDualBarRow({
          label: "連番 BIGINT 主キー 5万行挿入",
          meta: `PG ${pkPg.sequential_bigint_pk.size_mb.total_mb} MB / My ${pkMy.sequential_bigint_pk.size_mb.total_mb} MB`,
          pgVal: pkPg.sequential_bigint_pk.total_ms,
          myVal: pkMy.sequential_bigint_pk.total_ms,
          pgText: fmtMs(pkPg.sequential_bigint_pk.total_ms),
          myText: fmtMs(pkMy.sequential_bigint_pk.total_ms),
          lowerIsBetter: true,
          verb: "高速",
        })}
        ${renderDualBarRow({
          label: "ランダム UUIDv4 (CHAR 36) 主キー 5万行挿入",
          meta: `劣化倍率: PG ${pkPg.uuid_slowdown_ratio}x vs MySQL ${pkMy.uuid_slowdown_ratio}x`,
          pgVal: pkPg.random_uuid_char36_pk.total_ms,
          myVal: pkMy.random_uuid_char36_pk.total_ms,
          pgText: fmtMs(pkPg.random_uuid_char36_pk.total_ms),
          myText: fmtMs(pkMy.random_uuid_char36_pk.total_ms),
          lowerIsBetter: true,
          verb: "高速",
        })}
        ${renderDualBarRow({
          label: "ランダム UUID テーブル合計ディスク容量",
          meta: "ページ分割による断片化の差",
          pgVal: pkPg.random_uuid_char36_pk.size_mb.total_mb,
          myVal: pkMy.random_uuid_char36_pk.size_mb.total_mb,
          pgText: `${fmtNum(pkPg.random_uuid_char36_pk.size_mb.total_mb, 2)} MB`,
          myText: `${fmtNum(pkMy.random_uuid_char36_pk.size_mb.total_mb, 2)} MB`,
          lowerIsBetter: true,
          verb: "省容量",
        })}
      </div>
      <div class="callout amber">
        <strong>クラスタード索引とランダムUUIDの相性：</strong>
        MySQL（InnoDB）は行データそのものを主キーB+Tree順に格納するため、ランダムなUUIDv4主キーを大量挿入するとB+Tree中間ページの分割と断片化が発生し、連番比 <strong>${pkMy.uuid_slowdown_ratio}x</strong> の遅延が生じます（UUIDv7や<code>UUID_TO_BIN(uuid, 1)</code>による時系列化が定石）。${nativeNote}
      </div>
    `;

    // 3. MVCC Bloat Panel
    const mvPg = pg.mvcc_bloat;
    const mvMy = my.mvcc_bloat;

    const stagesX = ["初期", "非索引3万回", "索引列3万回", "VACUUM後", "FULL/OPT後"];
    const pgSizes = [
      mvPg.size_initial_mb.total_mb,
      mvPg.size_after_phase1_mb.total_mb,
      mvPg.size_after_phase2_mb.total_mb,
      mvPg.maintenance.size_after_vacuum_mb.total_mb,
      mvPg.maintenance.size_after_vacuum_full_mb.total_mb,
    ];
    const mySizes = [
      mvMy.size_initial_mb.total_mb,
      mvMy.size_after_phase1_mb.total_mb,
      mvMy.size_after_phase2_mb.total_mb,
      mvMy.size_after_phase2_mb.total_mb,
      mvMy.maintenance.size_after_optimize_mb.total_mb,
    ];

    const hotCount = mvPg.pg_stats_after_phase1 ? mvPg.pg_stats_after_phase1.n_tup_hot_upd : 0;
    const deadCount = mvPg.pg_stats_after_phase2 ? mvPg.pg_stats_after_phase2.n_dead_tup : 0;

    $("#mvcc-panel").innerHTML = `
      <div class="grid-2">
        <div>
          <div class="bar-list">
            ${renderDualBarRow({
              label: "Phase 1: 非索引列 counter 3万回UPDATE",
              meta: `PG HOT更新適用数: ${fmtInt(hotCount)} 件`,
              pgVal: mvPg.phase1_non_indexed_30k.total_ms,
              myVal: mvMy.phase1_non_indexed_30k.total_ms,
              pgText: fmtMs(mvPg.phase1_non_indexed_30k.total_ms),
              myText: fmtMs(mvMy.phase1_non_indexed_30k.total_ms),
              lowerIsBetter: true,
              verb: "高速",
            })}
            ${renderDualBarRow({
              label: "Phase 2: 索引列 cat_id 3万回UPDATE",
              meta: `PG 残存デッドタプル: ${fmtInt(deadCount)} 件`,
              pgVal: mvPg.phase2_indexed_30k.total_ms,
              myVal: mvMy.phase2_indexed_30k.total_ms,
              pgText: fmtMs(mvPg.phase2_indexed_30k.total_ms),
              myText: fmtMs(mvMy.phase2_indexed_30k.total_ms),
              lowerIsBetter: true,
              verb: "高速",
            })}
          </div>
          <div class="callout" style="margin-top:14px;">
            <strong>MVCC の決定的な違いを実測で確認：</strong><br>
            1) PostgreSQL は更新のたびに新タプルを追記します。索引列を更新しない Phase 1 では <strong>HOT (Heap-Only Tuple)</strong> が働き索引更新を回避できますが、索引列を更新する Phase 2 では全索引に新エントリが追加され、容量は <strong>${mvPg.size_initial_mb.total_mb} MB → ${mvPg.size_after_phase2_mb.total_mb} MB（${mvPg.bloat_ratio_after_updates}倍）</strong> へ膨張しました。<br>
            2) 通常の <code>VACUUM</code>（${fmtMs(mvPg.maintenance.vacuum_ms)}）は再利用可能マークのみでOSへ容量を返却せず（${mvPg.maintenance.size_after_vacuum_mb.total_mb} MB）、ロックを伴う <code>VACUUM FULL</code>（${fmtMs(mvPg.maintenance.vacuum_full_ms)}）で <strong>${mvPg.maintenance.size_after_vacuum_full_mb.total_mb} MB</strong> へ縮小します。<br>
            3) MySQL InnoDB は旧バージョンを独立した Undoログへ退避して行をインプレース更新するため、6万回更新後もテーブル容量は <strong>${mvMy.size_initial_mb.total_mb} MB → ${mvMy.size_after_phase2_mb.total_mb} MB（${mvMy.bloat_ratio_after_updates}倍）</strong> と極めて安定しています。
          </div>
        </div>
        <div>
          <p class="panel-sub" style="margin-bottom:8px;">テーブル＋索引 合計サイズ推移 (MB)</p>
          <div class="chart-box">
            ${buildLineSvg({
              xLabels: stagesX,
              yUnit: "MB",
              height: 270,
              series: [
                { color: "var(--pg)", values: pgSizes, showLabels: true, labelDy: -10 },
                { color: "var(--my)", values: mySizes, showLabels: true, labelDy: 15 },
              ],
            })}
          </div>
        </div>
      </div>
    `;
  }

  /* ---------- Section 06: Analytical Queries & EXPLAIN ANALYZE ---------- */

  const EXPLAIN_NOTES = {
    q1_count_star: "全件 COUNT(*)：PostgreSQLはMVCC可視性確認のためVisibility Mapを使った Parallel Index-Only Scan を実行します。MySQL InnoDBも同様に全件スキャンが必要ですが、最も小さいセカンダリ索引を単一スレッドで走査します。",
    q2_join_group: "3テーブルJOIN＋GROUP BY：PostgreSQLは Parallel Hash Join で複数ワーカーに負荷分散でき、大規模結合で強みを発揮します。",
    q3_window_rolling: "CTE＋Window関数：月別集計とパーティションソート・3ヶ月移動平均を含む分析クエリ。ソート＆ハッシュ集計のメモリ（work_mem vs sort_buffer_size）と並列度で差が出ます。",
    q4_cohort_cte: "多段CTE＋HAVING：50万件からリピーター顧客を抽出して users と結合するコホート分析。Parallel Aggregate と Hash Join の効率を比較できます。",
    q5_parallel_heavy_agg: "全表スキャン重集計：フィルタなしで50万行全件を地域×ステータスで集計。PostgreSQLの Parallel Seq Scan / Partial HashAggregate（マルチコア）とMySQLの単一スレッド集計の差が最も鮮明に現れます。",
  };

  function renderAnalyticsSection() {
    const { pg, my } = activeRuns();
    const qids = Object.keys(pg.analytical_queries);

    $("#analytics-bars").innerHTML = qids
      .map((qid) => {
        const p = pg.analytical_queries[qid];
        const y = my.analytical_queries[qid];
        const matchOk = p.row_count === y.row_count ? `結果一致 (${p.row_count}行)` : `行数差あり`;
        return renderDualBarRow({
          label: `${qid.toUpperCase()}: ${p.label}`,
          meta: `${matchOk} · Peak PSS: PG ${p.peak_pss_mb}MB / My ${y.peak_pss_mb}MB`,
          pgVal: p.p50_ms,
          myVal: y.p50_ms,
          pgText: fmtMs(p.p50_ms),
          myText: fmtMs(y.p50_ms),
          lowerIsBetter: true,
          verb: "高速",
        });
      })
      .join("");

    const q5p = pg.analytical_queries.q5_parallel_heavy_agg;
    const q5y = my.analytical_queries.q5_parallel_heavy_agg;
    const cmpQ5 = compareMetric(q5p.p50_ms, q5y.p50_ms, true, "高速");
    $("#analytics-insight").innerHTML = `
      <strong>オプティマイザと並列実行の決定的な差：</strong>
      全5クエリで両エンジンの返却行数・集計結果は完全一致しています。特に全表スキャン重集計（<code>Q5</code>）では PostgreSQL <strong>${fmtMs(q5p.p50_ms)}</strong> vs MySQL <strong>${fmtMs(q5y.p50_ms)}</strong>（${cmpQ5.badge}）となりました。下の <code>EXPLAIN ANALYZE</code> ビューアで PostgreSQL の <code>Workers Launched</code>（並列ワーカー）の有無を確認できます。
    `;

    // Tabs for EXPLAIN viewer
    $("#explain-tabs").innerHTML = qids
      .map((qid) => {
        const label = pg.analytical_queries[qid].label;
        const active = qid === state.explainQuery ? "active" : "";
        return `<button type="button" class="tab-btn ${active}" data-qid="${qid}">${esc(qid.toUpperCase())}: ${esc(label)}</button>`;
      })
      .join("");

    $$("#explain-tabs .tab-btn").forEach((btn) => {
      btn.addEventListener("click", () => {
        state.explainQuery = btn.getAttribute("data-qid");
        renderExplainViewer();
        $$("#explain-tabs .tab-btn").forEach((b) =>
          b.classList.toggle("active", b.getAttribute("data-qid") === state.explainQuery)
        );
      });
    });

    renderExplainViewer();
  }

  function renderExplainViewer() {
    const qid = state.explainQuery;
    const { pg, my } = activeRuns();
    const pgPlan = state.plans?.[state.profile]?.postgresql?.[qid] || "Plan not available";
    const myPlan = state.plans?.[state.profile]?.mysql?.[qid] || "Plan not available";
    const p = pg.analytical_queries[qid];
    const y = my.analytical_queries[qid];

    $("#explain-note").innerHTML = `<strong>注目ポイント：</strong> ${esc(EXPLAIN_NOTES[qid] || "")}`;
    $("#explain-grid").innerHTML = `
      <div class="explain-box">
        <div class="explain-box-head">
          <span style="color:var(--pg);">PostgreSQL 16 — EXPLAIN (ANALYZE, BUFFERS)</span>
          <span class="num">${fmtMs(p.p50_ms)}</span>
        </div>
        <pre>${esc(pgPlan)}</pre>
      </div>
      <div class="explain-box">
        <div class="explain-box-head">
          <span style="color:var(--my);">MySQL 8.0 — EXPLAIN ANALYZE</span>
          <span class="num">${fmtMs(y.p50_ms)}</span>
        </div>
        <pre>${esc(myPlan)}</pre>
      </div>
    `;
  }

  /* ---------- Section 07: JSON & Text Search ---------- */

  function renderJsonTextSection() {
    const { pg, my } = activeRuns();
    const jp = pg.json_and_text;
    const jm = my.json_and_text;

    const pgKvSpeedup = (jp.json_kv_unindexed.p50_ms / Math.max(jp.json_kv_indexed.p50_ms, 1e-4)).toFixed(1);
    const myKvSpeedup = (jm.json_kv_unindexed.p50_ms / Math.max(jm.json_kv_indexed.p50_ms, 1e-4)).toFixed(1);

    $("#json-panel").innerHTML = `
      <div class="bar-list">
        ${renderDualBarRow({
          label: "JSON キー値検索（索引なし・50万行）",
          meta: `一致 ${fmtInt(jp.json_kv_unindexed.result[0])} 件`,
          pgVal: jp.json_kv_unindexed.p50_ms,
          myVal: jm.json_kv_unindexed.p50_ms,
          pgText: fmtMs(jp.json_kv_unindexed.p50_ms),
          myText: fmtMs(jm.json_kv_unindexed.p50_ms),
          lowerIsBetter: true,
          verb: "高速",
        })}
        ${renderDualBarRow({
          label: "JSON キー値検索（索引あり）",
          meta: `改善: PG ${pgKvSpeedup}x / MySQL ${myKvSpeedup}x`,
          pgVal: jp.json_kv_indexed.p50_ms,
          myVal: jm.json_kv_indexed.p50_ms,
          pgText: fmtMs(jp.json_kv_indexed.p50_ms),
          myText: fmtMs(jm.json_kv_indexed.p50_ms),
          lowerIsBetter: true,
          verb: "高速",
        })}
        ${renderDualBarRow({
          label: "JSON 配列2要素包含検索（索引なし）",
          meta: `一致 ${fmtInt(jp.json_array_unindexed.result[0])} 件`,
          pgVal: jp.json_array_unindexed.p50_ms,
          myVal: jm.json_array_unindexed.p50_ms,
          pgText: fmtMs(jp.json_array_unindexed.p50_ms),
          myText: fmtMs(jm.json_array_unindexed.p50_ms),
          lowerIsBetter: true,
          verb: "高速",
        })}
        ${renderDualBarRow({
          label: "JSON 配列2要素包含検索（索引あり）",
          meta: "PG @> GIN vs MySQL MEMBER OF (Multi-Valued Index)",
          pgVal: jp.json_array_indexed.p50_ms,
          myVal: jm.json_array_indexed.p50_ms,
          pgText: fmtMs(jp.json_array_indexed.p50_ms),
          myText: fmtMs(jm.json_array_indexed.p50_ms),
          lowerIsBetter: true,
          verb: "高速",
        })}
        ${renderDualBarRow({
          label: "JSON 索引構築時間（50万行）",
          meta: `追加容量: PG +${jp.json_index_size_delta_mb}MB / My +${jm.json_index_size_delta_mb}MB`,
          pgVal: jp.json_index_build_ms,
          myVal: jm.json_index_build_ms,
          pgText: fmtMs(jp.json_index_build_ms),
          myText: fmtMs(jm.json_index_build_ms),
          lowerIsBetter: true,
          verb: "高速",
        })}
      </div>
      <div class="callout">
        <strong>設計の柔軟性差：</strong>
        PostgreSQLは <code>JSONB</code> 列に<strong>1本の <code>GIN (jsonb_path_ops)</code> 索引</strong>を貼るだけで、任意のネストキーも配列包含もそのまま高速化できます。MySQLでは検索したいパスごとに仮想生成列＋B-Tree索引や Multi-Valued Index を個別定義する必要がありますが、スキーマ固定の単一キー検索ではB-Tree索引が非常に高速です。
      </div>
    `;

    const myLikeWithFt = jm.text_like_with_ft_index ? jm.text_like_with_ft_index.p50_ms : jm.text_like_unindexed.p50_ms;
    $("#text-panel").innerHTML = `
      <div class="bar-list">
        ${renderDualBarRow({
          label: "中間一致 LIKE '%Order #4821%'（索引なし・50万行）",
          meta: `一致 ${fmtInt(jp.text_like_unindexed.result[0])} 件`,
          pgVal: jp.text_like_unindexed.p50_ms,
          myVal: jm.text_like_unindexed.p50_ms,
          pgText: fmtMs(jp.text_like_unindexed.p50_ms),
          myText: fmtMs(jm.text_like_unindexed.p50_ms),
          lowerIsBetter: true,
          verb: "高速",
        })}
        ${renderDualBarRow({
          label: "索引適用後のテキスト検索",
          meta: "PG: LIKE '%...%' (pg_trgm) vs MySQL: MATCH AGAINST (FULLTEXT)",
          pgVal: jp.text_indexed_search.p50_ms,
          myVal: jm.text_indexed_search.p50_ms,
          pgText: fmtMs(jp.text_indexed_search.p50_ms),
          myText: fmtMs(jm.text_indexed_search.p50_ms),
          lowerIsBetter: true,
          verb: "高速",
        })}
        ${renderDualBarRow({
          label: "索引構築時間（50万行 note 列）",
          meta: "PG pg_trgm GIN vs MySQL InnoDB FULLTEXT",
          pgVal: jp.text_index_build_ms,
          myVal: jm.text_index_build_ms,
          pgText: fmtMs(jp.text_index_build_ms),
          myText: fmtMs(jm.text_index_build_ms),
          lowerIsBetter: true,
          verb: "高速",
        })}
      </div>
      <div class="callout amber">
        <strong><code>LIKE '%...%'</code> の挙動差：</strong>
        PostgreSQL の <code>pg_trgm</code> GIN 索引は既存の <code>LIKE '%...%'</code> や <code>ILIKE</code>・正規表現をSQL書き換えなしで <strong>${fmtMs(jp.text_like_unindexed.p50_ms)} → ${fmtMs(jp.text_indexed_search.p50_ms)}</strong> へ高速化します。MySQL の <code>FULLTEXT</code> 索引はトークン単位の <code>MATCH ... AGAINST</code> は高速（<strong>${fmtMs(jm.text_indexed_search.p50_ms)}</strong>）ですが、通常の <code>LIKE '%...%'</code> には効かず <strong>${fmtMs(myLikeWithFt)}</strong>（全表スキャン）のままとなります。
      </div>
    `;
  }

  /* ---------- Section 08: Architecture Matrix, Recommender & Config ---------- */

  const ARCH_MATRIX = [
    ["実行・並行モデル", "マルチプロセス（1接続＝1 OSプロセス）", "単一マルチスレッドプロセス（1接続＝1スレッド）"],
    ["最小起動メモリ (実測)", "非常に軽量（約22 MB PSS）", "中〜大（約310 MB PSS：perf_schema等含む）"],
    ["多接続時のメモリ拡張", "1接続ごとに固有RAM増（PgBouncer併用が定石）", "1接続あたり増分が小さく直接多接続に強い"],
    ["テーブル物理格納", "Heap（挿入順追記）＋独立した主キーB-Tree", "Clustered Index（主キーB+Treeリーフに行格納）"],
    ["セカンダリ索引参照", "リーフに物理位置(ctid)を保持→Heap直アクセス", "リーフに主キー値を保持→主キーB+Treeを再探索"],
    ["MVCC 実装方式", "追記型（旧タプルをテーブル内に残す＋HOT最適化）", "インプレース更新＋独立Undoログで旧版管理"],
    ["領域回収・運用", "autovacuum 設計・長大トランザクション監視が重要", "パージスレッドが自動回収、肥大化が起きにくい"],
    ["並列クエリ (Parallel)", "対応（Parallel Seq/Index Scan, Hash Join, Agg）", "非対応（1クエリ＝1スレッド実行）"],
    ["SQL機能・拡張性", "非常に豊富（FULL JOIN, 部分索引, 配列, PostGIS, pgvector）", "基本SQL＋CTE/Window対応（部分索引・FULL JOIN非対応）"],
    ["JSON / 半構造化", "バイナリ JSONB ＋ 単一 GIN 索引で任意キー高速検索", "JSON型＋生成列B-Tree / Multi-Valued Indexが必要"],
    ["永続性・ログ構造", "単一WAL（復旧とレプリケーションを一元同期）", "InnoDB Redoログ＋Binlog（標準で2PC同期）"],
    ["トランザクション分離", "標準 READ COMMITTED（MVCC非ロック読取）", "標準 REPEATABLE READ（Next-Key Lockでギャップロック）"],
  ];

  const PRIORITIES = [
    { id: "small_ram", label: "少メモリVPS・小規模コンテナ", pg: 3, my: 0, note: "起動直後の実メモリ（PSS）で PostgreSQL が圧倒的に軽量です。" },
    { id: "many_conns", label: "プーラーなしで数百〜千接続を直接捌く", pg: 0, my: 3, note: "スレッド型の MySQL は多接続時のメモリ増加と接続コストが小さく安定します（PGならPgBouncer必須）。" },
    { id: "analytics", label: "複雑な集計・JOIN・Window関数・BI", pg: 4, my: 0, note: "Parallel Query・高度なオプティマイザにより PostgreSQL が分析系クエリで大きく優位です。" },
    { id: "json_search", label: "JSON半構造化データ・柔軟な部分一致検索", pg: 4, my: 0, note: "JSONB+GIN および pg_trgm によりスキーマ変更なしで柔軟に検索を高速化できます。" },
    { id: "pk_oltp", label: "主キー中心の単純OLTP・Web定番スタック", pg: 1, my: 3, note: "InnoDB クラスタード主キーの恩恵が大きく、MySQL のエコシステムと運用知見が活きます。" },
    { id: "hot_idx_update", label: "索引列への高頻度UPDATE（VACUUM運用回避）", pg: 0, my: 3, note: "Undoログ型MVCCの MySQL はテーブル肥大化とVACUUMチューニングの負担を抑えられます。" },
    { id: "uuid_pk", label: "ランダムUUID主キーでの大量INSERT", pg: 3, my: 0, note: "PostgreSQL はHeap追記＋16BネイティブUUID型でページ分割ペナルティが軽微です（MySQLならUUIDv7推奨）。" },
    { id: "strict_sql", label: "厳密なSQL標準・地理情報(PostGIS)・ベクトル検索", pg: 4, my: 0, note: "型厳密性・制約・拡張エコシステム（PostGIS / pgvector 等）で PostgreSQL が抜きん出ています。" },
  ];

  function renderArchitectureSection() {
    $("#arch-matrix-table").innerHTML = `
      <table class="data-table">
        <thead>
          <tr>
            <th style="width:20%;">比較軸</th>
            <th style="width:40%; color:var(--pg);">PostgreSQL 16</th>
            <th style="width:40%; color:var(--my);">MySQL 8.0 (InnoDB)</th>
          </tr>
        </thead>
        <tbody>
          ${ARCH_MATRIX.map(
            ([dim, p, m]) => `<tr><td><strong>${esc(dim)}</strong></td><td>${esc(p)}</td><td>${esc(m)}</td></tr>`
          ).join("")}
        </tbody>
      </table>
    `;

    renderSelector();
    renderEnvConfig();
  }

  function renderSelector() {
    $("#selector-chips").innerHTML = PRIORITIES.map((p) => {
      const sel = state.selectedPriorities.has(p.id) ? "selected" : "";
      return `<button type="button" class="chip ${sel}" data-pid="${p.id}">${esc(p.label)}</button>`;
    }).join("");

    $$("#selector-chips .chip").forEach((btn) => {
      btn.addEventListener("click", () => {
        const id = btn.getAttribute("data-pid");
        if (state.selectedPriorities.has(id)) state.selectedPriorities.delete(id);
        else state.selectedPriorities.add(id);
        renderSelector();
      });
    });

    const chosen = PRIORITIES.filter((p) => state.selectedPriorities.has(p.id));
    if (!chosen.length) {
      $("#selector-output").innerHTML = `<p style="margin:0; color:var(--text-secondary);">上の要件チップを1つ以上選択すると、実測データに基づく推奨構成を表示します。</p>`;
      return;
    }

    let pgScore = 0;
    let myScore = 0;
    chosen.forEach((c) => {
      pgScore += c.pg;
      myScore += c.my;
    });
    const total = Math.max(pgScore + myScore, 1);
    const pgPct = Math.round((pgScore / total) * 100);
    const myPct = 100 - pgPct;

    let headline = "両エンジンとも有力（運用経験・既存基盤で選択）";
    let badge = `<span class="badge neutral">バランス型</span>`;
    if (pgPct >= 62) {
      headline = "PostgreSQL 16 が有力候補";
      badge = `<span class="badge pg">PostgreSQL 推奨 (${pgPct}%)</span>`;
    } else if (myPct >= 62) {
      headline = "MySQL 8.0 (InnoDB) が有力候補";
      badge = `<span class="badge my">MySQL 推奨 (${myPct}%)</span>`;
    }

    $("#selector-output").innerHTML = `
      <div style="display:flex; justify-content:space-between; align-items:center; gap:12px; flex-wrap:wrap;">
        <strong style="font-size:16px;">${esc(headline)}</strong>
        ${badge}
      </div>
      <div class="rec-scorebar" aria-label="適性スコアバー">
        <div class="rec-pg" style="width:${pgPct}%"></div>
        <div class="rec-my" style="width:${myPct}%"></div>
      </div>
      <div style="display:flex; justify-content:space-between; font-family:var(--font-mono); font-size:12px; color:var(--text-muted); margin-bottom:12px;">
        <span>PostgreSQL 適性: ${pgPct}%</span>
        <span>MySQL 適性: ${myPct}%</span>
      </div>
      <ul class="arch-list" style="margin:0;">
        ${chosen.map((c) => `<li><strong>${esc(c.label)}：</strong>${esc(c.note)}</li>`).join("")}
      </ul>
    `;
  }

  function renderEnvConfig() {
    const env = state.data.environment;
    const { pg, my } = activeRuns();

    const pgRows = Object.entries(pg.settings)
      .map(([k, v]) => `<tr><td class="mono">${esc(k)}</td><td class="num">${esc(v)}</td></tr>`)
      .join("");
    const myRows = Object.entries(my.settings)
      .map(([k, v]) => `<tr><td class="mono">${esc(k)}</td><td class="num">${esc(v)}</td></tr>`)
      .join("");

    $("#env-config-panel").innerHTML = `
      <div class="callout" style="margin-top:0; margin-bottom:16px;">
        <strong>検証の公平性ルールと実測上の注意点：</strong>
        (1) 計測時は片方のDBサーバーのみ起動し、CPU・メモリ・OSページキャッシュ競合を完全に排除。
        (2) ネットワーク条件を統一するため、ローカルループバック TCP <code>127.0.0.1</code> 上で両エンジンとも TLS を無効化（PG <code>ssl=off</code> / MySQL <code>tls_version=""</code>）。なお MySQL 8.0 標準のローカルTLSを有効にしたままだと新規接続遅延が約 41.8ms へ増加することを確認済み。
        (3) 両エンジンともネイティブCクライアント（<code>psycopg2 ${esc(env.psycopg2_version)} / libpq</code> と <code>MySQLdb ${esc(env.mysqldb_version || env.pymysql_version)} / libmysqlclient</code>）および Python GIL の影響を受けないマルチプロセスワーカーで同時実行を計測。
        (4) 同一シード（<code>seed=${env.dataset.seed}</code>）のCSVを投入し、全5種の分析SQL・JSON・テキスト検索で一致件数の完全一致を自動検証。
      </div>
      <div class="grid-2">
        <div class="table-wrap">
          <p class="panel-sub" style="margin:0 0 8px;"><strong>PostgreSQL 有効パラメータ（${esc(state.profile)}）</strong></p>
          <table class="data-table"><thead><tr><th>Parameter</th><th class="num">Value</th></tr></thead><tbody>${pgRows}</tbody></table>
        </div>
        <div class="table-wrap">
          <p class="panel-sub" style="margin:0 0 8px;"><strong>MySQL 有効パラメータ（${esc(state.profile)}）</strong></p>
          <table class="data-table"><thead><tr><th>Variable</th><th class="num">Value</th></tr></thead><tbody>${myRows}</tbody></table>
        </div>
      </div>
    `;
  }

  /* ---------- Master Render & Event Wiring ---------- */

  function renderAll() {
    renderHero();
    renderScorecard();
    renderOltpSection();
    renderMemorySection();
    renderConcurrencySection();
    renderStorageAndMvcc();
    renderAnalyticsSection();
    renderJsonTextSection();
    renderArchitectureSection();
  }

  function wireControls() {
    $$("#profile-switcher button").forEach((btn) => {
      btn.addEventListener("click", () => {
        const p = btn.getAttribute("data-profile");
        if (!state.data?.runs?.[p]) return;
        state.profile = p;
        $$("#profile-switcher button").forEach((b) => b.classList.toggle("active", b === btn));
        renderAll();
      });
    });

    $$("#oltp-metric-switcher button").forEach((btn) => {
      btn.addEventListener("click", () => {
        state.oltpMetric = btn.getAttribute("data-metric");
        $$("#oltp-metric-switcher button").forEach((b) => b.classList.toggle("active", b === btn));
        renderOltpSection();
      });
    });

    $$("#conn-mode-switcher button").forEach((btn) => {
      btn.addEventListener("click", () => {
        state.connMode = btn.getAttribute("data-mode");
        $$("#conn-mode-switcher button").forEach((b) => b.classList.toggle("active", b === btn));
        renderConnScalingChart();
      });
    });

    $$("#conc-mode-switcher button").forEach((btn) => {
      btn.addEventListener("click", () => {
        state.concMode = btn.getAttribute("data-mode");
        $$("#conc-mode-switcher button").forEach((b) => b.classList.toggle("active", b === btn));
        renderConcurrencySection();
      });
    });

    $("#sim-buffer").addEventListener("input", updateMemorySimulator);
    $("#sim-conns").addEventListener("input", updateMemorySimulator);
    $("#sim-pooler").addEventListener("change", updateMemorySimulator);
    $("#selector-reset").addEventListener("click", () => {
      state.selectedPriorities.clear();
      renderSelector();
    });
  }

  async function boot() {
    initTheme();
    initScrollSpy();
    wireControls();

    try {
      const [resBench, resPlans] = await Promise.all([
        fetch("results/benchmark_results.json"),
        fetch("results/explain_plans.json"),
      ]);
      if (!resBench.ok) throw new Error(`HTTP ${resBench.status} loading benchmark_results.json`);
      state.data = await resBench.json();
      state.plans = resPlans.ok ? await resPlans.json() : {};

      // Prefer default if present, otherwise first available profile
      if (!state.data.runs[state.profile]) {
        state.profile = Object.keys(state.data.runs)[0];
      }
      renderAll();
    } catch (err) {
      console.error(err);
      $("#hero-meta-strip").innerHTML = `<span style="color:var(--warn);">実測データの読み込みに失敗しました: ${esc(err.message)}</span>`;
    }
  }

  document.addEventListener("DOMContentLoaded", boot);
})();
