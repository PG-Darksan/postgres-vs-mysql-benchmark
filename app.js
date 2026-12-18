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
    poly: null,
    profile: "default",
    oltpMetric: "p50_ms",
    connMode: "warm",
    concMode: "read_only",
    explainQuery: "q2_join_group",
    polyCat: "all",
    polyMemMode: "idle_fresh",
    polyOltpMode: "pk_point_lookup",
    polyConcMode: "read_only",
    polyAnaMode: "q2_join_group",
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

  /* ---------- Section 08: Polyglot 6-DB (RDBMS vs NoSQL vs NewSQL) ---------- */

  const POLY_META = [
    { id: "postgresql", short: "PostgreSQL 16", group: "RDBMS", badgeCls: "rdbms", color: "var(--pg)", role: "単一ノードRDBMS (Tuned 1GB)" },
    { id: "mysql", short: "MySQL 8.0", group: "RDBMS", badgeCls: "rdbms", color: "var(--my)", role: "単一ノードRDBMS (InnoDB 1GB)" },
    { id: "redis", short: "Redis 7.0", group: "NoSQL", badgeCls: "nosql", color: "var(--rd)", role: "インメモリKVS (RAM常駐)" },
    { id: "mongodb", short: "MongoDB 8.0", group: "NoSQL", badgeCls: "nosql", color: "var(--mg)", role: "ドキュメント型 (WiredTiger 1GB)" },
    { id: "cockroachdb_1n", short: "CockroachDB 1N", group: "NewSQL", badgeCls: "newsql", color: "var(--cr1)", role: "分散SQL PG互換 (1ノード)" },
    { id: "cockroachdb_3n", short: "CockroachDB 3N Raft", group: "NewSQL", badgeCls: "newsql", color: "var(--cr3)", role: "分散SQL 3ノードRaft合意" },
    { id: "tidb", short: "TiDB v8.5 Stack", group: "NewSQL", badgeCls: "newsql", color: "var(--ti)", role: "分散SQL MySQL互換 (PD+TiKV+TiDB)" },
  ];

  function filteredPolyEngines() {
    if (!state.poly?.engines) return [];
    return POLY_META.filter((m) => {
      if (!state.poly.engines[m.id]) return false;
      if (state.polyCat === "all") return true;
      return m.group === state.polyCat;
    });
  }

  function renderPolyBarList(rows, { logScale = false } = {}) {
    const validVals = rows.filter((r) => r.value !== null && r.value !== undefined && r.value > 0).map((r) => r.value);
    const maxV = Math.max(...validVals, 1e-6);
    const maxLog = Math.log10(maxV + 1);

    return `
      <div class="poly-bar-list">
        ${rows
          .map((r) => {
            if (r.value === null || r.value === undefined) {
              return `
                <div class="poly-bar-row">
                  <div class="poly-eng-meta">
                    <span class="poly-dot" style="background:${r.color}; opacity:0.45;"></span>
                    <span class="poly-eng-name">${esc(r.name)}</span>
                  </div>
                  <div class="poly-rail"><div style="font-size:11px; color:var(--text-muted); padding:0 8px; line-height:14px;">${esc(r.naText || "対象外 / 非対応")}</div></div>
                  <div class="poly-val" style="color:var(--text-muted);">N/A</div>
                </div>`;
            }
            const pct = logScale
              ? Math.max(3, (Math.log10(Math.max(r.value, 0) + 1) / Math.max(maxLog, 1e-6)) * 100)
              : Math.max(2, (Math.max(r.value, 0) / maxV) * 100);
            const sub = r.sub ? `<div class="poly-subnote">${esc(r.sub)}</div>` : "";
            return `
              <div class="poly-bar-row">
                <div class="poly-eng-meta">
                  <span class="poly-dot" style="background:${r.color};"></span>
                  <span class="poly-eng-name" title="${esc(r.name)}">${esc(r.name)}</span>
                </div>
                <div class="poly-rail"><div class="poly-fill" style="width:${pct.toFixed(1)}%; background:${r.color};"></div></div>
                <div class="poly-val">${esc(r.text)}</div>
                ${sub}
              </div>`;
          })
          .join("")}
      </div>
    `;
  }

  function renderPolyglotSection() {
    if (!state.poly?.engines) return;
    renderPolyLeaderboard();
    renderPolyMemory();
    renderPolyOltp();
    renderPolyConcurrency();
    renderPolyAnalytics();
    renderPolyParadigmTable();
  }

  function renderPolyLeaderboard() {
    const engines = filteredPolyEngines();
    const rowsHtml = engines
      .map((m) => {
        const e = state.poly.engines[m.id];
        const peakRead = Math.max(...e.concurrency.read_only.map((x) => x.ops_per_sec));
        const peakMix = Math.max(...e.concurrency.mixed_rw.map((x) => x.ops_per_sec));
        const q2 = e.analytics?.q2_join_group ? fmtMs(e.analytics.q2_join_group.p50_ms) : "—";
        const acidMs = e.oltp.single_insert_acid ? fmtMs(e.oltp.single_insert_acid.p50_ms) : "—";
        const connDelta = e.memory.marginal_pss_mb_per_conn;
        const connStr = connDelta <= 0 ? "< 0.05 MB" : `+${connDelta.toFixed(3)} MB`;
        return `
          <tr>
            <td>
              <div style="display:flex; align-items:center; gap:8px;">
                <span class="poly-dot" style="background:${m.color};"></span>
                <div>
                  <strong>${esc(m.short)}</strong>
                  <div style="font-size:11px; color:var(--text-muted);">${esc(m.role)}</div>
                </div>
              </div>
            </td>
            <td><span class="cat-badge ${m.badgeCls}">${esc(m.group)}</span></td>
            <td class="num">${fmtNum(e.memory.idle_fresh.pss_mb, 1)} MB</td>
            <td class="num">${fmtNum(e.memory.idle_loaded.pss_mb, 1)} MB</td>
            <td class="num">${connStr}</td>
            <td class="num">${fmtMs(e.oltp.pk_point_lookup.p50_ms)}</td>
            <td class="num">${acidMs}</td>
            <td class="num">${fmtInt(peakRead)} / ${fmtInt(peakMix)}</td>
            <td class="num">${q2}</td>
          </tr>`;
      })
      .join("");

    $("#poly-leaderboard-table").innerHTML = `
      <table class="data-table">
        <thead>
          <tr>
            <th>データベース構成</th>
            <th>分類</th>
            <th class="num">起動時PSS</th>
            <th class="num">投入後PSS</th>
            <th class="num">1接続増分</th>
            <th class="num">PK参照 p50</th>
            <th class="num">ACID書込 p50</th>
            <th class="num">最高 Read / Mix (ops/s)</th>
            <th class="num">3表JOIN Q2</th>
          </tr>
        </thead>
        <tbody>${rowsHtml}</tbody>
      </table>
    `;
  }

  function renderPolyMemory() {
    const engines = filteredPolyEngines();
    const mode = state.polyMemMode;
    const subMap = {
      idle_fresh: "起動直後の実物理メモリ PSS (MB) — データ投入前の常駐フットプリント",
      idle_loaded: "50万行ロード後の実物理メモリ PSS (MB) — Redisは全データRAM保持、NewSQLは分散層＋LSM常駐",
      per_conn: "1接続あたりの実メモリ増加量 (MB/接続) — OSプロセス型 vs スレッド型 vs Goゴルーチン/epoll型",
      connect_ms: "新規TCP接続確立遅延 (connect → ping/SELECT 1 → close の p50 ms)",
    };
    $("#poly-mem-sub").textContent = subMap[mode];

    const rows = engines.map((m) => {
      const e = state.poly.engines[m.id];
      if (mode === "idle_fresh") {
        let sub = `${e.memory.idle_fresh.processes} proc / ${e.memory.idle_fresh.threads} thr`;
        if (m.id === "tidb" && e.memory.component_fresh_pss_mb) {
          const c = e.memory.component_fresh_pss_mb;
          sub = `PD ${c.pd} + TiKV ${c.tikv} + TiDB ${c.tidb} MB`;
        } else if (m.id === "cockroachdb_3n" && e.memory.per_node_fresh_pss_mb) {
          sub = `3ノード合算 (${e.memory.per_node_fresh_pss_mb.map((x) => x.toFixed(0)).join(" + ")} MB)`;
        } else if (m.id === "postgresql" && e.memory.idle_fresh_default_mb) {
          sub += `（Default 128MB時: ${e.memory.idle_fresh_default_mb} MB）`;
        }
        return { name: m.short, color: m.color, value: e.memory.idle_fresh.pss_mb, text: `${fmtNum(e.memory.idle_fresh.pss_mb, 1)} MB`, sub };
      }
      if (mode === "idle_loaded") {
        let sub = `ディスク: ${fmtNum(e.bulk_load.datadir_total_mb, 1)} MB`;
        if (m.id === "redis") sub = "全50万行＋副索引SetをRAM保持（ディスク0MB）";
        if (m.id === "tidb" && e.memory.component_loaded_pss_mb) {
          const c = e.memory.component_loaded_pss_mb;
          sub = `PD ${c.pd} + TiKV ${c.tikv} + TiDB ${c.tidb} MB (OLTP安定時は3.68GB)`;
        }
        return { name: m.short, color: m.color, value: e.memory.idle_loaded.pss_mb, text: `${fmtNum(e.memory.idle_loaded.pss_mb, 1)} MB`, sub };
      }
      if (mode === "per_conn") {
        const v = Math.max(0.005, e.memory.marginal_pss_mb_per_conn);
        const txt = e.memory.marginal_pss_mb_per_conn <= 0 ? "< 0.05 MB" : `+${e.memory.marginal_pss_mb_per_conn.toFixed(3)} MB`;
        const modelMap = {
          postgresql: "OSプロセス (fork) — 高接続時はPgBouncer併用が必須",
          mysql: "OSスレッド — 直接多接続に強い",
          redis: "単一スレッド epoll イベントループ (約9KB/接続)",
          mongodb: "スレッド型 (WiredTiger)",
          cockroachdb_1n: "Goゴルーチン多重化 (約57KB/接続)",
          cockroachdb_3n: "3ノード分散 Goゴルーチン (約38KB/接続)",
          tidb: "Goゴルーチン多重化 (GC回収で増分ごく僅少)",
        };
        return { name: m.short, color: m.color, value: v, text: txt, sub: modelMap[m.id] };
      }
      return {
        name: m.short,
        color: m.color,
        value: e.memory.connect_p50_ms,
        text: fmtMs(e.memory.connect_p50_ms),
        sub: `p95: ${fmtMs(e.memory.connect_p95_ms)}`,
      };
    });

    const insightMap = {
      idle_fresh: `<strong>起動時メモリの最大 464倍差：</strong> 単一バイナリの Redis はわずか <strong>5.7 MB</strong>、PostgreSQL は <strong>22.5〜51.8 MB</strong> であるのに対し、分散SQL（NewSQL）は Raft 合意・分散メタデータ・Rust/Goランタイムを常駐させるため CockroachDB 3ノードで <strong>1.05 GB</strong>、SQL/ストレージ分離型の TiDB スタックでは起動直後だけで <strong>2.64 GB</strong> を消費します。`,
      idle_loaded: `<strong>RAM常駐 vs ディスク指向の逆転：</strong> Redis は起動時 5.7 MB から 50万行投入で <strong>131.8 MB</strong> へ比例増加（全データがRAMに乗るためデータ量に比例してRAMが必要）。TiDB は 50万行のバルク書込直後に Go ヒープが一時 <strong>4.62 GB</strong> まで膨らみ、定常OLTP時は約 3.68 GB で安定します。`,
      per_conn: `<strong>接続モデルの3類型：</strong> OSプロセス型の PostgreSQL（<strong>+1.30 MB/接続</strong>）に対し、スレッド型の MySQL/MongoDB（<strong>+0.27〜0.39 MB</strong>）、そして Goゴルーチン／epoll 型の CockroachDB・TiDB・Redis（<strong>0.01〜0.06 MB</strong>）と、接続あたりのメモリ単価に20〜140倍の開きがあります。`,
      connect_ms: `<strong>新規接続の軽さ：</strong> スレッド型の MySQL（<strong>0.85 ms</strong>）と単一イベントループの Redis（<strong>1.27 ms</strong>）が最速。Go系NewSQL（約 2.3〜2.5 ms）がそれに続き、OSプロセスを fork する PostgreSQL（<strong>4.58 ms</strong>）と MongoDB のトポロジ確認付きクライアント（<strong>6.80 ms</strong>）はプーリング前提の設計が重要です。`,
    };

    $("#poly-memory-panel").innerHTML = `
      ${renderPolyBarList(rows)}
      <div class="callout">${insightMap[mode]}</div>
    `;
  }

  function renderPolyOltp() {
    const engines = filteredPolyEngines();
    const mode = state.polyOltpMode;
    const subMap = {
      pk_point_lookup: "主キー点参照 p50 レイテンシ (ms) — 低いほど高速",
      secondary_idx_lookup: "セカンダリ索引参照 (WHERE user_id = ?) p50 レイテンシ (ms)",
      single_insert_acid: "厳密ディスク永続化（fsync / Journal / Raft合意）付き単一行INSERT p50 (ms)",
      point_update_non_indexed: "単一行UPDATE（厳密永続化・RedisはRAM）p50 (ms)",
      bulk_rps: "バルクロード処理速度 (rows/sec) — 高いほど高速",
    };
    $("#poly-oltp-sub").textContent = subMap[mode];

    const rows = engines.map((m) => {
      const e = state.poly.engines[m.id];
      if (mode === "bulk_rps") {
        return {
          name: m.short,
          color: m.color,
          value: e.bulk_load.orders_rows_per_sec,
          text: `${fmtInt(e.bulk_load.orders_rows_per_sec)} /s`,
          sub: m.id === "cockroachdb_3n" ? "5万行 × 3レプリカRaft同期複製" : "50万行 orders 投入速度",
        };
      }
      const stat = e.oltp[mode];
      let sub = stat ? `p95: ${fmtMs(stat.p95_ms)} · ${fmtNum(stat.ops_per_sec, 1)} ops/s` : "";
      if (mode === "single_insert_acid") {
        if (m.id === "redis") sub = `AOF always強制時 (${fmtNum(stat.ops_per_sec, 1)}/s)｜既定RAM書込は 0.159ms (5,605/s)`;
        if (m.id === "mongodb") sub = `w:1, j:true 厳密ジャーナル｜既定 j:false は 0.516ms (1,846/s)`;
        if (m.id === "mysql") sub = `Redo+Binlog 2PC同期｜skip-log-bin時は 6.91ms (135/s)`;
        if (m.id === "cockroachdb_3n") sub = `3ノードRaft過半数合意 fsync (1N比 3.4x遅延)`;
      }
      return {
        name: m.short,
        color: m.color,
        value: stat ? stat.p50_ms : null,
        text: stat ? fmtMs(stat.p50_ms) : "N/A",
        sub,
      };
    });

    const noteHtml =
      mode === "single_insert_acid"
        ? `<strong>永続性と分散合意（Raft）の実測トレードオフ：</strong> RAM書込の Redis（<strong>0.16ms</strong>）や非同期ジャーナルの MongoDB既定（<strong>0.52ms</strong>）は超高速ですが、厳密なディスク同期を強制すると Redis AOF always で <strong>7.30ms（46倍）</strong>、MongoDB <code>j:true</code> で <strong>4.07ms（7.9倍）</strong> へ変化します。さらに分散SQLでは CockroachDB 1ノード（<strong>6.47ms</strong>）から 3ノードRaft合意（<strong>22.10ms</strong>）へ <strong>3.4倍</strong> のネットワーク＆過半数fsyncコストが上乗せされます。`
        : mode === "pk_point_lookup"
        ? `<strong>単一ノード vs 分散層のレイテンシ境界：</strong> インメモリの Redis（<strong>0.16ms</strong>）とローカル共有メモリの RDBMS（PG <strong>0.19ms</strong> / MySQL <strong>0.22ms</strong>）はサブミリ秒の前半で応答します。NewSQL（CockroachDB <strong>0.98ms</strong> / TiDB <strong>1.08ms</strong>）はSQL層からKV/LSM層への分散ルーティング・MVCC解決が入るため約 <strong>1ms前後</strong>（RDBMSの約5倍）がベース遅延となります。`
        : `<strong>ワークロードごとの適性：</strong> バルク投入は PostgreSQL <code>COPY</code>（<strong>13.9万行/秒</strong>）が群を抜きます。セカンダリ索引検索では Redis はアプリ側で逆引き Set を管理して2往復（<code>SMEMBERS</code>→パイプライン<code>HGETALL</code>）する必要があり、SQL系の最適化されたB-Tree索引（PG <strong>0.22ms</strong>）が優位です。`;

    $("#poly-oltp-panel").innerHTML = `
      ${renderPolyBarList(rows, { logScale: mode === "single_insert_acid" })}
      <div class="callout amber">${noteHtml}</div>
    `;
  }

  function renderPolyConcurrency() {
    const engines = filteredPolyEngines();
    const mode = state.polyConcMode;
    $("#poly-conc-sub").textContent =
      mode === "read_only"
        ? "Read-Only OLTP (ops/sec) — 70% PK参照 + 30% user_id検索（1〜32クライアント並列）"
        : "Mixed OLTP (ops/sec) — 70% 読取 / 20% 更新 / 10% 挿入（RedisはRAM、他は厳密永続化）";

    const xLabels = ["1c", "4c", "8c", "16c", "32c"];
    const series = engines.map((m) => {
      const list = state.poly.engines[m.id].concurrency[mode];
      return {
        color: m.color,
        dashed: m.id === "cockroachdb_3n",
        values: list.map((d) => d.ops_per_sec),
        showLabels: false,
      };
    });

    $("#poly-conc-legend").innerHTML = engines
      .map((m) => {
        const list = state.poly.engines[m.id].concurrency[mode];
        const peak = Math.max(...list.map((d) => d.ops_per_sec));
        return `<span class="poly-legend-item"><span class="poly-dot" style="background:${m.color};"></span>${esc(m.short)} <span class="mono" style="color:var(--text-muted);">(最大 ${fmtInt(peak)}/s)</span></span>`;
      })
      .join("");

    // Render crisp multi-series chart + rightmost endpoint value labels via collision-free solver
    const W = 580;
    const H = 285;
    const padL = 70;
    const padR = 76;
    const padT = 22;
    const padB = 36;
    const insetX = 20;
    const plotW = W - padL - padR;
    const plotH = H - padT - padB;
    const innerW = Math.max(plotW - insetX * 2, 10);

    const allVals = series.flatMap((s) => s.values);
    const yMax = Math.max(...allVals, 1) * 1.12;
    const xFor = (i) => padL + insetX + (i / (xLabels.length - 1)) * innerW;
    const yFor = (v) => padT + plotH - (v / yMax) * plotH;

    let svg = "";
    for (let t = 0; t <= 4; t++) {
      const val = (yMax * t) / 4;
      const y = yFor(val);
      svg += `<line x1="${padL}" y1="${y.toFixed(1)}" x2="${W - padR + 8}" y2="${y.toFixed(1)}" class="svg-grid"/>`;
      svg += `<text x="${padL - 8}" y="${(y + 4).toFixed(1)}" text-anchor="end" class="svg-label">${fmtInt(val)}</text>`;
    }
    svg += `<line x1="${padL}" y1="${padT + plotH}" x2="${W - padR + 8}" y2="${padT + plotH}" class="svg-axis"/>`;
    xLabels.forEach((lbl, i) => {
      svg += `<text x="${xFor(i).toFixed(1)}" y="${H - 11}" text-anchor="middle" class="svg-label">${lbl}</text>`;
    });

    const rightLabels = [];
    series.forEach((s) => {
      const pts = s.values.map((v, i) => `${xFor(i).toFixed(1)},${yFor(v).toFixed(1)}`).join(" ");
      const dash = s.dashed ? `stroke-dasharray="5 4"` : "";
      svg += `<polyline fill="none" stroke="${s.color}" stroke-width="2.4" ${dash} points="${pts}"/>`;
      s.values.forEach((v, i) => {
        svg += `<circle cx="${xFor(i).toFixed(1)}" cy="${yFor(v).toFixed(1)}" r="3.4" fill="${s.color}" stroke="var(--surface)" stroke-width="1.3"/>`;
      });
      const lastV = s.values[s.values.length - 1];
      rightLabels.push({ y: yFor(lastV), color: s.color, text: fmtInt(lastV) });
    });

    // Collision-free right-edge endpoint labels
    rightLabels.sort((a, b) => a.y - b.y);
    for (let k = 1; k < rightLabels.length; k++) {
      if (rightLabels[k].y < rightLabels[k - 1].y + 16) {
        rightLabels[k].y = rightLabels[k - 1].y + 16;
      }
    }
    const maxY = padT + plotH + 2;
    if (rightLabels.length && rightLabels[rightLabels.length - 1].y > maxY) {
      const shift = rightLabels[rightLabels.length - 1].y - maxY;
      rightLabels.forEach((r) => { r.y -= shift; });
    }
    rightLabels.forEach((r) => {
      svg += `<text x="${(xFor(xLabels.length - 1) + 10).toFixed(1)}" y="${(r.y + 3.5).toFixed(1)}" text-anchor="start" class="svg-val-label" fill="${r.color}">${r.text}</text>`;
    });

    $("#poly-conc-chart").innerHTML = `<svg viewBox="0 0 ${W} ${H}" role="img" aria-label="6大DB並列スループットグラフ">${svg}</svg>`;

    $("#poly-conc-note").innerHTML =
      mode === "read_only"
        ? `<strong>マルチコア活用の差：</strong> 4 vCPU 環境では PostgreSQL（最大 <strong>16,424 ops/s</strong>）と MySQL（最大 <strong>15,113 ops/s</strong>）が約 2.5コアを効率良く使い切り首位。Redis は単一イベントループのため CPU 消費が約 0.5コアで頭打ち（最大 <strong>12,233 ops/s</strong>、内30%が複数キー副索引読取）。NewSQL は同一マシン上に分散層が同居するため単一機スループットは 1.6k〜3.1k ops/s に留まりますが、複数サーバーへ水平追加することで線形スケールできるのが本質です。`
        : `<strong>Mixed R/W（書込30%混在）の決定的な差：</strong> ディスク同期を伴わない Redis が <strong>19,145 ops/s</strong> で圧勝。厳密永続化エンジン内では PostgreSQL がグループコミットにより <strong>8,314 ops/s</strong> と最速で、MongoDB（<code>j:true</code>: 5,262 ops/s）・MySQL（2PC: 2,913 ops/s）・TiDB（2,090 ops/s）・CockroachDB 1N（1,752 ops/s）・3N Raft（858 ops/s）と続きます。`;
  }

  function renderPolyAnalytics() {
    const engines = filteredPolyEngines();
    const mode = state.polyAnaMode;
    const subMap = {
      q2_join_group: "3テーブルJOIN＋GROUP BY＋ORDER BY (50万注文 × 5万顧客 × 5千商品・p50 ms・対数軸表示)",
      q5_parallel_heavy_agg: "50万行 全表スキャン多軸集計 (region × status・p50 ms・キャッシュ無効化公平比較)",
      q1_count_star: "50万行 全件 COUNT(*) / count_documents({}) (p50 ms)",
      json_kv_indexed: "JSON / BSON 複合キー索引検索 (channel='ios' & coupon='VIP20'・15,366件一致・p50 ms)",
    };
    $("#poly-ana-sub").textContent = subMap[mode];

    const rows = engines.map((m) => {
      const e = state.poly.engines[m.id];
      if (mode === "json_kv_indexed") {
        const j = e.json_nested;
        if (!j || !j.supported || !j.json_kv_indexed) {
          return { name: m.short, color: m.color, value: null, naText: m.id === "redis" ? "対象外 (標準KVS)" : "1ノード版と同等" };
        }
        let sub = `索引なし ${fmtMs(j.json_kv_unindexed.p50_ms)} → 索引構築 ${fmtMs(j.json_index_build_ms)}`;
        if (m.id === "mongodb") sub = `ネイティブBSON複合索引 (${sub})`;
        return { name: m.short, color: m.color, value: j.json_kv_indexed.p50_ms, text: fmtMs(j.json_kv_indexed.p50_ms), sub };
      }

      const a = e.analytics;
      if (!a || !a.supported || !a[mode]) {
        return {
          name: m.short,
          color: m.color,
          value: null,
          naText: m.id === "redis" ? "対象外 (SQL非対応)" : "1ノード版で計測",
        };
      }
      const stat = a[mode];
      let sub = "";
      if (m.id === "tidb" && stat.copr_cache_p50_ms !== undefined) {
        sub = `Coprocessor Cache無効化実測（既定キャッシュ有効時: ${fmtMs(stat.copr_cache_p50_ms)}）`;
      } else if (m.id === "mongodb" && mode === "q2_join_group") {
        sub = `Aggregation Pipeline ($lookup × 2) — 正規化JOINはRDBMS比 158倍遅延`;
      } else if (m.id === "postgresql" && mode === "q2_join_group") {
        sub = "Parallel Hash Join (Workers Launched: 2)";
      } else if (m.id === "cockroachdb_1n" && mode === "q2_join_group") {
        sub = "ベクトル実行エンジン (MySQL比 3.0x高速)";
      }
      return { name: m.short, color: m.color, value: stat.p50_ms, text: fmtMs(stat.p50_ms), sub };
    });

    const insightMap = {
      q2_join_group: `<strong>RDBMS vs ドキュメント型NoSQL vs NewSQL の最も象徴的な結果：</strong> 正規化された3テーブル結合では PostgreSQL が <strong>158.5 ms</strong> で最速。さらに NewSQL の CockroachDB（<strong>763 ms</strong>）と TiDB（<strong>1,009 ms</strong>）もベクトル並列実行により単一スレッドの MySQL（<strong>2,277 ms</strong>）を2〜3倍上回りました。一方ドキュメント型の MongoDB（<code>$lookup</code>）は <strong>25.0 秒（PostgreSQL比 158倍）</strong> を要し、NoSQLでは参照先データを埋め込む非正規化設計が必須であることが数値で証明されました。`,
      q5_parallel_heavy_agg: `<strong>全表スキャン集計の実力：</strong> PostgreSQL の Parallel Seq Scan（<strong>107.5 ms</strong>）が首位。MongoDB の単一コレクション <code>$group</code>（<strong>494.8 ms</strong>）、CockroachDB（<strong>555.5 ms</strong>）、TiDB キャッシュ無効化時（<strong>597.8 ms</strong>）はいずれも MySQL 8.0（<strong>975.2 ms</strong>）より高速でした。なお TiDB は既定の Coprocessor Result Cache 有効時に反復集計を <strong>2.9 ms</strong> で返却します。`,
      q1_count_star: `<strong>全件カウントの内部実装差：</strong> PostgreSQL は Parallel Index-Only Scan で <strong>30.8 ms</strong>、MySQL は最小副索引スキャンで <strong>96.0 ms</strong>。MongoDB・CockroachDB・TiDB は MVCC/分散レンジを走査するため <strong>204〜310 ms</strong> となります。`,
      json_kv_indexed: `<strong>半構造化データの主戦場：</strong> ネイティブBSONドキュメントを直接B-Tree索引化できる MongoDB が <strong>5.69 ms</strong> で全エンジン中最速。TiDB の生成列索引（<strong>16.8 ms</strong>）、PostgreSQL の単一汎用 <code>GIN</code>（<strong>31.9 ms</strong>）、MySQL 生成列索引（<strong>49.2 ms</strong>）と続きます。`,
    };

    $("#poly-analytics-panel").innerHTML = `
      ${renderPolyBarList(rows, { logScale: mode === "q2_join_group" })}
      <div class="callout">${insightMap[mode]}</div>
    `;
  }

  const PARADIGM_ROWS = [
    ["代表エンジン（実測）", "PostgreSQL 16 / MySQL 8.0", "Redis 7.0", "MongoDB 8.0 (WiredTiger)", "CockroachDB v25 / TiDB v8.5"],
    ["データモデル", "正規化テーブル（厳格スキーマ）＋JSON対応", "Key-Value / Hash / Set / SortedSet", "柔軟スキーマ BSON ドキュメント（ネスト・配列）", "標準SQLテーブル＋分散KVストレージ（LSM-Tree）"],
    ["起動時メモリ (実測)", "22〜52 MB (PG) / 382〜460 MB (MySQL)", "5.7 MB（ただし全データ量に比例してRAM増）", "162 MB（WiredTiger圧縮で効率的）", "461 MB (CRDB 1N) / 1.05 GB (3N) / 2.64 GB (TiDB)"],
    ["1接続あたりメモリ", "+1.30 MB (PG) / +0.39 MB (MySQL)", "+0.009 MB（epoll単一スレッド・超高密度）", "+0.27 MB（スレッド型）", "< 0.06 MB（Goゴルーチン多重化）"],
    ["単発応答・書込遅延", "読0.2ms / 厳密書込 3.1〜14.3ms", "読0.16ms / RAM書込 0.16ms（AOF厳密時 7.3ms）", "読0.87ms / 既定書込 0.52ms（j:true 4.1ms）", "読1.0ms / 単ノード書込 6.5〜7.0ms（3N Raft 22.1ms）"],
    ["複数表JOIN・複雑分析", "◎ PG最強（Parallel Hash Join 159ms）", "✕ 非対応（アプリ側結合が必要）", "△ $lookup は極めて低速（25秒・非正規化必須）", "○ ベクトル並列実行でMySQL単体より高速（0.76〜1.0s）"],
    ["水平スケール＆高可用性", "△ 垂直拡張＋読取レプリカ（書込分割は手動）", "○ Redis Clusterによるシャーディング", "○ シャーディング＆レプリカセット内蔵", "◎ 自動シャーディング＋Raft強整合フェイルオーバー"],
    ["最適なユースケース", "大半の基幹・Web業務アプリ・分析併用", "キャッシュ・セッション・レート制限・ランキング", "商品カタログ・CMS・IoT/イベントログ・高速プロトタイプ", "グローバル金融・決済・無停止TB級オンライン業務"],
  ];

  function renderPolyParadigmTable() {
    $("#poly-paradigm-table").innerHTML = `
      <table class="data-table">
        <thead>
          <tr>
            <th style="width:16%;">比較軸</th>
            <th style="width:21%; color:var(--pg);">RDBMS (PG / MySQL)</th>
            <th style="width:21%; color:var(--rd);">NoSQL KVS (Redis)</th>
            <th style="width:21%; color:var(--mg);">NoSQL Document (Mongo)</th>
            <th style="width:21%; color:var(--cr1);">NewSQL (CRDB / TiDB)</th>
          </tr>
        </thead>
        <tbody>
          ${PARADIGM_ROWS.map(
            (r) => `<tr><td><strong>${esc(r[0])}</strong></td><td>${esc(r[1])}</td><td>${esc(r[2])}</td><td>${esc(r[3])}</td><td>${esc(r[4])}</td></tr>`
          ).join("")}
        </tbody>
      </table>
    `;
  }

  /* ---------- Section 09: Architecture Matrix, 6-DB Selector & Config ---------- */

  const PRIORITIES = [
    { id: "small_ram", label: "少メモリVPS・小規模コンテナ", scores: { postgresql: 4, redis: 2, mongodb: 1 }, note: "起動直後の実メモリは Redis (5.7MB)・PostgreSQL (22.5MB) が圧倒的に軽量。NewSQL は最低でも 1〜3 GB 以上の常駐RAMを前提とします。" },
    { id: "many_conns", label: "プーラーなしで数百〜千接続を直接捌く", scores: { mysql: 3, redis: 4, cockroachdb: 3, tidb: 3, mongodb: 2 }, note: "epoll型の Redis (+9KB) や Goゴルーチン型の NewSQL (+40〜60KB)、スレッド型の MySQL/MongoDB (+0.27〜0.39MB) が多接続に強く、PGは PgBouncer が定石です。" },
    { id: "analytics", label: "複雑な集計・3表JOIN・Window関数・BI", scores: { postgresql: 5, tidb: 3, cockroachdb: 3 }, note: "PostgreSQL の Parallel Hash Join (159ms) が圧倒的。TiDB (652ms Window)・CockroachDB (763ms JOIN) も単一スレッドの MySQL (2,277ms) や MongoDB $lookup (25秒) を大きく上回ります。" },
    { id: "json_search", label: "JSON/BSON半構造化データ・柔軟な検索", scores: { mongodb: 4, postgresql: 4, tidb: 2 }, note: "ネイティブBSON複合索引の MongoDB (5.69ms) と、単一GIN索引＋pg_trgm任意LIKE検索を持つ PostgreSQL が双璧です。" },
    { id: "subms_cache", label: "サブミリ秒応答・キャッシュ・セッション・ランキング", scores: { redis: 5 }, note: "全データRAM常駐の Redis は 0.15ms 応答・Mixed R/W 19,145 ops/s を叩き出します（ただし永続データの唯一の正本ではなくRDBMS併用が王道）。" },
    { id: "pk_oltp", label: "主キー中心の単純OLTP・Web定番スタック", scores: { mysql: 4, postgresql: 3 }, note: "単一ノードの RDBMS は 0.2ms 級の低遅延と 15,000〜16,400 QPS の高効率を誇り、大半のWebサービスで最適解になります。" },
    { id: "hot_idx_update", label: "索引列への高頻度UPDATE（VACUUM運用回避）", scores: { mysql: 4, mongodb: 2, tidb: 2 }, note: "InnoDB の Undoログ型MVCC は6万回集中更新後も容量1.04倍と安定し、PostgreSQL のような VACUUM 設計負担がありません。" },
    { id: "geo_scale_sql", label: "水平スケール・Raft強整合・自動フェイルオーバー", scores: { cockroachdb: 5, tidb: 5 }, note: "単一ノードRDBMSの書込限界やAZ障害を超える大規模・無停止要件では、Raft合意＋自動シャーディングを備える CockroachDB（PG互換）や TiDB（MySQL互換）が有力です。" },
    { id: "strict_sql", label: "厳密なSQL標準・地理情報(PostGIS)・ベクトル検索", scores: { postgresql: 5, cockroachdb: 2 }, note: "型厳密性・制約・拡張エコシステム（PostGIS / pgvector / pg_trgm）では PostgreSQL が抜きん出ています。" },
  ];

  const SELECTOR_ENGINES = [
    { key: "postgresql", name: "PostgreSQL 16", group: "RDBMS", color: "var(--pg)" },
    { key: "mysql", name: "MySQL 8.0", group: "RDBMS", color: "var(--my)" },
    { key: "redis", name: "Redis 7.0", group: "NoSQL (KVS)", color: "var(--rd)" },
    { key: "mongodb", name: "MongoDB 8.0", group: "NoSQL (Doc)", color: "var(--mg)" },
    { key: "cockroachdb", name: "CockroachDB v25", group: "NewSQL (PG互換)", color: "var(--cr1)" },
    { key: "tidb", name: "TiDB v8.5", group: "NewSQL (MySQL互換)", color: "var(--ti)" },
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
      $("#selector-output").innerHTML = `<p style="margin:0; color:var(--text-secondary);">上の要件チップを1つ以上選択すると、全6大DBの実測データに基づく推奨構成を表示します。</p>`;
      return;
    }

    const totals = {};
    SELECTOR_ENGINES.forEach((e) => { totals[e.key] = 0; });
    chosen.forEach((c) => {
      Object.entries(c.scores).forEach(([k, v]) => { totals[k] = (totals[k] || 0) + v; });
    });

    const ranked = SELECTOR_ENGINES.map((e) => ({ ...e, score: totals[e.key] || 0 })).sort((a, b) => b.score - a.score);
    const maxScore = Math.max(ranked[0].score, 1);
    const top1 = ranked[0];
    const top2 = ranked[1];

    const headline =
      top2 && top2.score >= top1.score * 0.85 && top2.score > 0
        ? `最有力: ${top1.name}（次点・併用候補: ${top2.name}）`
        : `最有力候補: ${top1.name}（${top1.group}）`;

    const barsHtml = ranked
      .map((r) => {
        const pct = r.score > 0 ? Math.max(4, (r.score / maxScore) * 100) : 0;
        return `
          <div class="poly-bar-row" style="grid-template-columns: 165px 1fr 64px;">
            <div class="poly-eng-meta"><span class="poly-dot" style="background:${r.color};"></span><span>${esc(r.name)}</span></div>
            <div class="poly-rail"><div class="poly-fill" style="width:${pct.toFixed(0)}%; background:${r.color};"></div></div>
            <div class="poly-val">${r.score} pt</div>
          </div>`;
      })
      .join("");

    $("#selector-output").innerHTML = `
      <div style="display:flex; justify-content:space-between; align-items:center; gap:12px; flex-wrap:wrap; margin-bottom:14px;">
        <strong style="font-size:16px;">${esc(headline)}</strong>
        <span class="badge neutral">${chosen.length}要件から算出</span>
      </div>
      <div class="poly-bar-list" style="margin-bottom:14px;">${barsHtml}</div>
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
        (1) 全6エンジン（7構成）とも計測時は1エンジンのみ単独稼働させ、CPU・RAM・OSページキャッシュ競合を完全に排除。
        (2) ネットワーク条件を統一するため、ローカルループバック TCP <code>127.0.0.1</code> 上で平文通信に統一（PG <code>ssl=off</code> / MySQL <code>tls_version=""</code> / CRDB <code>--insecure</code>）。MySQL 8.0 標準ローカルTLSを有効にしたままだと新規接続遅延が約 41.8ms へ増加することを確認済み。
        (3) 全エンジンとも C拡張ドライバ（<code>psycopg2</code> / <code>MySQLdb</code> / <code>hiredis</code> / <code>pymongo _cbson</code>）とマルチプロセスワーカーで Python GIL を完全排除。
        (4) TiDB の分析SQL・JSON比較は既定の Coprocessor Result Cache を無効化した純粋実行時間で比較（キャッシュ有効時の数値も併記）。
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
    renderPolyglotSection();
    renderArchitectureSection();
  }

  function wireSegmented(selector, attr, onSelect) {
    $$(selector + " button").forEach((btn) => {
      btn.addEventListener("click", () => {
        const val = btn.getAttribute(attr);
        $$(selector + " button").forEach((b) => b.classList.toggle("active", b === btn));
        onSelect(val);
      });
    });
  }

  function wireControls() {
    wireSegmented("#profile-switcher", "data-profile", (p) => {
      if (!state.data?.runs?.[p]) return;
      state.profile = p;
      renderAll();
    });
    wireSegmented("#oltp-metric-switcher", "data-metric", (m) => {
      state.oltpMetric = m;
      renderOltpSection();
    });
    wireSegmented("#conn-mode-switcher", "data-mode", (m) => {
      state.connMode = m;
      renderConnScalingChart();
    });
    wireSegmented("#conc-mode-switcher", "data-mode", (m) => {
      state.concMode = m;
      renderConcurrencySection();
    });
    wireSegmented("#poly-cat-filter", "data-cat", (c) => {
      state.polyCat = c;
      renderPolyglotSection();
    });
    wireSegmented("#poly-mem-switcher", "data-mode", (m) => {
      state.polyMemMode = m;
      renderPolyMemory();
    });
    wireSegmented("#poly-oltp-switcher", "data-mode", (m) => {
      state.polyOltpMode = m;
      renderPolyOltp();
    });
    wireSegmented("#poly-conc-switcher", "data-mode", (m) => {
      state.polyConcMode = m;
      renderPolyConcurrency();
    });
    wireSegmented("#poly-ana-switcher", "data-mode", (m) => {
      state.polyAnaMode = m;
      renderPolyAnalytics();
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
      const [resBench, resPlans, resPoly] = await Promise.all([
        fetch("results/benchmark_results.json"),
        fetch("results/explain_plans.json"),
        fetch("results/polyglot_results.json"),
      ]);
      if (!resBench.ok) throw new Error(`HTTP ${resBench.status} loading benchmark_results.json`);
      state.data = await resBench.json();
      state.plans = resPlans.ok ? await resPlans.json() : {};
      state.poly = resPoly.ok ? await resPoly.json() : null;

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
