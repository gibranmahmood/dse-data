// DSE Signals front end: one plan, the next month (buy now, sell at the share's own take-profit (+5% or more), at its own stop, or on the sell-by date).
// Reads data/summary.json, data/track.json, data/scorecard.json, data/portfolio.json and data/stocks/<SYM>.json.
(function () {
  const S = { summary: null, track: null, bySym: {}, cache: {}, sort: { key: "rank", dir: 1 }, filters: {}, q: "", range: 125, side: "buy", sector: "", phase: "", paidup: "" };
  const app = () => document.getElementById("app");
  const NON_SHARE = new Set(["Corporate Bond", "Debenture"]);

  // ---------- tiny DOM helper (text always goes through textContent)
  function h(tag, attrs, ...kids) {
    const e = document.createElement(tag);
    if (attrs) for (const k in attrs) {
      const v = attrs[k];
      if (v == null || v === false) continue;
      if (k === "class") e.className = v;
      else if (k === "style") e.style.cssText = v;
      else if (k.startsWith("on")) e.addEventListener(k.slice(2), v);
      else e.setAttribute(k, v);
    }
    for (const kid of kids.flat()) {
      if (kid == null || kid === false) continue;
      e.appendChild(kid instanceof Node ? kid : document.createTextNode(String(kid)));
    }
    return e;
  }
  const pct = (x, d = 0) => (x == null ? "–" : (x * 100).toFixed(d) + "%");
  const spct = (x, d = 1) => (x == null ? "–" : (x > 0 ? "+" : x < 0 ? "−" : "") + Math.abs(x * 100).toFixed(d) + "%");
  const num = (x, d = 2) => (x == null ? "–" : Number(x).toLocaleString("en-US", { maximumFractionDigits: d, minimumFractionDigits: d }));
  const tk = x => (x == null ? "–" : "Tk " + num(x, x < 100 ? 2 : 1));
  const css = n => getComputedStyle(document.documentElement).getPropertyValue(n).trim();
  const go = sym => { location.hash = "#s/" + encodeURIComponent(sym); };
  const HZ = () => S.summary.horizons.short;
  const store = (k, v) => { try { localStorage.setItem(k, v); } catch (e) { /* storage blocked */ } };
  const load = k => { try { return localStorage.getItem(k); } catch (e) { return null; } };
  const ORDER = ["Buy", "Neutral", "Sell"];
  const GOAL = () => HZ().goal || 0.05;
  const SELLBY = () => Charts.fmtDate(HZ().sell_by);

  // ---------- My stocks: watchlist, holdings and settings, saved in this browser only
  const MY_KEY = "dse-my-v1";
  function myLoad() {
    try {
      const x = JSON.parse(load(MY_KEY) || "{}");
      return { watch: x.watch || {}, holdings: x.holdings || [], capital: x.capital || 500000, risk: x.risk || 1,
        seen: x.seen || null, changes: x.changes || null };
    } catch (e) { return { watch: {}, holdings: [], capital: 500000, risk: 1, seen: null, changes: null }; }
  }
  let MY = myLoad();
  const mySave = () => { store(MY_KEY, JSON.stringify(MY)); navCount(); };
  function navCount() {
    const a = document.querySelector('nav.tabs a[data-v="mine"]');
    if (a) a.textContent = `My stocks${Object.keys(MY.watch).length + MY.holdings.length ? ` (${Object.keys(MY.watch).length + MY.holdings.length})` : ""}`;
  }
  function starBtn(sym) {
    const on = !!MY.watch[sym];
    return h("button", { class: "star" + (on ? " on" : ""), type: "button", title: on ? "Remove from watchlist" : "Add to watchlist",
      "aria-label": on ? `Remove ${sym} from watchlist` : `Add ${sym} to watchlist`, "aria-pressed": String(on),
      onclick: e => {
        e.stopPropagation();
        if (MY.watch[sym]) delete MY.watch[sym];
        else MY.watch[sym] = { added: S.summary.asof, tag: S.bySym[sym] ? S.bySym[sym].s.verdict : null };
        mySave();
        const b = e.currentTarget, now = !!MY.watch[sym];
        b.classList.toggle("on", now); b.textContent = now ? "★" : "☆"; b.setAttribute("aria-pressed", String(now));
      } }, on ? "★" : "☆");
  }
  function sizing(r) {
    const p = r.s.plan, price = r.close;
    const perShare = Math.max(price - p.stop, 0.01);
    let qty = Math.floor(MY.capital * MY.risk / 100 / perShare);
    const limits = [];
    const capAlloc = Math.floor(MY.capital * 0.15 / price);
    if (capAlloc < qty) { qty = capAlloc; limits.push("15% of your capital in one share"); }
    const capLiq = p.liq ? Math.floor(p.liq * 1e6 * 0.10 / price) : qty;
    if (capLiq < qty) { qty = capLiq; limits.push("10% of its average daily turnover, so you can get out"); }
    qty = Math.max(qty, 0);
    return { qty, cost: qty * price, loss: qty * perShare, limits };
  }
  const PHASE_ICON = { Rising: "↗", "Rising, dipping": "↗", "Turning down": "↻", "Sideways, lifting": "→", Sideways: "→", "Sideways, slipping": "→",
    "Turning up": "↺", "Falling, bouncing": "↘", Falling: "↘" };
  const upPhase = p => /^Rising|Turning up|lifting/.test(p);

  // ---------- building blocks
  function badge(v) {
    return h("span", { class: "verdict v-" + v.toLowerCase().replace(/ /g, "-") }, v);
  }
  function bs(o, big) {
    const t = o.hit ?? 0, st = o.stop_p ?? 0, n = Math.max(0, 1 - t - st), g = pct(o.target_dist ?? GOAL(), 1);
    return h("div", { class: "bs" + (big ? " big" : ""), role: "img", "aria-label": `+${g} first ${pct(t)}, neither ${pct(n)}, stop first ${pct(st)}` },
      h("div", { class: "bar" }, h("span", { class: "b", style: `width:${t * 100}%` }), h("span", { class: "n", style: `width:${n * 100}%` }),
        h("span", { class: "s", style: `width:${st * 100}%` })),
      h("div", { class: "lbl" }, h("span", { class: "gb" }, `+${g} first ${pct(t)}`), h("span", { class: "muted" }, `neither ${pct(n)}`),
        h("span", { class: "rs" }, `stop first ${pct(st)}`)));
  }
  function stat(label, value, frac, title) {
    return h("div", { class: "stat", title },
      h("b", null, value), h("span", null, label),
      frac == null ? null : h("div", { class: "meter" }, h("i", { style: `width:${Math.max(0, Math.min(1, frac)) * 100}%` })));
  }
  const moveStat = o => stat("lead", `${((o.hit - o.stop_p) * 100).toFixed(0)} pts`, Math.max(0, Math.min(1, 0.5 + (o.hit - o.stop_p))),
    "Chance of the take-profit first minus chance of the stop first. Buy needs +15 or more (+25 for junk shares), a price below its usual level, a journey other than Turning down, no drastic fall, a turn-up sign if it has been falling, and in a gloomy or overheated market, doing better than the market");
  const devText = r => r.dev2y == null ? null : h("div", { class: "small" }, `Price Tk ${num(r.close)} is `,
    h("b", { class: r.dev2y >= 0 ? "up" : "down" }, spct(r.dev2y)), ` vs its usual price level, the ${r.fair_basis || "2-year"} average (Tk ${num(r.avg2y)})`,
    r.fair_basis === "1-year" ? h("span", { class: "muted" }, " · it moved to a new price range in the last year, so the 2-year average would mislead") : null);
  const confStat = o => stat("confidence", o.conf, o.conf / 100, "How far to trust this: history, liquidity, cycle regularity, clarity");
  function expBlock(o, r) {
    const p = o.plan;
    return h("div", { class: "expbox odds" },
      h("div", { class: "oddrow" },
        h("div", null, h("b", { class: "up" }, pct(o.hit)), h("span", null, ` reach take-profit Tk ${num(p.take_profit)} (${spct(p.reward_pct)}) by ${SELLBY()}`)),
        h("div", null, h("b", { class: "down" }, pct(o.stop_p)), h("span", null, ` hit stop first (Tk ${num(p.stop)}, ${spct(-p.risk_pct)})`))),
      r ? devText(r) : null, r ? srText(r) : null);
  }
  // Resistance before the take-profit: reward vs risk, and for Buys how such Buys did on unseen days (analyze.room_check)
  function roomNote(o) {
    if (!o || (o.room !== "tight" && o.room !== "capped") || !o.stop_dist) return null;
    const rr = `reward:risk ${num(o.target_dist / o.stop_dist, 1)} to 1`;
    const c = (HZ().room_check || {})[o.room];
    if (o.verdict !== "Buy" || !c || c.n < 100) return rr;
    return `${rr} · past Buys like this: ${pct(c.target)} take-profit, ${pct(c.stop)} stop (avg ${spct(c.gross)})`;
  }
  // Resistance above, support below and the latest volume-backed breakout, as a small labelled table on the pick card
  function srText(r) {
    const b = r.brk, z = r.res, u = r.sup, l = b && b.last;
    if (!b && !z && !u) return null;
    const stop = r.s && r.s.plan && r.s.plan.stop, tdist = r.s && r.s.target_dist;
    const rng = (a, b) => num(a) === num(b) ? `Tk ${num(a)}` : `Tk ${num(a)}–${num(b)}`;
    const touch = n => h("span", { class: "lv-t" + (n >= 3 ? " strong" : "") },
      h("span", { class: "dots" }, "●".repeat(Math.min(n, 5))), ` ${n} touch${n === 1 ? "" : "es"}${n >= 3 ? " · strong" : ""}`);
    const row = (kind, label, price, dist, extra, note) => [
      h("span", { class: `lv-k ${kind}` }, label),
      h("div", { class: "lv-v" },
        h("div", { class: "lv-m" }, h("span", { class: "lv-p" }, price), dist ? h("span", { class: `lv-d ${kind}` }, dist) : null,
          extra ? h("span", { class: "lv-x" }, extra) : null),
        note ? h("div", { class: "lv-n" }, note) : null)];
    const rows = [];
    rows.push(...(z
      ? row("res", "Resistance", rng(z.lo, z.hi), `▲ ${spct(z.dist)}`, touch(z.touches),
          [z.near ? "right overhead: needs to break through, ideally on volume" : null,
           tdist != null && z.dist < tdist - 0.005 ? "sits before the take-profit, may cap the move" : null,
           roomNote(r.s)].filter(Boolean).join(" · ") || null)
      : row("res", "Resistance", "none within +30%", null, null, "clear air above")));
    rows.push(...(u
      ? row("sup", "Support", rng(u.lo, u.hi), `▼ ${spct(u.dist)}`, touch(u.touches),
          stop == null ? null : stop < u.lo ? `stop Tk ${num(stop)} is under it · a close below Tk ${num(u.lo)} breaks the floor: early exit sign`
            : stop > u.hi ? `stop Tk ${num(stop)} is above it · you exit before this floor is tested`
            : `stop Tk ${num(stop)} is inside the zone`)
      : row("sup", "Support", "none within −30%", null, null, stop != null ? `only the stop Tk ${num(stop)} below` : null)));
    const trig = b && b.state === "none" && b.dist20 != null && b.dist20 < 0 ? `needs ${spct(-b.dist20 / (1 + b.dist20))} to clear its 20-day high` : null;
    if (b && b.state === "today") rows.push(...row("brk", "Breakout", "today", `${num(b.valx, 1)}× vol`, null, "closed above its 20-day high on heavy turnover"));
    else if (b && b.state === "recent") rows.push(...row("brk", "Breakout", l && l.date ? l.date : "recent", l ? `${l.days}d ago` : null, null, `holding above Tk ${num(b.level)}`));
    else if (l) rows.push(...row("brk", "Last breakout", l.date || "", `${l.days}d ago`,
      l.level != null ? h("span", { class: r.close >= l.level ? "up" : "down" }, `${spct(r.close / l.level - 1)} vs Tk ${num(l.level)}`) : null,
      [r.close < l.level ? "fell back below the level it broke (failed)" : null, trig].filter(Boolean).join(" · ") || null));
    else rows.push(...row("brk", "Breakout", "none in a year", null, null, trig));
    return h("div", { class: "levels", title: "Resistance / support: swing highs (lows) of the last year within 3% of the nearest one above (below) the price; touches = how many times it turned there. Breakout: close above the highest close of the previous 20 sessions on 2×+ the average turnover, closing in the upper half of the day's range. d = sessions." },
      ...rows.filter(Boolean));
  }
  // Reward : risk describes a buy trade, so Sell shares (no buy plan) have none.
  const RR_OPTS = [["Good", "Good only (1.2 : 1 or more)"], ["Fair+", "Good or Fair (0.7 : 1 or more)"], ["Wide stop", "Wide stop only (under 0.7 : 1)"]];
  const rrPlan = r => r.s.verdict !== "Sell" && r.s.plan && r.s.plan.rr != null ? r.s.plan : null;
  // Smart money / retest filter (Top picks and All shares)
  const FLOW_OPTS = [["buying", "Smart money buying"], ["strong", "Smart money buying ★ (strong)"], ["selling", "Smart money selling"],
    ["retest", "Retest holding"], ["failed", "Retest failed"], ["spring", "Breakout after accumulation"], ["any", "Any smart-money or retest flag"]];
  const flowOk = (r, f) => {
    if (!f) return true;
    const m = (r.sm && r.sm.state) || 0, t = (r.rt && r.rt.state) || 0, p = (r.spring && r.spring.state) || 0;
    return f === "buying" ? m > 0 : f === "strong" ? m === 2 : f === "selling" ? m < 0 : f === "retest" ? t > 0 : f === "failed" ? t < 0
      : f === "spring" ? p > 0 : m !== 0 || t !== 0 || p !== 0;
  };
  const rrOk = (r, f) => { if (!f) return true; const p = rrPlan(r), l = p && p.rr_label; return f === "Fair+" ? l === "Good" || l === "Fair" : l === f; };
  const rrStat = o => o.verdict !== "Sell" && o.plan && o.plan.rr != null ? h("div", { class: "stat", title: "Take-profit distance ÷ stop distance" },
    h("b", null, `${num(o.plan.rr, 1)} : 1`), h("span", { class: "rr rr-" + o.plan.rr_label.split(" ")[0].toLowerCase() }, o.plan.rr_label), h("span", null, "reward : risk")) : null;
  const pl = (label, value, sub, cls) => h("div", { class: "pl" }, h("span", null, label), h("b", null, value),
    sub ? h("small", { class: cls || "" }, sub) : null);
  function planLine(r) {
    const o = r.s, p = o.plan;
    if (o.verdict === "Sell") return h("div", { class: "plan sellplan small" }, h("b", null, "Plan: "), `avoid buying; if you hold it, consider selling (more likely to drop to Tk ${num(p.stop)}, ${spct(-p.risk_pct)}, than reach Tk ${num(p.take_profit)}).`);
    return h("div", { class: "plan small" }, h("b", null, "Plan: "),
      `buy Tk ${num(p.entry_lo)}–${num(p.entry_hi)} · take profit Tk ${num(p.take_profit)} (${spct(p.reward_pct)}) as soon as it closes there · stop Tk ${num(p.stop)} (${spct(-p.risk_pct)}) · else sell by ${p.sell_by}`);
  }
  function planCard(r) {
    const o = r.s, p = o.plan;
    if (o.verdict === "Sell") {
      return h("div", { class: "card plan-card" }, h("h3", null, "Trade plan"),
        h("p", null, h("b", null, "Avoid buying. "), `If you already hold ${r.sym}, consider selling, or at least exit if it closes at or below Tk ${num(p.stop)} (${spct(-p.risk_pct)}; ${p.stop_basis}).`),
        h("p", { class: "small muted" }, "Reward : risk isn't shown for a Sell: the stop is more likely than the take-profit, so there is no buy trade to rate."),
        rationaleBlock(o));
    }
    const sz = sizing(r);
    const capIn = h("input", { type: "number", min: "1000", step: "1000", value: MY.capital, "aria-label": "Your capital in Taka" });
    const riskIn = h("input", { type: "number", min: "0.1", max: "10", step: "0.1", value: MY.risk, "aria-label": "Risk per trade in percent" });
    const onChange = () => { MY.capital = Math.max(1000, +capIn.value || 0); MY.risk = Math.min(10, Math.max(0.1, +riskIn.value || 1)); mySave(); route(); };
    capIn.addEventListener("change", onChange); riskIn.addEventListener("change", onChange);
    return h("div", { class: "card plan-card" },
      h("h3", null, `1-month plan · until ${p.sell_by}`),
      o.verdict === "Neutral" ? h("p", { class: "note", style: "margin-top:0" },
        `${r.sym} is Neutral: there's no fresh Buy signal. The levels below are for reference, e.g. if you already hold it or want to wait for a Buy.`) : null,
      h("div", { class: "plan-row" },
        pl("Buy zone", `Tk ${num(p.entry_lo)} – ${num(p.entry_hi)}`, "don't chase above the top"),
        pl("Take profit", `Tk ${num(p.take_profit)}`, spct(p.reward_pct), "up"),
        pl("Stop-loss", `Tk ${num(p.stop)}`, spct(-p.risk_pct), "down"),
        pl("Reward : risk", `${num(p.rr, 1)} : 1`, p.rr_label, "rr rr-" + p.rr_label.split(" ")[0].toLowerCase()),
        pl("Sell by", p.sell_by, "latest exit")),
      h("p", { class: "small" }, h("b", null, "Rules: "), `place a sell order at Tk ${num(p.take_profit)} (${spct(p.reward_pct)}; ${p.tp_basis}); shares bought can't be sold for the next 2 sessions, so from the 3rd session on it fills as soon as the day's high reaches it, no need to wait for the month end. ` +
        `Exit if a close falls to Tk ${num(p.stop)} or lower. If neither happens, sell by ${p.sell_by}.`),
      rationaleBlock(o),
      h("div", { class: "sizer" },
        h("label", null, "Your capital (Tk) ", capIn), h("label", null, "Risk per trade (%) ", riskIn)),
      h("p", null, sz.qty
        ? [h("b", null, `Buy about ${sz.qty.toLocaleString()} shares (≈ Tk ${Math.round(sz.cost).toLocaleString()}).`),
          ` If the stop-loss is hit you'd lose about Tk ${Math.round(sz.loss).toLocaleString()} (${pct(sz.loss / MY.capital, 1)} of your capital).`,
          sz.limits.length ? h("span", { class: "muted" }, ` Capped at ${sz.limits.join(" and ")}.`) : null]
        : "Your capital is too small for even one share at this risk level."),
      h("div", { class: "chips" },
        h("button", { class: "chip", type: "button", onclick: () => { addHolding(r.sym, sz.qty || 1, r.close); location.hash = "#mine"; } }, "＋ Add to my holdings at today's price"),
        h("button", { class: "chip", type: "button", onclick: () => { if (!MY.watch[r.sym]) { MY.watch[r.sym] = { added: S.summary.asof, tag: o.verdict }; mySave(); } location.hash = "#mine"; } }, "☆ Watch it")));
  }
  function rationaleBlock(o) {
    return h("div", null,
      o.rationale && o.rationale.length ? [h("h4", null, "Why this plan"), h("ul", { class: "why" }, o.rationale.map(x => h("li", null, x)))] : null,
      o.changes && o.changes.length ? [h("h4", null, "What changed since the last session"), h("ul", { class: "chg" }, o.changes.map(x => h("li", null, x)))] : null);
  }
  function tagPanel(o) {
    const vc = (HZ().verdict_check || []).find(v => v.verdict === o.verdict);
    const rules = o.verdict === "Sell" ? [["Sell conditions", o.rule_sell]] : o.verdict === "Buy" ? [["Buy conditions", o.rule_buy]]
      : [["Buy conditions", o.rule_buy], ["Sell conditions", o.rule_sell]];
    return h("div", { class: "card decision" },
      h("div", { class: "dh" }, h("h3", null, "Why this tag"), badge(o.verdict)),
      h("p", { style: "margin:0" }, o.tag_why),
      rules.map(([name, checks]) => h("div", { class: "rule" }, h("div", { class: "small muted" }, name + (name.startsWith("Buy") ? " (all must hold)" : " (either one is enough)")),
        checks.map(c => h("div", { class: "check " + (c.ok ? "ok" : "no") }, h("span", { class: "mark", "aria-hidden": "true" }, c.ok ? "✓" : "✗"), h("span", null, (c.ok ? "" : "Not met: ") + c.text))))),
      h("div", { class: "small" }, o.tag_days >= 60 ? `Tagged ${o.verdict} for 60+ trading days.`
        : `Tagged ${o.verdict} for ${o.tag_days} trading day${o.tag_days === 1 ? "" : "s"} (since ${Charts.fmtDate(o.tag_since)}).`),
      vc ? h("div", { class: "small muted" }, `Track record: on unseen days, shares tagged ${o.verdict} reached their take-profit first ${pct(vc.target)} of the time and hit their stop first ${pct(vc.stop)} ` +
        `(average trade ${spct(vc.net, 2)}).`) : null,
      o.why.length ? [h("h4", null, "What supports it"), h("ul", { class: "why" }, o.why.map(x => h("li", null, x)))] : null,
      o.caution.length ? [h("h4", null, "What argues against"), h("ul", { class: "caution" }, o.caution.map(x => h("li", null, x)))] : null);
  }
  function phaseChip(o) {
    return h("span", { class: "phase " + (upPhase(o.phase) ? "p-up" : o.phase === "Sideways" ? "" : "p-down"), title: o.journey },
      h("span", { "aria-hidden": "true" }, PHASE_ICON[o.phase] || "·"), " ", o.phase);
  }
  function pathChart(r) {
    const o = r.s;
    const color = o.verdict === "Sell" ? css("--sell") : css("--buy");
    const last = r.spark[r.spark.length - 1];
    const p = o.plan;
    const pr = last != null ? { steps: 20, from: last, mid: last, lo: last * (1 - p.risk_pct), hi: last * (1 + p.reward_pct), color } : null;
    return h("div", { class: "pathbox", title: "Last 40 sessions, then the plan's take-profit and stop levels over the next month" },
      Charts.sparkPath(r.spark, pr));
  }
  function gauge(r) {
    const b = r.band == null ? null : Math.max(-0.2, Math.min(1.2, r.band));
    const leg = r.leg === 1 ? "rising" : r.leg === -1 ? "falling" : null;
    const long = r.leg_typ && r.leg_days > 1.5 * r.leg_typ;
    return h("div", null,
      h("div", { class: "gauge", title: "Shaded = regular 2-year range (10th–90th percentile)" },
        h("div", { class: "reg" }), b == null ? null : h("div", { class: "pin", style: `left:${15 + b * 70}%` })),
      h("div", { class: "gauge-lbl" }, h("span", null, "2-yr low"),
        h("span", null, r.band == null ? "range not known yet" : `${pct(r.band)} up the regular range`), h("span", null, "2-yr high")),
      leg ? h("div", { class: "small muted" }, `Longer swing (since its last big turn): ${leg} for ${r.leg_days} days${long ? " (longer than usual)" : r.leg_typ ? `, typical ~${r.leg_typ}` : ""}`) : null);
  }
  const PAIDUP = ["Very low", "Low", "Mid", "Large"];
  const PAIDUP_RANGE = { "Very low": "under Tk 10 crore", Low: "Tk 10–30 crore", Mid: "Tk 30–100 crore", Large: "over Tk 100 crore" };
  const cr = x => (x == null ? "–" : `Tk ${num(x, x < 10 ? 1 : 0)} cr`);
  // Shown right beside the tag: the take-profit sits beyond a resistance zone, so the price must break it first
  function needsBreak(r) {
    const o = r.s || {}, z = r.res;
    return z && (o.room === "tight" || o.room === "capped") ? z : null;
  }
  function breakFlag(r) {
    const z = needsBreak(r);
    if (!z) return null;
    const o = r.s, c = o.verdict === "Buy" ? (HZ().room_check || {})[o.room] : null;
    return h("span", { class: "breakflag" + (o.room === "tight" ? " tight" : ""),
      title: `Resistance zone Tk ${num(z.lo)}–${num(z.hi)} (${z.touches} touch${z.touches === 1 ? "" : "es"}) sits before the take-profit ${spct(o.target_dist)}: ` +
        `the price has to break through it first` + (o.room === "tight" ? ", and it is much closer than the floor below" : "") +
        (c && c.n >= 100 ? `. Past Buys like this: ${pct(c.target)} take-profit, ${pct(c.stop)} stop (avg ${spct(c.gross)}).` : ".") },
      `Must break Tk ${num(z.lo)} · ${spct(z.dist)}`);
  }
  // Smart-money footprint (last 20 sessions) and retest of the latest volume breakout (features.smart_money / retest).
  // Display only: they don't change the tag. FLOWCHK says how shares like this did before (analyze.flow_check).
  const SM_KEY = { 2: "strong", 1: "accum", "-1": "distrib" }, RT_KEY = { 1: "retest", "-1": "failed" }, SP_KEY = { 2: "spring", 1: "spring_hold" };
  function flowPast(key) {
    const fc = HZ().flow_check;
    const e = fc && fc.every && fc.every[key], a = fc && fc.every && fc.every.all;
    if (!e || !a || e.n < 200) return "";
    return ` Before (Oct 2024 to now, ${e.n.toLocaleString()} cases): ${pct(e.target)} reached the take-profit first and ${pct(e.stop)} hit the stop, ` +
      `vs ${pct(a.target)} / ${pct(a.stop)} for any share; the month's result was ${spct(e.vs, 1)} vs the average share that day.`;
  }
  function smFlag(r) {
    const m = r.sm;
    if (!m || !m.state) return null;
    const lbl = m.state === 2 ? "Smart money buying ★" : m.state === 1 ? "Smart money buying" : "Smart money selling";
    return h("span", { class: "flowflag " + (m.state > 0 ? "in" : "out"), title: m.text + flowPast(SM_KEY[m.state]) },
      `${lbl} · ${m.days}d`);
  }
  function rtFlag(r) {
    const t = r.rt;
    if (!t || !t.state) return null;
    return h("span", { class: "flowflag " + (t.state > 0 ? "rt" : "out"), title: t.text + flowPast(RT_KEY[t.state]) },
      t.state > 0 ? `Retest holding Tk ${num(t.level)}` : `Retest failed Tk ${num(t.level)}${r.s && r.s.retest_down ? " · ranked lower" : ""}`);
  }
  function spFlag(r) {
    const p = r.spring;
    if (!p || !p.state) return null;
    return h("span", { class: "flowflag spring", title: p.text + flowPast(SP_KEY[p.state]) },
      p.state === 2 ? "Breakout after accumulation · today" : `Breakout after accumulation · ${p.days}d ago`);
  }
  function flowFlags(r) {
    const a = spFlag(r), b = smFlag(r), c = rtFlag(r);
    return a || b || c ? h("span", { class: "flowflags" }, a, b, c) : null;
  }
  // Chart patterns & market structure on the latest prices (analysis/patterns.py). Display only: not a tag rule or model input.
  const PAT_SIG = { bull: ["▲", "bullish"], bear: ["▼", "bearish"], neutral: ["◆", "neutral"] };
  const patWhen = p => p.status === "confirmed" ? (p.ago === 0 ? "today" : `${p.ago}d ago`) : "forming";
  function patChip(p) {
    return h("span", { class: `patchip p-${p.sig}${p.status === "forming" ? " forming" : ""}`, title: `${p.name} (${PAT_SIG[p.sig][1]}): ${p.text}` },
      `${PAT_SIG[p.sig][0]} ${p.name} · ${patWhen(p)}`);
  }
  function patLean(ps) {
    const bull = ps.filter(p => p.sig === "bull").length, bear = ps.filter(p => p.sig === "bear").length;
    return bull > bear ? ["bull", "Patterns: bullish"] : bear > bull ? ["bear", "Patterns: bearish"] : ["neutral", "Patterns: mixed"];
  }
  // Chasing beside the tag (patterns.chasing_wide, backtested): a loud jump today; such Buys are ranked lower
  function entryFlag(r) {
    const e = r.entry, v = r.s && r.s.verdict;
    if (!e || e.lab !== "chasing") return null;
    return h("span", { class: "entryflag chase", title: e.text }, v === "Buy" ? "⚠ Chasing · ranked lower" : "⚠ Chasing");
  }
  // The strip on top of every share card: overall lean, the newest patterns, and what the first one means
  function patBar(r, max = 3, line = true) {
    const ps = r.pat || [];
    if (!ps.length) return null;
    const [k, lbl] = patLean(ps);
    return h("div", { class: "patbar" },
      h("div", { class: "patchips" }, h("span", { class: "patlean p-" + k }, lbl), ...ps.slice(0, max).map(patChip),
        ps.length > max ? h("span", { class: "small muted" }, `+${ps.length - max} more`) : null),
      line ? h("div", { class: "patread small" }, h("b", { class: ps[0].sig === "bull" ? "up" : ps[0].sig === "bear" ? "down" : "" }, ps[0].name + ": "), ps[0].text) : null);
  }
  function patCard(r) {
    const ps = r.pat || [];
    return h("div", { class: "card", style: "grid-column:1 / -1" }, h("h3", null, "Chart patterns & market structure"),
      ps.length ? h("div", null, h("div", { class: "patchips", style: "margin-bottom:8px" }, h("span", { class: "patlean p-" + patLean(ps)[0] }, patLean(ps)[1])),
        h("ul", { class: "patlist" }, ps.map(p => h("li", null, patChip(p), h("div", { class: "small" }, p.text)))))
        : h("div", { class: "small muted" }, "No clear classic pattern, structure break or liquidity sweep right now."),
      h("div", { class: "small muted", style: "margin-top:8px" },
        "▲ bullish · ▼ bearish · ◆ neutral. Confirmed = price closed beyond the trigger level in the last 10 sessions (BOS / ChoCh: last 5); " +
        "forming = the shape is there and the price is within 6% of its trigger, so watch it. Found automatically from swing highs and lows; " +
        "display only, not part of the tag or the ranking, and not yet tested for an edge on DSE. A break on heavy volume is more believable."));
  }
  // One line on the pick card saying what the flags mean for this share
  function flowLine(r) {
    const m = r.sm, t = r.rt, sp = r.spring, bits = [];
    if (sp && sp.state) bits.push(h("span", null, h("b", { class: "up" }, "Breakout after accumulation"),
      sp.state === 2 ? `: broke out on heavy volume today${sp.level ? " above Tk " + num(sp.level) : ""} after smart money was buying`
        : `: broke out ${sp.date ? "on " + sp.date : "recently"} after smart money was buying, still holding above Tk ${num(sp.level)}`));
    if (m && m.state) bits.push(h("span", null, h("b", { class: m.state > 0 ? "up" : "down" }, m.state > 0 ? (m.state === 2 ? "Strong accumulation" : "Accumulation") : "Distribution"),
      ` for ${m.days} session${m.days === 1 ? "" : "s"}: ${pct(Math.abs(m.flow))} net turnover on ${m.flow >= 0 ? "up" : "down"} days, volume ${num(m.volx, 1)}× normal, price in a ${pct(m.box)} box`));
    if (t && t.state) bits.push(h("span", null, h("b", { class: t.state > 0 ? "up" : "down" }, t.state > 0 ? "Retest holding" : "Retest failed"),
      t.state > 0 ? `: back at the Tk ${num(t.level)} breakout level of ${t.date} and holding above it (close ${spct(t.dist, 1)})`
        : `: closed ${pct(Math.abs(t.dist), 1)} under the Tk ${num(t.level)} breakout level of ${t.date}` + (r.s && r.s.retest_down ? ", so it is ranked lower among Buys" : "")));
    if (!bits.length) return null;
    return h("div", { class: "flowline small" }, ...bits.flatMap((b, i) => i ? [" · ", b] : [b]));
  }
  function brkTags(r) {
    const b = r.brk, z = r.res;
    return [b && b.state !== "none" ? h("span", { class: "tag brk", title: b.state === "today"
        ? `Closed above its 20-session high on ${num(b.valx, 1)}× its average turnover, in the upper half of the day's range`
        : `Broke out on heavy volume in the last 5 sessions and is holding above Tk ${num(b.level)}` },
        b.state === "today" ? `Volume breakout · ${num(b.valx, 1)}×` : "Breakout holding") : null,
      z && z.near && !needsBreak(r) ? h("span", { class: "tag junk", title: `Resistance zone Tk ${num(z.lo)}–${num(z.hi)}, ${z.touches} touch(es) in the last year` },
        `Under resistance · ${spct(z.dist)}`) : null];
  }
  function tags(r) {
    const junk = /junk/i.test(r.type);
    return [...brkTags(r), h("span", { class: junk ? "tag junk" : "tag" }, r.type),
      r.stage && r.stage !== "Quiet" && r.stage !== "Accumulation" ? h("span", { class: junk ? "tag junk" : "tag" }, r.stage + " stage") : null,
      r.paidup ? h("span", { class: "tag", title: `Paid-up ${cr(r.paidup_cr)} (${PAIDUP_RANGE[r.paidup]})` },
        `${r.paidup} paid-up · ${cr(r.paidup_cr)}`) : null,
      r.float_pct != null ? h("span", { class: thinFloat(r) ? "tag junk" : "tag",
        title: `${num(r.float_pct, 1)}% of the shares are held by the public (worth ${cr(r.float_cr)} at face value): the part that actually trades. ` +
          (thinFloat(r) ? "A thin float: a little money can move the price a lot, both ways." : "") },
        `Free float ${num(r.float_pct, 0)}% · ${cr(r.float_cr)}${thinFloat(r) ? " · thin" : ""}`) : null];
  }
  // Thin float: under Tk 10 crore of share capital in public hands, easy to push up or down.
  function thinFloat(r) {
    return r.float_cr != null && r.float_cr < 10;
  }
  function move(o) {
    if (o.rank_prev == null) return h("small", { class: "muted" }, "new");
    const d = o.rank_prev - o.rank;
    if (!d) return h("small", { class: "muted" }, "same");
    return h("small", { class: d > 0 ? "up" : "down" }, (d > 0 ? "▲" : "▼") + Math.abs(d));
  }
  const MOOD_TONE = { Hostile: "crit", Weak: "warn", Soft: "warn", Neutral: "calm", Firm: "ok", Strong: "ok", Hot: "hot" };
  function moodBanner(md) {
    const levels = md.levels || ["Hostile", "Caution", "Neutral", "Friendly"];
    const arrow = { improving: "↗ improving", slipping: "↘ slipping", steady: "→ steady" }[md.trend] || "";
    const scale = h("div", { class: "mood-scale", "aria-hidden": "true" },
      levels.map(l => h("span", { class: "lvl t-" + (MOOD_TONE[l] || "calm") + (l === md.label ? " on" : "") }, l)));
    const chart = h("div", { class: "mood-chart" });
    const hist = md.history;
    const draw = () => {
      if (chart.dataset.drawn || !hist || !hist.dates.length) return;
      chart.dataset.drawn = "1";
      Charts.line(chart, {
        dates: hist.dates, height: 160, label: "Market mood, last year", yFormat: v => Math.round(v), rightPad: 12,
        bands: (md.cuts || []).length ? [
          { lo: hist.dates.map(() => 0), hi: hist.dates.map(() => md.cuts[1]), color: css("--sell"), opacity: 0.08, name: "Hostile / Weak" },
          { lo: hist.dates.map(() => md.cuts[4]), hi: hist.dates.map(() => 100), color: css("--buy"), opacity: 0.08, name: "Strong / Hot" },
        ] : [],
        series: [{ name: "Mood", values: hist.mood, color: css("--accent"), fmt: v => v.toFixed(0) }],
      });
    };
    const why = h("details", { ontoggle: (e) => e.target.open && requestAnimationFrame(draw) },
      h("summary", null, "Why"),
      md.parts ? h("div", { class: "mood-parts" }, md.parts.map(pt => h("div", { class: "part" },
        h("span", null, pt.name), h("span", { class: "bar" }, h("i", { style: `width:${pt.score ?? 0}%` })), h("b", null, pt.score ?? "–")))) : null,
      h("ul", null, md.reasons.map(t => h("li", null, t))),
      hist && hist.dates.length ? h("div", null, h("div", { class: "small muted" }, "Mood over the last year (0 = worst, 100 = best of the last two years)"), chart) : null);
    return h("div", { class: "mood t-" + (MOOD_TONE[md.label] || "calm"), role: "status" },
      h("div", { class: "body" },
        h("div", { class: "label" }, "Market mood: " + md.label,
          md.score != null && md.levels ? h("span", { class: "score" }, ` · ${Math.round(md.score)}/100 ${arrow}`) : null),
        md.levels ? scale : null,
        md.warning ? h("div", null, md.warning) : null,
        why));
  }
  // ---------- Sector money flow: which sectors money is moving into (see analysis/sectorflow.py)
  const FLOW_TONE = { "Strong inflow": "sin", "Inflow": "in", "Balanced": "bal", "Outflow": "out", "Strong outflow": "sout" };
  const FSORT = [["net", "Net money"], ["net_pct", "Strength (net %)"], ["share_chg", "Share gain"], ["ret", "Price change"]];
  const mn = x => x == null ? "–" : Math.abs(x) >= 1000 ? `${(x / 1000).toFixed(Math.abs(x) >= 10000 ? 1 : 2)} bn` : `${x < 10 ? x.toFixed(1) : Math.round(x)} mn`;
  const smn = x => x == null ? "–" : (x > 0 ? "+" : x < 0 ? "−" : "") + "Tk " + mn(Math.abs(x));
  const pts = x => x == null ? "–" : Math.abs(x) < 0.0005 ? "±0.0 pts" : (x > 0 ? "▲" : "▼") + Math.abs(x * 100).toFixed(1) + " pts";
  const ptsCls = x => x == null || Math.abs(x) < 0.0005 ? "muted" : x > 0 ? "up" : "down";
  const span2 = (a, b) => a === b ? Charts.fmtDate(a) : `${Charts.fmtDate(a)} – ${Charts.fmtDate(b)}`;
  function flowBars(vals, days, max) {
    const NS = "http://www.w3.org/2000/svg", W = 300, H = 64, n = vals.length, bw = W / n;
    const hiP = Math.max(0, ...vals.map(v => v || 0)), hiN = Math.max(0, ...vals.map(v => -(v || 0)));
    const mid = 2 + (H - 4) * (hiP + hiN ? Math.min(0.85, Math.max(0.15, hiP / (hiP + hiN))) : 0.5);
    const sc = Math.max(hiP / (mid - 2 || 1), hiN / (H - 2 - mid || 1)) || 1;
    const svg = document.createElementNS(NS, "svg");
    svg.setAttribute("viewBox", `0 0 ${W} ${H}`); svg.setAttribute("class", "sf-days"); svg.setAttribute("preserveAspectRatio", "none");
    svg.setAttribute("role", "img"); svg.setAttribute("aria-label", "Net money each session");
    const ln = document.createElementNS(NS, "line");
    Object.entries({ x1: 0, x2: W, y1: mid, y2: mid, class: "zero" }).forEach(([k, v]) => ln.setAttribute(k, v)); svg.appendChild(ln);
    vals.forEach((v, i) => {
      const hgt = Math.max(1, Math.abs(v || 0) / sc);
      const r = document.createElementNS(NS, "rect");
      Object.entries({ x: i * bw + bw * 0.15, width: bw * 0.7, y: v >= 0 ? mid - hgt : mid, height: hgt, rx: 1.5, class: v >= 0 ? "pos" : "neg" })
        .forEach(([k, x]) => r.setAttribute(k, x));
      const t = document.createElementNS(NS, "title"); t.textContent = `${Charts.fmtDate(days[i])}: ${smn(v)}`; r.appendChild(t);
      svg.appendChild(r);
    });
    return svg;
  }
  function flowShare(list, cls) {
    if (!list.length) return h("div", { class: "small muted" }, "None");
    return h("div", { class: "sf-shares" }, list.map(x => h("button", { type: "button", class: "sf-share " + cls, onclick: () => go(x.sym),
      title: `${x.sym}: net ${smn(x.net)} of Tk ${mn(x.to)} traded, price ${spct(x.ret)}` },
      h("b", null, x.sym), h("span", { class: "num" }, smn(x.net)), h("small", { class: "num " + (x.ret >= 0 ? "up" : "down") }, spct(x.ret)))));
  }
  function flowDrill(name, v, w) {
    const max = Math.max(...v.daily.map(x => Math.abs(x || 0)), 1);
    const stat = (lbl, val, cls) => h("div", { class: "stat" }, h("b", { class: cls || null }, val), h("span", null, lbl));
    return h("div", { class: "sf-drill" },
      h("div", { class: "sf-dgrid" },
        h("div", null,
          h("div", { class: "col-title" }, `Net money each session · ${span2(w.start, w.end)}`),
          flowBars(v.daily, w.days, max),
          h("div", { class: "sf-dlbl small muted" }, h("span", null, Charts.fmtDate(w.days[0])), h("span", null, `biggest day ${smn(v.daily.reduce((a, b) => Math.abs(b) > Math.abs(a) ? b : a, 0))}`), h("span", null, Charts.fmtDate(w.days[w.days.length - 1])))),
        h("div", { class: "sf-stats" },
          stat("traded", "Tk " + mn(v.to)),
          stat("on up days", "Tk " + mn(v.in), "up"),
          stat("on down days", "Tk " + mn(v.out), "down"),
          stat("turnover vs before", spct(v.to_chg, 0), v.to_chg >= 0 ? "up" : "down"),
          stat("share before → now", `${pct(v.share_prev, 1)} → ${pct(v.share, 1)}`),
          stat("net % vs market", pts(v.rel), ptsCls(v.rel)))),
      h("div", { class: "grid two", style: "margin-top:10px;gap:10px" },
        h("div", null, h("div", { class: "col-title" }, "Money came in through"), flowShare(v.top_in, "in")),
        h("div", null, h("div", { class: "col-title" }, "Money went out of"), flowShare(v.top_out, "out"))),
      h("div", { class: "small", style: "margin-top:8px" }, h("a", { href: "#top", onclick: e => { e.preventDefault(); S.sector = name; S.side = "buy"; if (location.hash === "#top" || !location.hash) route(); else location.hash = "#top"; } }, `Top buys in ${name} →`)));
  }
  function flowMap(f) {
    const mp = f.map, secs = Object.keys(mp.sectors);
    const last = s => mp.sectors[s].net_pct[mp.sectors[s].net_pct.length - 1] || 0;
    const avg = s => { const a = mp.sectors[s].net_pct.filter(x => x != null); return a.reduce((p, c) => p + c, 0) / (a.length || 1); };
    secs.sort((a, b) => avg(b) - avg(a));
    const cell = v => {
      if (v == null) return h("td", { class: "muted" }, "·");
      const a = Math.min(1, Math.abs(v) / 0.5), col = v >= 0 ? "var(--buy)" : "var(--sell)";
      return h("td", { style: `background:color-mix(in srgb, ${col} ${Math.round(8 + a * 62)}%, transparent);${a > 0.55 ? "color:#fff;font-weight:600" : ""}`,
        title: `${v >= 0 ? "In" : "Out"}: net ${Math.round(v * 100)}% of the sector's turnover` }, (v > 0 ? "+" : "") + Math.round(v * 100));
    };
    return h("div", { class: "sf-map" }, h("table", null,
      h("thead", null, h("tr", null, h("th", null, "Sector"), mp.weeks.map((d, i) => h("th", { class: i === mp.weeks.length - 1 ? "now" : null }, i === mp.weeks.length - 1 ? "This wk" : Charts.fmtDate(d).replace(/ \d\d$/, ""))))),
      h("tbody", null, secs.map(s => h("tr", null, h("th", null, s), mp.sectors[s].net_pct.map(cell))))),
      h("div", { class: "small muted", style: "margin-top:6px" }, "Each cell: net money as % of the sector's turnover that week (weeks start Sunday). Green = more turnover on up days; red = on down days. Sorted by the 8-week average. A sector turning from red to green is money rotating in."));
  }
  function rowBadges(name, win) {
    const al = S.summary.flow.alerts;
    if (!al || win !== "week") return null;
    const kinds = new Set(al.items.filter(e => e.sector === name).map(e => e.kind));
    return [kinds.has("surge") ? h("span", { class: "sf-badge b-surge" }, "⚡ Surge") : null,
      kinds.has("new_top3") ? h("span", { class: "sf-badge b-new" }, "New top 3") : null,
      kinds.has("jump") ? h("span", { class: "sf-badge b-new" }, "Jumped") : null,
      kinds.has("fading") ? h("span", { class: "sf-badge b-fade" }, "Fading") : null];
  }
  function flowAlerts(f, redraw) {
    const al = f.alerts;
    if (!al || !al.items || !al.items.length) return null;
    const open = name => { S.fwin = "week"; S.fall = true; S.fopen = name; redraw(); };
    const nm = n => h("button", { type: "button", class: "linkbtn", onclick: () => open(n) }, h("b", null, n));
    const mv = e => `#${e.prev} → #${e.rank}`;
    const ICON = { surge: "⚡", new_top3: "🆕", jump: "🚀", fading: "📉", left_top3: "↘" };
    const TITLE = { surge: "Sudden surge", new_top3: "New in top 3", jump: "Big jump", fading: "Leader fading", left_top3: "Dropped out of top 3" };
    const day = d => d === al.asof ? "Latest" : Charts.fmtDate(d).replace(/ \d\d$/, "");
    const text = e => e.kind === "surge" ? [h("span", { class: "sf-day" + (e.date === al.asof ? " now" : "") }, day(e.date)), " ", nm(e.sector),
        ` · ${num(e.x, 1)}× turnover · ${pct(e.net_pct)} net in (${smn(e.net)})`]
      : e.kind === "new_top3" ? [nm(e.sector), ` · ${mv(e)} (last week)`]
      : e.kind === "jump" ? [nm(e.sector), ` · ${mv(e)}, ${pct(e.net_pct)} net in`]
      : e.kind === "fading" ? [nm(e.sector), e.streak1 >= 2 ? `: #1 for ${e.streak1} weeks` : `: in the top 3 for ${e.streak3} weeks`,
          `, but net money per session is down ${pct(Math.abs(e.chg))} from last week · now #${e.rank}`]
      : [nm(e.sector), ` · ${mv(e)}`];
    const groups = {};
    al.items.forEach(e => (groups[e.kind] = groups[e.kind] || []).push(e));
    return h("div", { class: "sf-alerts" },
      (() => {
        const card = (k, list) => h("div", { class: "sf-alert a-" + k },
          h("span", { class: "ai", "aria-hidden": "true" }, ICON[k]),
          h("div", null, h("div", { class: "at" }, TITLE[k] + (list.length > 1 ? ` · ${list.length}` : "")),
            k === "surge" ? h("div", { class: "sf-surges" }, list.map(e => h("div", { class: "sf-surge-item" + (e.date === al.asof ? " now" : "") }, ...text(e))))
            : h("div", { class: "ab" }, list.map((e, i) => [i ? h("br") : null, ...text(e)]).flat())));
        const rest = Object.entries(groups).filter(([k]) => k !== "surge");
        return [groups.surge ? card("surge", groups.surge) : null,
          rest.length ? h("div", { class: "sf-alert-row", style: `grid-template-columns:repeat(${rest.length}, minmax(0, 1fr))` }, rest.map(([k, l]) => card(k, l))) : null];
      })(),
      h("div", { class: "sf-alert-note small muted" }, `Sudden surge is checked after every trading day: a sector's turnover that day at 2×+ its usual (last 40 sessions) with 30%+ net money in; this week's surges, newest first. ` +
        `The other cards compare the week of ${Charts.fmtDate(al.week)} (${al.sessions} session${al.sessions === 1 ? "" : "s"} so far) with last week, ranked by net money per session. ` +
        "In the backtest, surges came with a rise on the day itself (about +1.5% vs the market) but no reliable gain after; see How this is measured."));
  }
  function sectorFlow(opts = {}) {
    const f = S.summary.flow;
    if (!f || !f.week || !f.w3) return null;
    const box = h("section", { class: "sflow card", "aria-label": "Sector money flow" });
    const draw = () => {
      const win = S.fwin || "week", key = S.fsort || "net", w = f[win], mk = w.market;
      const rows = Object.entries(w.sectors).sort((a, b) => (b[1][key] ?? -9) - (a[1][key] ?? -9));
      const maxNet = Math.max(...rows.map(([, v]) => Math.abs(v.net)), 1);
      const all = S.fall || rows.length <= 3;
      const shown = (all ? rows : rows.slice(0, 3)).map(x => [...x, rows.indexOf(x)]);
      const leaving = Object.entries(w.sectors).filter(([, v]) => v.net < 0 && v.net_pct <= -0.08).sort((a, b) => a[1].net - b[1].net).slice(0, 3);
      const segBtn = (v, label, sub) => h("button", { type: "button", class: win === v ? "on" : null, onclick: () => { S.fwin = v; draw(); } }, label, h("small", null, sub));
      const ins = rows.filter(([, v]) => v.net > 0).length;
      box.textContent = "";
      box.append(...[
        h("div", { class: "sf-head" },
          h("div", null, h("h2", null, "💸 Where money is flowing"),
            h("div", { class: "sf-headline" }, f.headline)),
        ),
        flowAlerts(f, draw),
        h("div", { class: "sf-ctrl sf-ctrl-bar" },
          h("div", { class: "seg", role: "tablist", "aria-label": "Window" },
            segBtn("week", "This week", span2(f.week.start, f.week.end)), segBtn("w3", "Last 3 weeks", span2(f.w3.start, f.w3.end))),
          h("select", { "aria-label": "Rank sectors by", onchange: e => { S.fsort = e.target.value; draw(); } },
            FSORT.map(([v, l]) => h("option", { value: v, selected: key === v ? "" : null }, "Rank by " + l.toLowerCase())))),
        h("div", { class: "sf-market" },
          h("div", { class: "stat" }, h("b", null, "Tk " + mn(mk.to)), h("span", null, `market turnover · ${spct(mk.to_chg, 0)} vs the ${w.sessions} sessions before`)),
          h("div", { class: "stat" }, h("b", { class: mk.net >= 0 ? "up" : "down" }, smn(mk.net)), h("span", null, `net · ${spct(mk.net_pct, 0)} of turnover on up days minus down days`)),
          h("div", { class: "stat" }, h("b", null, `${ins} of ${rows.length}`), h("span", null, "sectors with money coming in")),
          h("div", { class: "stat" }, h("b", null, h("b", { class: "up" }, mk.up), " / ", h("b", { class: "down" }, mk.down)), h("span", null, "shares up / down"))),
        h("div", { class: "sf-cols small muted", "aria-hidden": "true" },
          h("span", null, "#"), h("span", null, "Sector"), h("span", null, "Net money (out ← → in)"), h("span", { class: "r" }, "Net %"),
          h("span", { class: "r" }, "Share of market"), h("span", null, "Shares up / down"), h("span", { class: "r" }, "Avg price")),
        h("div", { class: "sf-rows" }, shown.map(x => {
          const [name, v, i] = x;
          const open = S.fopen === name;
          const wd = Math.abs(v.net) / maxNet * 30;
          const row = h("div", { class: "sf-row" + (open ? " open" : ""), tabindex: 0, role: "button", "aria-expanded": String(open),
            onclick: () => { S.fopen = open ? null : name; draw(); }, onkeydown: e => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); S.fopen = open ? null : name; draw(); } } },
            h("span", { class: "sf-rank" }, i + 1),
            h("span", { class: "sf-name" }, h("b", null, name), " ", h("span", { class: "sf-pill " + FLOW_TONE[v.label] }, v.label), " ", rowBadges(name, win),
              win === "week" && f.alerts && f.alerts.sectors[name] ? h("small", { class: "sf-trail", title: "Rank by net money per session, last 6 weeks (this week last)" },
                "Rank " + f.alerts.sectors[name].trail.map(x => "#" + x).join(" · ")) : null),
            h("span", { class: "sf-bar" }, h("span", { class: "axis" }),
              h("i", { class: v.net >= 0 ? "pos" : "neg", style: v.net >= 0 ? `left:50%;width:${wd}%` : `right:50%;width:${wd}%` }),
              h("em", { class: "num " + (v.net >= 0 ? "pos" : "neg"), style: v.net >= 0 ? `left:calc(50% + ${wd}% + 4px)` : `right:calc(50% + ${wd}% + 4px)` }, smn(v.net))),
            h("span", { class: "r num " + (v.net_pct >= 0 ? "up" : "down") }, spct(v.net_pct, 0)),
            h("span", { class: "r num" }, pct(v.share, 1), " ", h("small", { class: ptsCls(v.share_chg) }, pts(v.share_chg))),
            h("span", { class: "sf-breadth", title: `${v.up} of ${v.n} shares up, ${v.down} down over the window` },
              h("span", { class: "bb" }, h("i", { class: "u", style: `width:${v.up / v.n * 100}%` }), h("i", { class: "d", style: `width:${v.down / v.n * 100}%` })),
              h("small", { class: "num" }, `${v.up}/${v.down}`)),
            h("span", { class: "r num " + (v.ret >= 0 ? "up" : "down") }, spct(v.ret)));
          return open ? [row, flowDrill(name, v, w)] : [row];
        }).flat()),
        !all && leaving.length ? h("div", { class: "sf-leave small" }, h("b", null, "⚠ Money leaving: "),
          leaving.map(([n, v], i) => [i ? ", " : "", h("button", { type: "button", class: "linkbtn", onclick: () => { S.fall = true; S.fopen = n; draw(); } }, `${n} (${smn(v.net)})`)]).flat(),
          h("span", { class: "muted" }, ". In the backtest, the 3 sectors with the most money leaving over a week lagged the market by about 0.5% the next week.")) : null,
        rows.length > 3 ? h("button", { type: "button", class: "chip sf-more", "aria-expanded": String(all),
          onclick: () => { S.fall = !S.fall; if (!S.fall) S.fopen = null; draw(); } }, all ? "Show top 3 only ▴" : `See all ${rows.length} sectors ▾`) : null,
        h("details", { class: "sf-foot", open: opts.full ? "" : null },
          h("summary", null, "Rotation map: last 8 weeks"), flowMap(f)),
        h("details", { class: "sf-foot" }, h("summary", null, "How this is measured"),
          h("p", { class: "small", style: "margin:6px 0 0;max-width:820px" },
            "DSE doesn't publish who bought or sold, so flow is read from each share's day-end price and turnover, the usual way: " +
            "the whole turnover of a share on a day it closed up counts as money coming in, on a day it closed down as money going out. " +
            "Net money = in minus out; net % = net as a share of the sector's turnover. Share of market = the sector's slice of all trading, " +
            "against the same number of sessions before (a rising slice means money is moving toward it even in a quiet market). " +
            "Shares up / down and Avg price are over the window. Weeks run Sunday to Thursday. Click a sector for its daily flow and the shares behind it. " +
            "This reads the mood; it is not a buy signal on its own."),
          h("p", { class: "small", style: "margin:8px 0 0;max-width:820px" }, h("b", null, "Backtest (Apr 2025 – Nov 2026, 379 days): "),
            "the 3 sectors with the most money coming in over a week did about the same as the market afterwards (−0.1% next week, +0.5% next 2 weeks, not reliable). " +
            "The 3 sectors with the most money leaving lagged the market by 0.5% the next week and 0.6% over 2 weeks, in both halves of the test. " +
            "3-week flow, rising share of turnover and sectors flipping from outflow to inflow gave no edge; the sectors that had risen most over 3 weeks slightly lagged after. " +
            "Week by week (Feb 2025 – Dec 2026): the #1 inflow sector beat the market by 1.9% in that same week (60% of its shares did better), then −0.1% the next week and −0.4% over 4 weeks. " +
            "Daily sudden surges (turnover 2×+ its usual day with 30%+ net in, Dec 2024 – Nov 2026): +1.5% vs the market that day, then +0.1% the rest of the week and next week, about 0 over 4 weeks. " +
            "New entries to the top 3 and big jumps: +1.5% the same week, about 0 after. The 3 sectors with the most money leaving lagged by 0.3% the next week and 0.9% over 4 weeks (both halves). " +
            "So use inflow to see what the market is doing now, and outflow as a warning; neither picks the next riser on its own."))].filter(Boolean));
    };
    draw();
    return box;
  }
  // Shown when the next session is a Thursday, based on the last 3 Sundays only (see expected.thursday_stats).
  function timingTip() {
    const t = HZ().thursday;
    if (!t || !t.show || !t.recent || !t.recent.days) return null;
    const rc = t.recent, weak = rc.sunday < 0;
    const each = rc.days.map(d => `${Charts.fmtDate(d.date)} ${spct(d.move, 2)}`).join(", ");
    return h("div", { class: "note", style: "margin-bottom:16px" },
      h("b", null, "Timing tip · tomorrow is Thursday: "),
      `Sundays, the first session after DSE's Friday–Saturday weekend, over the last ${rc.sessions} weekends: the average share moved ${each} ` +
      `(average ${spct(rc.sunday, 2)}, down on ${rc.sunday_down} of ${rc.sessions}). ` +
      (weak ? "If you plan to buy at Thursday's close, waiting for Sunday has lately been a little cheaper. "
            : "Sundays have lately been up, so waiting for Sunday has not been cheaper; buying at Thursday's close is fine. ") +
      "Only the last few weekends are used, as the market's mood changes fast. Over a full month the entry day makes little difference, so it doesn't change the verdicts.");
  }
  function dist() {
    const v = HZ().verdicts, total = ORDER.reduce((a, k) => a + (v[k] || 0), 0);
    const col = { Buy: "--buy-strong", Neutral: "--neutral", Sell: "--sell-strong" };
    return h("div", { class: "card", style: "padding:12px 16px;margin-bottom:16px" },
      h("div", { class: "small muted" }, `All ${total} shares today · 1-month plan until ${SELLBY()}`),
      h("div", { class: "dist" }, ORDER.filter(k => v[k]).map(k => h("span", {
        style: `flex:${v[k]};background:var(${col[k]});color:#fff`, title: `${k}: ${v[k]}` },
        v[k] / total > 0.06 ? `${k} ${v[k]}` : ""))),
      h("div", { class: "chips small" }, ORDER.filter(k => v[k]).map(k => h("span", null, badge(k), " ", v[k]))));
  }

  function pickCard(r, pos, side, extra) {
    const o = r.s;
    const lines = (side === "sell" ? o.caution : o.why).slice(0, 2);
    return h("div", { class: "pick", tabindex: 0, onclick: () => go(r.sym), onkeydown: e => e.key === "Enter" && go(r.sym) },
      patBar(r),
      h("div", { class: "top" },
        h("div", { class: "rank" }, pos, move(o)),
        h("div", { class: "name" }, h("div", null, h("span", { class: "sym" }, r.sym), " ", badge(o.verdict), " ", entryFlag(r), " ", breakFlag(r), " ", flowFlags(r)),
          h("div", { class: "meta" }, `${r.sector} · Category ${r.cat}`), h("div", null, phaseChip(o), " ", tags(r))),
        h("div", { class: "price" }, h("b", null, num(r.close)), h("span", { class: "small " + (r.chg >= 0 ? "up" : "down") }, spct(r.chg))),
        starBtn(r.sym)),
      extra || null,
      pathChart(r),
      expBlock(o, r),
      h("div", { class: "tagwhy small" }, o.tag_why),
      flowLine(r),
      planLine(r),
      h("div", { class: "nums" }, moveStat(o), confStat(o), stat("tagged for", o.tag_days >= 60 ? "60+ d" : `${o.tag_days}d`), rrStat(o)),
      lines.length ? h("ul", { class: "why" }, lines.map(t => h("li", null, t))) : null);
  }
  function miniRow(r) {
    const o = r.s;
    return h("div", { class: "mini", onclick: () => go(r.sym) },
      patBar(r, 2, false),
      h("div", null, h("span", { class: "sym" }, r.sym), " ", h("span", { class: "muted small" }, `${num(r.close)} · TP ${pct(o.hit)} / stop ${pct(o.stop_p)} · ${o.phase}`)),
      h("div", null, badge(o.verdict), " ", entryFlag(r), " ", breakFlag(r), " ", flowFlags(r)), bs(o));
  }

  // ---------- Top picks
  function pickPool(sector, phase, paidup, rr, fl) {
    return S.summary.stocks.filter(r => !NON_SHARE.has(r.sector) && (!sector || r.sector === sector) && (!phase || r.s.phase === phase)
      && (!paidup || r.paidup === paidup) && rrOk(r, rr) && flowOk(r, fl));
  }
  function pickList(side, sector, phase, paidup, rr, fl) {
    if (side !== "buy") rr = "";
    const by = side === "sell" ? "sscore" : "score";
    const pool = pickPool(sector, phase, paidup, rr, fl);
    if (side === "volume") return pool.sort((a, b) => (b.vspike ?? -1) - (a.vspike ?? -1));   // every share, biggest spike first
    pool.sort((a, b) => b.s[by] - a.s[by]);
    return pool.slice(0, 20);                     // pure ranking, no per-sector limit
  }
  function searchBox() {
    const results = h("div", { class: "results", "aria-live": "polite" });
    const render = q => {
      results.textContent = "";
      q = q.trim().toUpperCase();
      if (!q) return;
      const hits = findShares(q, 4);
      hits.length ? hits.forEach(r => results.appendChild(quickCard(r))) : results.appendChild(h("div", { class: "empty" }, `No share matches “${q}”`));
    };
    const input = h("input", { type: "search", placeholder: "Search any share, e.g. BRACBANK", autocomplete: "off", value: S.topQ || "",
      "aria-label": "Search shares", oninput: e => { S.topQ = e.target.value; render(e.target.value); } });
    if (S.topQ) render(S.topQ);
    return h("div", { class: "top-search" }, h("div", { class: "search" }, h("span", { class: "ico", "aria-hidden": "true" }, "⌕"), input), results);
  }
  function spikeTable(list) {
    const mn = x => (x == null ? "–" : "Tk " + num(x, x < 10 ? 2 : 1) + " mn");
    const box = h("div");
    const count = h("span", { class: "small muted" });
    const render = () => {
      const q = (S.volQ || "").trim().toUpperCase();
      const rows = list.filter(r => (!q || r.sym.includes(q)) && (!S.volFirst || r.vfirst));
      count.textContent = `${rows.length} of ${list.length} shares`;
      box.textContent = "";
      box.appendChild(rows.length ? h("div", { class: "tbl-wrap" }, h("table", null,
        h("thead", null, h("tr", null, ["#", "Share", "Tag", "Close", "Change", "Turnover today", "7-day avg", "Spike", "Yesterday", "Journey", "Breakout / resistance"]
          .map((c, i) => h("th", { class: [3, 4, 5, 6, 7].includes(i) ? "r" : "" }, c)))),
        h("tbody", null, rows.map(r => h("tr", { onclick: () => go(r.sym) },
          h("td", null, String(list.indexOf(r) + 1)), h("td", null, h("b", null, r.sym), h("div", { class: "small muted" }, r.sector)),
          h("td", null, badge(r.s.verdict)), h("td", { class: "r" }, num(r.close)),
          h("td", { class: "r " + (r.chg >= 0 ? "up" : "down") }, spct(r.chg)),
          h("td", { class: "r" }, r.val ? mn(r.val) : "no trades"), h("td", { class: "r muted" }, mn(r.val20)),
          h("td", { class: "r" }, h("b", null, r.vspike == null ? "–" : num(r.vspike, 1) + "×"),
            r.vfirst ? h("div", null, h("span", { class: "vfirst" }, "1st day")) : null),
          h("td", { class: "r muted" }, r.vspike_prev == null ? "–" : num(r.vspike_prev, 1) + "×"),
          h("td", { class: "small" }, r.s.phase),
          h("td", { class: "small" }, brkTags(r).some(Boolean) ? brkTags(r) : r.res ? `zone ${spct(r.res.dist)} above` : "–"))))))
        : h("div", { class: "empty" }, `No share matches “${q}”`));
    };
    const input = h("input", { type: "search", placeholder: "Search a share, e.g. BRACBANK", autocomplete: "off", value: S.volQ || "",
      "aria-label": "Search volume list", oninput: e => { S.volQ = e.target.value; render(); } });
    const firstChk = h("input", { type: "checkbox", checked: S.volFirst ? "" : null, onchange: e => { S.volFirst = e.target.checked; render(); } });
    render();
    return h("div", null,
      h("div", { class: "search", style: "margin-bottom:8px" }, h("span", { class: "ico", "aria-hidden": "true" }, "⌕"), input),
      h("div", { style: "display:flex;gap:14px;align-items:center;flex-wrap:wrap;margin-bottom:8px" },
        h("label", { class: "small" }, firstChk, " Only first-day spikes"),
        count),
      box);
  }
  // ---------- Volume-spike study: heavy volume with a 5%+ rise or fall; 1st day vs 2 days in a row, and what followed
  function spikeStudy() {
    const box = h("div", null, h("div", { class: "empty small" }, "Loading the study…"));
    const HZN = { r1: "Next session", r5: "1 week (5 sessions)", r10: "2 weeks (10)", r20: "1 month (20)" };
    const SMALL = 30;
    const draw = () => {
      const X = S.spikes, R = X.rules;
      box.textContent = "";
      if (!X.periods || !X.periods.all) { box.appendChild(h("div", { class: "note" }, "The study is being rebuilt. Please refresh after the next site update.")); return; }
      const side = S.spSide || "up", per = S.spPer || "recent", kindF = S.spKind || "all";
      const P = X.periods[per], G = P[side], B = P.base, up = side === "up";
      const mv = pct(R.move);
      const seg = (cur, v, l, key) => h("button", { class: cur === v ? "on" : "", onclick: () => { S[key] = v; draw(); } }, l);
      const cl = x => (x == null ? "" : x >= 0 ? "up" : "down");
      const md = (st, k) => st[k] && st[k].n ? st[k].med : null;
      const vsBase = (st, k) => { const a = md(st, k), b = md(B, k); return a == null || b == null ? null : a - b; };
      const pts = x => (x == null ? "–" : (x >= 0 ? "+" : "−") + Math.abs(x * 100).toFixed(1) + " pts");

      // One study card: 1st day or 2 in a row
      const card = (kind, title, sub) => {
        const st = G[kind];
        if (!st || !st.n) return h("div", { class: "card ss2-card" }, h("h3", null, title), h("div", { class: "empty small" }, "No events in this period."));
        const m20 = md(st, "r20"), w = st.win;
        const row = (k, v, cls, title) => h("tr", { style: "cursor:inherit", title }, h("td", null, k), ...v.map((x, i) => h("td", { class: "r " + (cls ? cls[i] || "" : "") }, x)));
        return h("div", { class: "card ss2-card k-" + kind },
          h("div", { class: "ss-head" }, h("h3", { style: "margin:0" }, title), h("span", { class: "small muted" }, `${st.n.toLocaleString()} events`)),
          h("div", { class: "small muted" }, sub),
          st.n < SMALL ? h("div", { class: "note small", style: "margin:8px 0 0;padding:6px 10px" }, `Only ${st.n} events: too few to rely on; read it as a hint.`) : null,
          h("div", { class: "ss2-big" },
            h("div", null, h("b", { class: cl(m20) }, spct(m20, 1)), h("span", { class: "small muted" }, "typical (median) result after 1 month")),
            h("div", null, h("b", null, pct(st.r20.up)), h("span", { class: "small muted" }, "were higher after 1 month")),
            h("div", null, h("b", { class: cl(vsBase(st, "r20")) }, pts(vsBase(st, "r20"))), h("span", { class: "small muted" }, "vs any share on any day"))),
          h("table", { class: "ss-tbl ss2-tbl" },
            h("thead", null, h("tr", null, h("th", null, "Bought next open, then…"), h("th", { class: "r" }, "Median"), h("th", { class: "r" }, "Average"),
              h("th", { class: "r" }, "Higher"), h("th", { class: "r", title: "Median of every share on every day, same period" }, "Any day"))),
            h("tbody", null,
              row("Next-morning gap", [spct(st.gap, 1), "", "", ""], [cl(st.gap)], "Next session's open vs the spike day's close (average)"),
              ["r1", "r5", "r10", "r20"].map(k => row(HZN[k], [spct(st[k].med, 1), spct(st[k].avg, 1), pct(st[k].up), spct(B[k] && B[k].med, 1)],
                [cl(st[k].med), "muted", "", "muted"])),
              h("tr", { class: "ss2-sep" }, h("td", { colspan: 5 }, `Within the next ${R.window} sessions`)),
              row("Rose to +5% at some point", [pct(w.hit5), "", "", pct(B.win.hit5)], ["up", "", "", "muted"]),
              row("Rose to +10%", [pct(w.hit10), "", "", pct(B.win.hit10)], ["up", "", "", "muted"]),
              row("Fell to −5% at some point", [pct(w.fall5), "", "", pct(B.win.fall5)], ["down", "", "", "muted"]),
              row("Fell to −10%", [pct(w.fall10), "", "", pct(B.win.fall10)], ["down", "", "", "muted"]),
              row("Highest high (average)", [spct(w.best, 1), "", "", spct(B.win.best, 1)], ["up", "", "", "muted"]),
              row("Lowest low (average)", [spct(w.worst, 1), "", "", spct(B.win.worst, 1)], ["down", "", "", "muted"]))));
      };

      // Plain-language findings, worked out from the numbers
      const say = [];
      const f = G.first, d = G.double;
      const word = x => (x == null ? "" : x > 0.005 ? "better than" : x < -0.005 ? "worse than" : "about the same as");
      if (f && f.n) say.push(h("li", null, h("b", null, "1st day: "),
        `bought at the next open, the typical share was ${spct(md(f, "r20"), 1)} a month later (${pct(f.r20.up)} higher), ` +
        `${word(vsBase(f, "r20"))} a random share on a random day (${spct(md(B, "r20"), 1)}). It opened ${spct(f.gap, 1)} on average the next morning.`));
      if (d && d.n) say.push(h("li", null, h("b", null, "2 days in a row: "),
        `the typical share was ${spct(md(d, "r20"), 1)} a month later (${pct(d.r20.up)} higher), ${word(vsBase(d, "r20"))} a random day` +
        `${md(f, "r20") != null ? `, and ${word(md(d, "r20") - md(f, "r20"))} a single 1st day` : ""}. ` +
        `It swung more: ${pct(d.win.hit10)} rose to +10% and ${pct(d.win.fall10)} fell to −10% at some point.` +
        (d.n < SMALL ? ` Only ${d.n} events, so treat this as a hint.` : "")));
      if (G.continued != null) say.push(h("li", null, h("b", null, "How often a 2nd day follows: "),
        `after a 1st day, the very next session was another ${up ? "+" : "−"}${mv} heavy-volume day ${pct(G.continued)} of the time.`));
      if (f && f.n) say.push(h("li", null, h("b", null, "Averages vs medians: "),
        `averages are pulled ${(f.r20.avg ?? 0) > (md(f, "r20") ?? 0) ? "up" : "down"} by a few big movers (often small, thinly traded shares), so the median is the fairer "typical" result.`));

      const evs = X.events.filter(e => e.side === side && (kindF === "all" || e.kind === kindF));
      const shown = evs.slice(0, S.spMore ? evs.length : 60);
      const evRow = e => h("tr", { onclick: () => go(e.symbol) },
        h("td", null, Charts.fmtDate(e.date)), h("td", null, h("b", null, e.symbol)), h("td", null, e.tag === "–" ? "–" : badge(e.tag)),
        h("td", null, h("span", { class: "sk sk-" + e.kind }, e.kind === "first" ? "1st day" : "2 in a row")),
        h("td", { class: "r " + cl(e.day_chg) }, spct(e.day_chg, 1)), h("td", { class: "r" }, num(e.spike, 1) + "×"),
        h("td", { class: "r" }, num(e.buy_price)), h("td", { class: "r " + cl(e.gap) }, spct(e.gap, 1)),
        h("td", { class: "r " + cl(e.r5) }, spct(e.r5, 1)), h("td", { class: "r " + cl(e.r20) }, spct(e.r20, 1)),
        h("td", { class: "r up" }, spct(e.best, 1)), h("td", { class: "r down" }, spct(e.worst, 1)));

      box.append(
        h("div", { class: "sstudy-intro" },
          h("p", { style: "margin:0" }, "A ", h("b", null, "spike day"),
            ` is a day when a share's turnover was ${R.spike_x}×+ its average of the previous ${R.spike_days} sessions and its price closed ${mv}+ up or down. ` +
            `Each event is bought at the next session's opening price; then we look at the close after 1, 5, 10 and 20 sessions, and the highest high and lowest low within ${R.window} sessions. ` +
            `"Any day" is the same measured for every share on every day, so you can see whether the spike adds anything. ` +
            `All prices since ${Charts.fmtDate(X.first)}, corrected for bonus shares and dividends; commission not counted.`)),
        h("div", { class: "filters", style: "margin-top:12px" },
          h("div", { class: "seg ss2-side" }, seg(side, "up", `▲ Up ${mv}+ on heavy volume`, "spSide"), seg(side, "down", `▼ Down ${mv}+ on heavy volume`, "spSide")),
          h("div", { class: "seg" }, seg(per, "recent", "Last 6 months", "spPer"), seg(per, "all", `All (since ${Charts.fmtDate(X.first)})`, "spPer"))),
        h("div", { class: "card ss2-find " + (up ? "s-up" : "s-down") },
          h("h3", { style: "margin-top:0" }, `${up ? "Up" : "Down"} ${mv}+ on heavy volume: what followed`, h("span", { class: "small muted" }, per === "recent" ? ` · since ${Charts.fmtDate(X.recent_from)}` : " · all history")),
          h("ul", { class: "why" }, say)),
        h("div", { class: "grid two", style: "margin-top:12px" },
          card("first", "Study 1 · 1st day", `The first ${up ? "rise" : "fall"} of ${mv}+ on heavy volume (the session before wasn't one).`),
          card("double", "Study 2 · 2 days in a row", `The second ${up ? "rise" : "fall"} of ${mv}+ on heavy volume in a row (counted on day 2).`)),
        h("h2", null, `Recent events · ${up ? "up" : "down"} ${mv}+`),
        h("p", { class: "sub" }, `Every event in the last 40 sessions, newest first. Results fill in as days pass ("–" = not yet); today's spikes join tomorrow, once there is a next open to buy at (see Today's spikes for them now). Click a share for its page.`),
        h("div", { class: "filters" }, h("div", { class: "seg" }, seg(kindF, "all", "All", "spKind"), seg(kindF, "first", "1st day", "spKind"), seg(kindF, "double", "2 in a row", "spKind")),
          h("span", { class: "muted small" }, `${evs.length} events`)),
        evs.length ? h("div", { class: "tbl-wrap" }, h("table", null,
          h("thead", null, h("tr", null, ["Date", "Share", "Tag", "Study", "Day move", "Volume", "Bought (next open)", "Gap", "1 week", "1 month", "Highest", "Lowest"]
            .map((c, j) => h("th", { class: j >= 4 ? "r" : "" }, c)))),
          h("tbody", null, shown.map(evRow)))) : h("div", { class: "empty" }, "No events for this choice."),
        evs.length > shown.length ? h("button", { class: "chip", style: "margin-top:8px", onclick: () => { S.spMore = true; draw(); } }, `Show all ${evs.length}`) : null,
        h("p", { class: "small muted", style: "margin-top:6px" }, "Every event since the start of the price history is in data/spike_study.csv in the repository."));
    };
    if (S.spikes) draw();
    else fetch("data/spikes.json", { cache: "no-cache" }).then(r => { if (!r.ok) throw 0; return r.json(); })
      .then(x => { S.spikes = x; draw(); })
      .catch(() => { box.textContent = ""; box.appendChild(h("div", { class: "note" }, "The study isn't available yet. It appears after the next site update.")); });
    return box;
  }
  function viewTop() {
    const s = S.summary, hz = HZ(), side = S.side, sector = S.sector, phase = S.phase || "", paidup = S.paidup || "", rr = side === "buy" ? S.rr || "" : "", fl = S.flow || "";
    const list = pickList(side, sector, phase, paidup, rr, fl);
    const phases = Object.keys(hz.phases || {}).sort((a, b) => hz.phases[b] - hz.phases[a]);
    const sectors = [...new Set(s.stocks.map(r => r.sector))].filter(x => !NON_SHARE.has(x)).sort();
    const sideBtn = (v, label) => h("button", { class: (side === v ? "on" : "") + (v === "volume" ? " seg-vol" : ""), onclick: () => { S.side = v; route(); } }, label);
    const study = side === "volume" && S.volView === "study";
    const vBtn = (v, label, cls) => h("button", { type: "button", class: "vbtn " + cls + ((S.volView || "today") === v ? " on" : ""),
      onclick: () => { S.volView = v; route(); } }, label);
    const vswitch = side === "volume" ? h("div", { class: "vswitch" }, vBtn("today", "📊 Today's spikes", "vb-today"), vBtn("study", "🔍 Spike study", "vb-study")) : null;
    const title = study ? "Volume-spike study" : `${side === "volume" ? `Volume spike: all ${list.length} shares` : `Top ${list.length} to ${side === "sell" ? "sell or avoid" : "buy"}`}${sector ? " in " + sector : ""}${phase ? " · " + phase.toLowerCase() : ""}${paidup ? " · " + paidup.toLowerCase() + " paid-up" : ""}${rr ? " · reward : risk " + { Good: "good", "Fair+": "good or fair", "Wide stop": "wide stop" }[rr] : ""}${fl ? " · " + FLOW_OPTS.find(o => o[0] === fl)[1].toLowerCase() : ""}`;
    const sub = study ? "What happened after heavy volume with a 5%+ rise, and after heavy volume with a 5%+ fall: on the 1st such day, and after 2 such days in a row."
      : side === "volume"
      ? `Every share, biggest first, by today's turnover against its own average of the previous 7 sessions (days with no trades, such as record dates, are left out). ` +
        `"1st day" marks a fresh spike: 2×+ today while yesterday was under 2×, so the move is just starting; "Yesterday" shows yesterday's spike the same way. A sudden jump in volume often means something is going on: news, accumulation, or an operator move. It is not a buy signal on its own; check the tag and the share's page.`
      : side === "sell"
      ? `Sell = more likely to hit its stop than its take-profit while not cheap, or stretched 20%+ above its usual price level without upside odds. Worst first.`
      : `Buy = take-profit first beats stop first by 15+ points, the price is below its usual level, the share is not Turning down or falling hard, a falling share shows a turn-up sign, and in a gloomy or overheated market it is doing better than the market.`;
    const showExtras = side === "buy" && !sector && !phase && !paidup && !rr && !fl;
    const wrongSide = side === "volume" ? 0 : list.filter(r => r.s.verdict !== (side === "buy" ? "Buy" : "Sell")).length;
    return h("div", null,
      moodBanner(s.mood),
      sectorFlow(),
      searchBox(),
      h("div", { class: "page-head" },
        h("div", null, h("h1", null, title), h("p", { class: "sub", style: "margin:0" }, sub))),
      h("div", { class: "filters" },
        h("div", { class: "seg", role: "tablist", "aria-label": "Buy, sell or volume spike" }, sideBtn("buy", "Buy"), sideBtn("sell", "Sell"), sideBtn("volume", "Volume spike")),
        study ? null : h("span", { style: "display:contents" },
        h("select", { "aria-label": "Sector", onchange: e => { S.sector = e.target.value; route(); } },
          h("option", { value: "" }, "All sectors"), sectors.map(x => h("option", { value: x, selected: sector === x ? "" : null }, x))),
        h("select", { "aria-label": "Journey", onchange: e => { S.phase = e.target.value; route(); } },
          h("option", { value: "" }, "Any journey"), phases.map(x => h("option", { value: x, selected: phase === x ? "" : null }, `${PHASE_ICON[x] || ""} ${x} (${hz.phases[x]})`))),
        h("select", { "aria-label": "Paid-up capital", onchange: e => { S.paidup = e.target.value; route(); } },
          h("option", { value: "" }, "Any paid-up"), PAIDUP.map(x => h("option", { value: x, selected: paidup === x ? "" : null },
            `${x} paid-up (${PAIDUP_RANGE[x]}) · ${s.stocks.filter(r => r.paidup === x && !NON_SHARE.has(r.sector)).length}`))),
        side !== "buy" ? null : (() => {
          const pool = pickPool(sector, phase, paidup, "", fl).filter(r => r.s.verdict === "Buy");
          const n = f => `${pool.filter(r => rrOk(r, f)).length} Buys`;
          return h("select", { "aria-label": "Reward : risk", onchange: e => { S.rr = e.target.value; route(); } },
            h("option", { value: "" }, `Any reward : risk (${n("")})`),
            RR_OPTS.map(([v, l]) => h("option", { value: v, selected: rr === v ? "" : null }, `${l} (${n(v)})`)));
        })(),
        (() => {
          const want = side === "sell" ? "Sell" : "Buy";
          const pool = pickPool(sector, phase, paidup, rr, "").filter(r => side === "volume" || r.s.verdict === want);
          const n = f => `${pool.filter(r => flowOk(r, f)).length}${side === "volume" ? "" : " " + want + "s"}`;
          return h("select", { "aria-label": "Smart money and retest", onchange: e => { S.flow = e.target.value; route(); } },
            h("option", { value: "" }, `Any smart money / retest (${n("")})`),
            FLOW_OPTS.map(([v, l]) => h("option", { value: v, selected: fl === v ? "" : null }, `${l} (${n(v)})`)));
        })())),
      vswitch,
      study ? null : dist(),
      side === "volume" ? null : timingTip(),
      wrongSide ? h("div", { class: "note", style: "margin-bottom:12px" },
        `${wrongSide} share(s) in this list are Neutral: there aren't ${list.length} ${side === "buy" ? "Buys" : "Sells"} with these filters, so the next best are shown.`) : null,
      study ? spikeStudy()
        : !list.length ? h("div", { class: "empty" }, "No shares match these filters.")
        : side === "volume" ? spikeTable(list)
        : h("div", { class: "picks" }, list.map((r, i) => pickCard(r, i + 1, side))),
      showExtras ? h("div", { class: "grid two", style: "margin-top:14px" },
        h("div", { class: "card" }, h("h3", null, "New in the Top 20 today"),
          hz.new_entries.length ? h("div", { class: "chips" }, hz.new_entries.map(x => h("button", { class: "chip", onclick: () => go(x) }, x)))
            : h("div", { class: "empty small" }, "No changes since yesterday")),
        h("div", { class: "card" }, h("h3", null, "Dropped out today"),
          hz.dropped.length ? h("div", { class: "chips" }, hz.dropped.map(x => h("button", { class: "chip", onclick: () => go(x) }, x)))
            : h("div", { class: "empty small" }, "No changes since yesterday"))) : null,
      null);
  }

  function viewSectors() {
    const hz = HZ();
    const secs = Object.entries(hz.sectors).sort((a, b) => b[1].avg_exp - a[1].avg_exp);
    return h("div", null,
      moodBanner(S.summary.mood),
      sectorFlow({ full: true }),
      h("h1", null, "By sector"),
      h("p", { class: "sub" }, `Top 5 to buy and top 5 to sell in every sector for the 1-month plan (until ${SELLBY()}). Sectors are ordered by their average lead (take-profit chance minus stop chance).`),
      h("div", { class: "grid two" }, secs.map(([name, v]) => h("div", { class: "card" },
        h("h3", { style: "display:flex;justify-content:space-between;gap:8px" }, h("span", null, name),
          h("span", { class: "small muted num" }, `${v.count} listed · avg lead ${(v.avg_exp * 100).toFixed(0)} pts · last 4 wks ${spct(v.ret20)}`)),
        h("div", { class: "col-title" }, "Top buy"), v.buy.map(x => miniRow(S.bySym[x])),
        h("div", { class: "col-title" }, "Top sell"), v.sell.map(x => miniRow(S.bySym[x]))))));
  }

  // ---------- All shares: instant search cards + sortable table
  const COLS = [
    ["sym", "Share", r => r.sym, r => r.sym],
    ["sector", "Sector", r => r.sector, r => r.sector],
    ["close", "Price", r => num(r.close), r => r.close, "r"],
    ["chg", "Day", r => spct(r.chg), r => r.chg, "r"],
    ["rank", "Verdict", r => badge(r.s.verdict), r => r.s.rank],
    ["lead", "Lead", r => `${(r.s.lead * 100).toFixed(0)}`, r => r.s.lead, "r"],
    ["target_dist", "Take-profit", r => spct(r.s.target_dist), r => r.s.target_dist, "r"],
    ["hit", "TP first", r => pct(r.s.hit), r => r.s.hit, "r g"],
    ["stop_p", "Stop first", r => pct(r.s.stop_p), r => r.s.stop_p, "r rd"],
    ["stop_dist", "Stop", r => spct(-r.s.stop_dist), r => r.s.stop_dist, "r"],
    ["dev2y", "vs usual level", r => spct(r.dev2y), r => r.dev2y, "r"],
    ["phase", "Journey", r => r.s.phase, r => r.s.phase],
    ["brk", "Breakout", r => !r.brk || r.brk.state === "none" ? "–" : r.brk.state === "today" ? `Today ${num(r.brk.valx, 1)}×` : "Holding",
      r => !r.brk ? 0 : r.brk.state === "today" ? 2 + (r.brk.valx || 0) / 100 : r.brk.state === "recent" ? 1 : 0, "r"],
    ["res", "To resistance", r => r.res ? `${spct(r.res.dist)} (${r.res.touches})` : "clear", r => r.res ? r.res.dist : 0.3, "r"],
    ["rr", "Reward : risk", r => { const p = rrPlan(r); return p ? h("span", null, `${num(p.rr, 1)} `,
      h("span", { class: "rr rr-" + p.rr_label.split(" ")[0].toLowerCase() }, p.rr_label)) : "–"; }, r => { const p = rrPlan(r); return p ? p.rr : null; }, "r"],
    ["conf", "Confidence", r => r.s.conf, r => r.s.conf, "r"],
    ["band", "2-yr range", r => pct(r.band), r => r.band, "r"],
    ["type", "Type", r => r.type, r => r.type],
    ["paidup_cr", "Paid-up", r => r.paidup ? `${cr(r.paidup_cr)} · ${r.paidup}` : "–", r => r.paidup_cr, "r"],
    ["float_cr", "Free float", r => r.float_pct != null ? `${num(r.float_pct, 0)}% · ${cr(r.float_cr)}` : "–", r => r.float_cr, "r"],
  ];
  // Buy / Sell rank of a share: its place among all shares with that tag, best first, in the same score order as
  // the Top picks list (score for Buy, sscore for Sell). The list is that order with no per-sector limit, so a
  // share's rank is its place on the list (the list shows the first 20).
  function sideRank(r) {
    const v = r.s.verdict, side = v === "Buy" ? "buy" : v === "Sell" ? "sell" : null;
    if (!side || NON_SHARE.has(r.sector)) return null;
    const c = S.rankCache && S.rankCache.of === S.summary ? S.rankCache : (S.rankCache = { of: S.summary });
    if (!c[side]) {
      const by = side === "sell" ? "sscore" : "score";
      const all = S.summary.stocks.filter(x => x.s.verdict === v && !NON_SHARE.has(x.sector)).sort((a, b) => b.s[by] - a.s[by]);
      c[side] = { all: new Map(all.map((x, i) => [x.sym, i + 1])), n: all.length };
    }
    const k = c[side], pos = k.all.get(r.sym);
    return pos ? { side, v, pos, n: k.n } : null;
  }
  function rankChip(r) {
    const k = sideRank(r);
    if (!k) return null;
    return h("span", { class: "rankchip rc-" + k.side, title: `${k.v} rank ${k.pos} of the ${k.n} shares tagged ${k.v} today, best first; the same number as on the Top ${k.side} list` + (k.pos > 20 ? " (which shows the first 20)" : "") },
      `${k.v} #${k.pos}`, h("small", null, ` of ${k.n}`));
  }
  function quickCard(r) {
    const o = r.s;
    return h("div", { class: "qcard", onclick: () => go(r.sym) },
      patBar(r),
      h("div", { class: "head" }, h("div", null, h("b", { style: "font-size:16px" }, r.sym), " ", badge(o.verdict), " ", entryFlag(r), " ", rankChip(r), " ", breakFlag(r), " ", flowFlags(r), " ",
        h("span", { class: "muted small" }, `${r.sector} · Cat ${r.cat}`)),
        h("div", { class: "num", style: "display:flex;align-items:center;gap:8px" }, h("b", null, num(r.close)), h("span", { class: "small " + (r.chg >= 0 ? "up" : "down") }, spct(r.chg)), starBtn(r.sym))),
      h("div", { class: "qgrid" },
        h("div", null, bs(o),
          h("div", { class: "mv" }, h("b", null, `TP ${spct(o.target_dist)} ${pct(o.hit)} · stop ${pct(o.stop_p)}`), ` · ${spct(r.dev2y)} vs usual level`,
            ` · ${o.phase} · Confidence ${o.conf}`),
          h("div", { class: "tagwhy small" }, o.tag_why), flowLine(r), srText(r), planLine(r)),
        pathChart(r)));
  }
  function viewAll() {
    const s = S.summary, f = S.filters;
    const results = h("div", { class: "results", "aria-live": "polite" });
    const box = h("div", { class: "tbl-wrap" });
    const count = h("span", { class: "muted small" });
    const opts = key => key === "paidup" ? PAIDUP : [...new Set(s.stocks.map(r => r[key]))].sort();
    const sel = (key, label) => h("select", { onchange: e => { f[key] = e.target.value; render(); } },
      h("option", { value: "" }, "All " + label), opts(key).map(v => h("option", { value: v, selected: f[key] === v ? "" : null }, v)));
    function render() {
      const q = S.q.trim().toUpperCase();
      results.textContent = "";
      if (q) {
        const hits = findShares(q, 6);
        hits.length ? hits.forEach(r => results.appendChild(quickCard(r)))
          : results.appendChild(h("div", { class: "empty" }, `No share matches “${S.q}”`));
      }
      const col = COLS.find(c => c[0] === S.sort.key) || COLS[4];
      const rows = s.stocks.filter(r => (!q || r.sym.includes(q)) && ["sector", "type", "cat", "paidup"].every(k => !f[k] || r[k] === f[k]) && rrOk(r, f.rr) && flowOk(r, f.flow))
        .sort((a, b) => {
          const x = col[3](a), y = col[3](b);
          if (x == null) return 1; if (y == null) return -1;
          return (x > y ? 1 : x < y ? -1 : 0) * S.sort.dir;
        });
      count.textContent = `${rows.length} of ${s.stocks.length} shares`;
      const table = h("table", null,
        h("thead", null, h("tr", null, COLS.map(([k, label, , , cls]) => h("th", {
          class: [cls, S.sort.key === k ? "sorted" : ""].join(" "),
          onclick: () => { S.sort = { key: k, dir: S.sort.key === k ? -S.sort.dir : (cls && cls.startsWith("r") ? -1 : 1) }; render(); },
        }, label + (S.sort.key === k ? (S.sort.dir > 0 ? " ↑" : " ↓") : ""))))),
        h("tbody", null, rows.map(r => h("tr", { onclick: () => go(r.sym) }, COLS.map(([, , fn, , cls]) => h("td", { class: cls }, fn(r)))))));
      box.textContent = ""; box.appendChild(table);
    }
    const input = h("input", { type: "search", placeholder: "Type a share name, e.g. BRACBANK", value: S.q, autocomplete: "off",
      "aria-label": "Search shares", oninput: e => { S.q = e.target.value; render(); } });
    render();
    setTimeout(() => input.focus(), 0);
    return h("div", null,
      h("h1", null, "All shares"),
      h("p", { class: "sub" }, "Start typing to see a share's 1-month verdict instantly. Every listed instrument is here; click any row for the full picture."),
      h("div", { class: "search" }, h("span", { class: "ico", "aria-hidden": "true" }, "⌕"), input),
      results,
      h("div", { class: "filters" }, sel("sector", "sectors"), sel("type", "types"), sel("cat", "categories"), sel("paidup", "paid-up sizes"),
        h("select", { "aria-label": "Reward : risk", onchange: e => { f.rr = e.target.value; render(); } },
          h("option", { value: "" }, "Any reward : risk"),
          RR_OPTS.map(([v, l]) => h("option", { value: v, selected: f.rr === v ? "" : null }, `${l} (${s.stocks.filter(r => rrOk(r, v)).length})`))),
        h("select", { "aria-label": "Smart money and retest", onchange: e => { f.flow = e.target.value; render(); } },
          h("option", { value: "" }, "Any smart money / retest"),
          FLOW_OPTS.map(([v, l]) => h("option", { value: v, selected: f.flow === v ? "" : null }, `${l} (${s.stocks.filter(r => flowOk(r, v)).length})`))), count),
      box);
  }

  // ---------- Track record
  function tile(label, value, note, cls) {
    return h("div", { class: "card tile" }, h("div", { class: "t-label" }, label),
      h("div", { class: "t-value " + (cls || "") }, value), note ? h("div", { class: "t-note" }, note) : null);
  }
  const DAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday"];
  const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  function viewTrack() {
    const t = S.track.short, s = t.summary, x = t.extra;
    const chart = h("div");
    const vsIdx = s.top20_total - s.market_total, vsAll = s.top20_total - s.all_total;
    const out = h("div", null,
      h("h1", null, "Track record"),
      h("p", { class: "sub" }, `Every month the Top 20 is bought in equal amounts and each share is sold at its own take-profit (+5% or more) or its own stop-loss (whichever comes first: the day's high reaching the take-profit, or a close at the stop) or after 20 trading days. Commission is not counted. All shares and the Sell list are traded the same way. ` +
        `The model is retrained monthly on data available at the time, so these ${s.periods} periods (${Charts.fmtDate(s.start)} – ${Charts.fmtDate(s.end)}) are results it never saw while learning.`),
      h("div", { class: "grid tiles" },
        tile("Top 20 portfolio", spct(s.top20_total), "compounded", s.top20_total >= 0 ? "up" : "down"),
        tile("Market index", spct(s.market_total), "cap-weighted"),
        tile("All shares, same plan", spct(s.all_total), "buy everything"),
        tile("Months beating the index", pct(s.beat_market), `${s.periods} one-month periods`),
        tile("Picks that hit take-profit", pct(s.avg_target_rate), "average per month"),
        tile("Picks stopped out", pct(s.avg_stop_rate), `Sell list: ${pct(s.avg_sell_stop)}`)),
      h("h2", null, "Growth of Tk 100"),
      h("div", { class: "legend" },
        h("span", null, h("i", { style: `background:${css("--s1")}` }), "Top 20"),
        h("span", null, h("i", { style: `background:${css("--s2")}` }), "Market index"),
        h("span", null, h("i", { style: `background:${css("--s3")}` }), "All shares"),
        h("span", null, h("i", { style: `background:${css("--s4")}` }), "Sell list")),
      h("div", { class: "card" }, chart),
      h("div", { class: "note", style: "margin-top:12px" },
        `Reading this honestly: the Top 20 ${vsIdx >= 0 ? "beat" : "trailed"} the market index by ${Math.abs(vsIdx * 100).toFixed(1)} points and ` +
        `${vsAll >= 0 ? "beat" : "trailed"} an equal-weight basket of every share by ${Math.abs(vsAll * 100).toFixed(1)} points. ` +
        `Only ${s.periods} months could be tested, so this curve is noisy; the table below uses every unseen day and is the fairer test. ` +
        "Treat the scores as odds, not certainties: the edge is real but thin."),
      h("h2", null, "Does a bigger edge really win more often?"),
      h("p", { class: "sub" }, "Every unseen day, shares split into 10 equal groups by lead (chance of the take-profit first minus chance of the stop first), against what really happened with the plan (own take-profit / own stop / 1 month)."),
      h("div", { class: "tbl-wrap" }, h("table", null,
        h("thead", null, h("tr", null, ["Group", "Cases", "Avg lead", "TP first", "Stop first", "Avg trade"]
          .map((c, i) => h("th", { class: i ? "r" : "" }, c)))),
        h("tbody", null, (x.deciles || []).map(g => h("tr", { style: "cursor:default" },
          h("td", null, g.group === 10 ? "10 (best, ≈ Buy)" : g.group === 1 ? "1 (worst, Sell)" : String(g.group)), h("td", { class: "r" }, g.n.toLocaleString()),
          h("td", { class: "r" }, `${(g.edge * 100).toFixed(0)} pts`), h("td", { class: "r g" }, pct(g.target)), h("td", { class: "r rd" }, pct(g.stop)),
          h("td", { class: "r " + (g.gross >= 0 ? "up" : "down") }, spct(g.gross, 2))))))),
      h("h2", null, "Does a bigger lead come true?"),
      h("p", { class: "sub" }, "Unseen predictions at the monthly buy dates, grouped by lead, against the real trade result."),
      h("div", { class: "tbl-wrap" }, h("table", null,
        h("thead", null, h("tr", null, ["Lead", "Cases", "Avg lead", "Actual avg", "Actual median", "Gained 5%+", "Lost 5%+"]
          .map((c, i) => h("th", { class: i ? "r" : "" }, c)))),
        h("tbody", null, t.calibration.map(c => h("tr", { style: "cursor:default" }, h("td", null, c.bucket), h("td", { class: "r" }, (c.n || 0).toLocaleString()),
          h("td", { class: "r" }, `${(c.predicted * 100).toFixed(0)} pts`), h("td", { class: "r" }, spct(c.avg_return)), h("td", { class: "r" }, spct(c.median_return)),
          h("td", { class: "r g" }, pct(c.rose)), h("td", { class: "r rd" }, pct(c.fell))))))),
      h("h2", null, "Does each verdict come true?"),
      h("p", { class: "sub" }, "Every unseen day and share, grouped by the verdict it had, against what happened with the plan (own take-profit / own stop / 1 month)."),
      h("div", { class: "tbl-wrap" }, h("table", null,
        h("thead", null, h("tr", null, ["Verdict", "Share of cases", "TP first", "Stop first", "Neither", "Avg trade"]
          .map((c, i) => h("th", { class: i ? "r" : "" }, c)))),
        h("tbody", null, x.verdict_check.map(v => h("tr", { style: "cursor:default" }, h("td", null, badge(v.verdict)),
          h("td", { class: "r" }, pct(v.share)), h("td", { class: "r g" }, pct(v.target)), h("td", { class: "r rd" }, pct(v.stop)),
          h("td", { class: "r" }, pct(v.neither)), h("td", { class: "r " + (v.gross >= 0 ? "up" : "down") }, spct(v.gross, 2))))))),
      h("p", { class: "small muted", style: "margin-top:6px" }, `For comparison, a random share reaches its take-profit first ${pct(x.base_target)} of the time and its stop first ${pct(x.base_stop)}.`),
      h("h2", null, "Calendar patterns in the data"),
      h("div", { class: "grid two" },
        h("div", { class: "card" }, h("h3", null, "1-month return of the average share, by month"),
          h("div", { class: "kv" }, MONTHS.flatMap((mn, i) => {
            const v = x.month_raw[String(i + 1).padStart(2, "0")];
            return [h("div", null, mn), h("div", { class: v == null ? "" : v >= x.base ? "up" : "down" }, v == null ? "–" : spct(v))];
          })), h("div", { class: "small muted", style: "margin-top:6px" }, `Normal: ${spct(x.base)}. Only two years of history, so each month rests on one or two samples.`)),
        h("div", { class: "card" }, h("h3", null, "By weekday"),
          h("div", { class: "kv" }, [h("div", { class: "muted" }, "Day"), h("div", { class: "muted" }, "Same day · next month")].concat(
            DAYS.flatMap(d => [h("div", null, d), h("div", null, `${spct(x.thursday.same_day[d], 2)} · ${spct(x.weekday_raw[d])}`)]))),
          h("div", { class: "small muted", style: "margin-top:6px" }, "Same day = average share's move that session. Next month = average share's return over the 20 sessions after buying that day."))),
      h("h2", null, "Latest periods"),
      h("div", { class: "tbl-wrap" }, h("table", null,
        h("thead", null, h("tr", null, ["Start", "Top 20", "Index", "All shares", "Picks at TP", "Picks"].map((c, i) => h("th", { class: i && i < 5 ? "r" : "" }, c)))),
        h("tbody", null, t.periods.slice(-12).reverse().map(w => h("tr", { style: "cursor:default" }, h("td", null, Charts.fmtDate(w.date)),
          h("td", { class: "r " + (w.top20 >= 0 ? "up" : "down") }, spct(w.top20)), h("td", { class: "r" }, spct(w.market)),
          h("td", { class: "r" }, spct(w.all)), h("td", { class: "r" }, pct(w.target)),
          h("td", { class: "small muted", style: "white-space:normal;min-width:320px" }, w.picks.join(", "))))))));
    requestAnimationFrame(() => {
      Charts.line(chart, {
        dates: t.periods.map(w => w.date), height: 280, label: "Track record", endLabels: true, yFormat: v => Math.round(v),
        series: [
          { name: "Top 20", values: t.curve.top20, color: css("--s1") }, { name: "Index", values: t.curve.market, color: css("--s2") },
          { name: "All shares", values: t.curve.all_stocks, color: css("--s3") }, { name: "Sell list", values: t.curve.sell20, color: css("--s4") },
        ].map(v => ({ ...v, fmt: n => n.toFixed(1) })),
      });
    });
    return out;
  }

  // ---------- Live record of the top 5 Buys each day: old order (lead) vs new order (trained on what past Buys made)
  function topPicksLive(L) {
    const T = L.top_picks, C = L.pick_check;
    if (!T || !T.old || !T.old.all) return null;
    const st = (s, k) => (s && s.n ? k(s) : "–");
    const cells = (s, open) => [h("td", { class: "r" }, (s ? s.n : 0).toLocaleString()), h("td", { class: "r g" }, st(s, s => pct(s.target))),
      h("td", { class: "r rd" }, st(s, s => pct(s.stop))), h("td", { class: "r" }, st(s, s => num(s.days, 1))),
      h("td", { class: "r " + (s && s.n ? (s.net >= 0 ? "up" : "down") : "") }, st(s, s => spct(s.net, 2))), h("td", { class: "r" }, open == null ? "" : String(open))];
    const SRC = [["all", "Every day"], ["reconstructed", "Reconstructed"], ["backfilled", "Backfilled"], ["live", "Live"]];
    const SRC_TXT = { reconstructed: "rebuilt from the walk-forward odds and model", backfilled: "old = what the site showed, new = scored as it stood that day", live: "both saved by the site that day" };
    const OUTC = { "Take-profit": "up", Stop: "down", "Sell-by": "" };
    const chip = p => h("span", { class: "small " + (p.status === "closed" ? OUTC[p.outcome] : "muted"), style: "margin-right:8px;white-space:nowrap",
      title: p.status === "closed" ? `${p.outcome} ${spct(p.result, 1)}` : `open, ${spct(p.now, 1)} so far` },
      p.symbol + (p.status === "closed" ? (p.outcome === "Take-profit" ? " ✓" : p.outcome === "Stop" ? " ✗" : " ·") : ""));
    const total = ps => {                         // the day's picks, same money in each: average result (open ones at their latest close)
      const v = ps.map(p => p.status === "closed" ? p.result : p.now).filter(x => x != null);
      if (!v.length) return h("td", { class: "r muted" }, "–");
      const t = v.reduce((a, b) => a + b, 0) / v.length, open = ps.filter(p => p.status !== "closed").length;
      return h("td", { class: "r", style: "white-space:nowrap" }, h("b", { class: t >= 0 ? "up" : "down" }, spct(t, 2)),
        open ? h("div", { class: "small muted" }, open === ps.length ? "open" : `${open} open`) : null);
    };
    const live = T.start ? Charts.fmtDate(T.start) : "–";
    const rows = SRC.filter(([k]) => T.new[k] && T.new[k].days).flatMap(([k, name]) => ["new", "old"].map(o =>
      h("tr", { style: "cursor:default" + (k === "all" ? ";font-weight:600" : "") },
        h("td", null, `${o === "new" ? "New" : "Old"} order · ${name}`, h("span", { class: "small muted" }, ` (${T[o][k].days} day${T[o][k].days === 1 ? "" : "s"}${SRC_TXT[k] ? ", " + SRC_TXT[k] : ""})`)),
        ...cells(T[o][k].finished, T[o][k].open))));
    const better = (a, b) => a && b && a.n && b.n ? (a.net > b.net ? "up" : "") : "";
    const [shown, setShown] = [S.tpDays || 30, n => { S.tpDays = n; route(); }];
    return h("div", null,
      h("h2", null, `Top ${T.n} Buys each day: old order vs new order`),
      h("p", { class: "sub" }, "The Buy list is ordered by lead (the old order). The new order, from a model trained on how much past Buys really made (retrained every month on finished trades only), is not shown on the pick pages but is saved every day and compared here. " +
        `Both orders' top ${T.n} are scored with the same rules on the same days, from ${Charts.fmtDate(T.first)} (the first day the model had enough finished trades to learn from). ` +
        `Both orders are saved live from ${live}. Days before that are filled in without using anything from later: from ${Charts.fmtDate(L.first_signal)} the site saved its calls, so the old order is what it really showed ` +
        "and the new order is those saved calls scored by the model as it stood that day (backfilled); before that, both orders are rebuilt from the walk-forward odds and model (reconstructed). " +
        "Every trade is held at least 2 sessions (shares bought can't be sold before the 3rd session), then sold at the take-profit, the stop or the sell-by date."),
      h("div", { class: "tbl-wrap" }, h("table", null,
        h("thead", null, h("tr", null, ["Top " + T.n, "Finished", "TP first", "Stop first", "Avg days", "Avg result", "Open"].map((c, i) => h("th", { class: i ? "r" : "" }, c)))),
        h("tbody", null, rows))),
      C && C.new ? h("p", { class: "small muted", style: "margin-top:6px" }, `Walk-forward backtest over every unseen day (${Charts.fmtDate(C.first)} – ${Charts.fmtDate(C.last)}, ${C.days} days): new order ${pct(C.new.target)} take-profit / ${pct(C.new.stop)} stop / ${spct(C.new.gross, 2)} a trade; old order ${pct(C.old.target)} / ${pct(C.old.stop)} / ${spct(C.old.gross, 2)}. ` +
        "Finished includes recent trades that already hit a level, which lean to the quick movers.") : null,
      T.months && T.months.length ? h("div", null,
        h("h3", null, "Month by month (finished trades, by the month they were bought)"),
        h("div", { class: "tbl-wrap" }, h("table", null,
          h("thead", null, h("tr", null, ["Month", "Days", "New: TP / stop", "New avg", "Old: TP / stop", "Old avg"].map((c, i) => h("th", { class: i ? "r" : "" }, c)))),
          h("tbody", null, T.months.map(r => h("tr", { style: "cursor:default" }, h("td", null, r.month), h("td", { class: "r" }, String(r.days)),
            h("td", { class: "r small" }, `${pct(r.new.target)} / ${pct(r.new.stop)}`), h("td", { class: "r " + (r.new.net >= 0 ? "up" : "down") }, spct(r.new.net, 2)),
            h("td", { class: "r small" }, `${pct(r.old.target)} / ${pct(r.old.stop)}`), h("td", { class: "r " + (r.old.net >= 0 ? "up" : "down") }, spct(r.old.net, 2)))))))) : null,
      T.days.length ? h("div", null,
        h("h3", null, "Day by day"),
        h("div", { class: "tbl-wrap" }, h("table", null,
          h("thead", null, h("tr", null, ["Date", "New order top " + T.n, "New total", "Old order top " + T.n, "Old total"].map((c, i) => h("th", { class: i === 2 || i === 4 ? "r" : "" }, c)))),
          h("tbody", null, T.days.slice(0, shown).map(d => h("tr", { style: "cursor:default" }, h("td", { style: "white-space:nowrap" }, Charts.fmtDate(d.date),
              d.source === "live" ? null : h("div", { class: "small muted" }, d.source)),
            h("td", null, d.new.length ? d.new.map(chip) : h("span", { class: "small muted" }, "–")),
            total(d.new),
            h("td", null, d.old.map(chip)), total(d.old)))))),
        h("p", { class: "small muted" }, "✓ take-profit, ✗ stop, · sold at sell-by, grey = still open. " +
          "Total = profit or loss of the day's picks with the same amount in each (their average result); open picks count at their latest close, marked \"open\". ",
          shown < T.days.length ? h("button", { class: "chip", onclick: () => setShown(T.days.length) }, `Show all ${T.days.length} days`) : null)) : null);
  }

  // ---------- Live record: every saved call scored once its month is over
  async function viewLive() {
    if (!S.live) {
      const res = await fetch("data/scorecard.json", { cache: "no-cache" });
      if (!res.ok) return h("div", { class: "note" }, "The live record isn't available yet. It appears after the next site update.");
      S.live = await res.json();
    }
    const L = S.live, bt = Object.fromEntries((L.backtest || []).map(v => [v.verdict, v]));
    const OUT = { "Take-profit": ["Take-profit", "up"], Stop: ["Stop-loss", "down"], "Sell-by": ["Sold at sell-by", ""] };
    const st = (s, k) => (s && s.n ? k(s) : "–");
    const outcome = r => r.status !== "closed" ? h("span", { class: "muted" }, "Open") :
      h("span", { class: OUT[r.outcome][1] }, OUT[r.outcome][0]);
    const tagRow = (v, s, label) => h("tr", { style: "cursor:default" }, h("td", null, badge(v.verdict), label ? h("span", { class: "small muted" }, " " + label) : null),
      h("td", { class: "r" }, s.n.toLocaleString()), h("td", { class: "r g" }, st(s, s => pct(s.target))), h("td", { class: "r rd" }, st(s, s => pct(s.stop))),
      h("td", { class: "r" }, st(s, s => pct(s.neither))), h("td", { class: "r" }, st(s, s => num(s.days, 1))),
      h("td", { class: "r " + (s.n ? (s.net >= 0 ? "up" : "down") : "") }, st(s, s => spct(s.net, 2))),
      h("td", { class: "r small muted" }, bt[v.verdict] ? `${pct(bt[v.verdict].target)} / ${pct(bt[v.verdict].stop)} / ${spct(bt[v.verdict].net, 2)}` : "–"));
    return h("div", null,
      h("h1", null, "Live record"),
      h("p", { class: "sub" }, `Every call the site has made since ${Charts.fmtDate(L.first_signal)}, saved the day it was made and never changed, then scored by what really happened: ` +
        "bought at that day's close, sold on the first day the high reached the take-profit, on the first close at or below the stop, or at the close on the sell-by date. " +
        "These are the backtest's rules, so the two can be compared. Commission is not counted."),
      h("div", { class: "grid tiles" },
        tile("Calls saved", L.calls.toLocaleString(), "every share, every session"),
        tile("Finished", L.finished.toLocaleString(), "hit a level or reached sell-by"),
        tile("Still open", L.open.toLocaleString(), L.next_close ? `next sell-by ${Charts.fmtDate(L.next_close)}` : ""),
        tile("Buy calls finished", (L.by_tag[0].first.n || 0).toLocaleString(), "counted on their first day as Buy")),
      L.basis === "settled" ? null : h("div", { class: "note", style: "margin-top:12px" },
        h("b", null, "Too early to judge. "), `No day's calls have completed their month yet (the first sell-by is ${Charts.fmtDate(L.next_close)}). ` +
        "The tables below show only the calls that already hit their take-profit or stop, which are the quick movers, so they will look much better or worse than the final result. " +
        "From the first sell-by date on, the totals count only days whose whole month is over."),
      h("h2", null, "How each tag is doing" + (L.basis === "settled" ? ` (${L.settled_days} completed day${L.settled_days === 1 ? "" : "s"})` : " (early finishes only)")),
      h("p", { class: "sub" }, "\"First day\" counts a share once when it gets a tag (a share that stays Buy for 10 sessions is one trade, not 10); \"every day\" counts every session's call. The last column is what the backtest promised on unseen days: take-profit first / stop first / average result."),
      h("div", { class: "tbl-wrap" }, h("table", null,
        h("thead", null, h("tr", null, ["Tag", "Finished", "TP first", "Stop first", "Neither", "Avg days", "Avg result", "Backtest"]
          .map((c, i) => h("th", { class: i ? "r" : "" }, c)))),
        h("tbody", null, L.by_tag.flatMap(v => [tagRow(v, v.first, "first day"), tagRow(v, v.all, "every day")])))),
      topPicksLive(L),
      h("h2", null, "Do the odds come true?"),
      h("p", { class: "sub" }, "Finished calls grouped by their chance of reaching the take-profit first. If the odds are right, the actual rate should be close to the predicted one."),
      L.odds.length ? h("div", { class: "tbl-wrap" }, h("table", null,
        h("thead", null, h("tr", null, ["Chance given", "Calls", "Predicted", "Actually hit TP", "Hit stop"].map((c, i) => h("th", { class: i ? "r" : "" }, c)))),
        h("tbody", null, L.odds.map(o => h("tr", { style: "cursor:default" }, h("td", null, o.bucket), h("td", { class: "r" }, o.n.toLocaleString()),
          h("td", { class: "r" }, pct(o.predicted)), h("td", { class: "r g" }, pct(o.actual)), h("td", { class: "r rd" }, pct(o.stop)))))))
        : h("p", { class: "small muted" }, "Appears once calls start finishing."),
      h("h2", null, "Buy calls, one by one"),
      h("p", { class: "sub" }, "Each share on the first day it was tagged Buy, newest first. Click a row for the share's page."),
      h("div", { class: "tbl-wrap" }, h("table", null,
        h("thead", null, h("tr", null, ["Date", "Share", "Chance", "Bought", "Take-profit", "Stop", "Sell by", "Outcome", "Exit", "Days", "Result", "Still needs"]
          .map((c, i) => h("th", { class: i > 1 && i !== 6 && i !== 7 && i !== 8 ? "r" : "" }, c)))),
        h("tbody", null, L.buys.map(r => h("tr", { onclick: () => go(r.symbol) },
          h("td", null, Charts.fmtDate(r.date)), h("td", null, h("b", null, r.symbol)), h("td", { class: "r" }, pct(r.hit)),
          h("td", { class: "r" }, num(r.price)), h("td", { class: "r g" }, num(r.take_profit)), h("td", { class: "r rd" }, num(r.stop)),
          h("td", null, Charts.fmtDate(r.sell_by)), h("td", null, outcome(r)), h("td", null, r.exit_date ? Charts.fmtDate(r.exit_date) : "–"),
          h("td", { class: "r" }, r.days == null ? "–" : String(r.days)),
          r.status === "closed" ? h("td", { class: "r " + (r.net >= 0 ? "up" : "down") }, spct(r.net, 1))
            : h("td", { class: "r muted", title: "Move so far" }, r.now == null ? "–" : spct(r.now, 1) + " so far"),
          h("td", { class: "r small muted" }, r.status === "closed" || r.to_tp == null ? "" : spct(r.to_tp, 1) + " to TP")))))),
      h("p", { class: "small muted", style: "margin-top:6px" }, "Bought at the close of the signal day, as in the backtest; buying at the next session can be a little better or worse. " +
        "Prices are corrected for bonus shares and dividends, so a record-date drop is not counted as a stop. The full list of every call is in data/scorecard.csv in the repository."));
  }

  // ---------- Top-3 portfolio: what if the top 3 picks were bought every day and sold at the month's best price
  const PSETS_ALL = [["top1", "Top 1", "--s4"], ["top3", "Top 3", "--s1"], ["top5", "Top 5", "--s2"], ["top10", "Top 10", "--s3"]];
  const PCFG = {
    portfolio: { file: "data/portfolio.json", cache: "port", hash: "portfolio", setKey: "pset", title: "Portfolio", chart: "Portfolio profit",
      intro: "What if you bought the site's top picks every day and sold each one at its best price within the next month? Pick a portfolio size:",
      liveNote: "The Live record page shows the same picks traded with their take-profit and stop.", csv: "data/portfolio.csv" },
    bottom: { file: "data/bottom.json", cache: "bot", hash: "bport", setKey: "bset", title: "Bottom portfolio", chart: "Bottom portfolio profit",
      intro: "What if you bought the top of the Bottom picks list every day and followed its 3-month plan: sell at +25% when it gets there, otherwise sell after 3 months, no stop-loss? Pick a portfolio size:",
      liveNote: "The Bottom picks page shows today's list and how it is chosen.", csv: "data/bottom_portfolio.csv",
      plan3: true },
  };
  async function viewPortfolio(arg, cfg = PCFG.portfolio) {
    if (!S[cfg.cache]) {
      const res = await fetch(cfg.file, { cache: "no-cache" });
      if (!res.ok) return h("div", { class: "note" }, `The ${cfg.title.toLowerCase()} isn't available yet. It appears after the next site update.`);
      S[cfg.cache] = await res.json();
    }
    const DATA = S[cfg.cache];
    if (!DATA.sets) return h("div", { class: "note" }, `The ${cfg.title.toLowerCase()} is being rebuilt. Please refresh in a few minutes.`);
    const PSETS = PSETS_ALL.filter(x => DATA.sets[x[0]]);   // only sets this build has
    const key = PSETS.some(x => x[0] === arg) ? arg : (S[cfg.setKey] || "top3");
    S[cfg.setKey] = key;
    const [, label, colorVar] = PSETS.find(x => x[0] === key);
    const n = +key.slice(3);
    const SRC = DATA.sets;
    const P = SRC[key], T = P.totals;
    const bdt = x => (x == null ? "–" : "Tk " + Math.round(x).toLocaleString("en-IN"));
    const sbdt = x => (x == null ? "–" : (x > 0 ? "+" : x < 0 ? "−" : "") + "Tk " + Math.abs(Math.round(x)).toLocaleString("en-IN"));
    const cls = x => (x == null ? "" : x >= 0 ? "up" : "down");
    const segBtns = h("div", { class: "pseg", role: "tablist", "aria-label": "Portfolio size" },
      PSETS.map(([k, l, c]) => h("a", { href: `#${cfg.hash}/` + k, role: "tab", "aria-selected": String(k === key), class: k === key ? "on" : "",
        style: `--pc:var(${c})` }, l)));
    const compare = h("div", { class: "tbl-wrap" }, h("table", null,
      h("thead", null, h("tr", null, ["Portfolio", "Split of Tk 1,00,000", "Lots", "Profit", "Return", "In profit", "Cash needed", "Return on cash"]
        .map((c, i) => h("th", { class: i > 1 ? "r" : "" }, c)))),
      h("tbody", null, PSETS.map(([k, l, c]) => {
        const t = SRC[k].totals, am = Object.values(SRC[k].amounts);
        const split = am.length === 1 ? "all on pick #1" : new Set(am).size === 1 ? `${bdt(am[0])} each` : am.map(a => Math.round(a / 1000) + "k").join(" / ");
        return h("tr", { class: k === key ? "pcur" : "", style: `--pc:var(${c})`, onclick: () => { location.hash = `#${cfg.hash}/` + k; } },
          h("td", null, h("span", { class: "pdot" }), h("b", null, l)), h("td", { class: "small" }, split),
          h("td", { class: "r" }, String(t.lots || 0)), h("td", { class: "r " + cls(t.profit) }, sbdt(t.profit)),
          h("td", { class: "r " + cls(t.ret) }, spct(t.ret, 1)), h("td", { class: "r" }, t.lots ? `${t.wins} of ${t.lots}` : "–"),
          h("td", { class: "r" }, bdt(t.peak_cash)), h("td", { class: "r " + cls(t.peak_ret) }, spct(t.peak_ret, 1)));
      }))));
    const src = DATA.source_days;
    const head = [h("h1", null, cfg.title),
      h("p", { class: "sub" }, cfg.intro),
      segBtns];
    if (!P.days.length) return h("div", { class: "pview", style: `--pc:var(${colorVar})` }, head, h("div", { class: "note" }, "No saved picks yet."));
    const am = Object.values(P.amounts);
    const amts = n === 1 ? `all of it on pick #1` : new Set(am).size === 1 ? `${bdt(am[0])} for each of the top ${n}` : `${am.map(a => bdt(a)).join(" / ")} for picks ${am.map((_, i) => "#" + (i + 1)).join(" / ")}`;
    const chart = h("div");
    const lotRow = r => h("tr", { onclick: () => go(r.symbol) },
      h("td", null, "#" + r.rank), h("td", null, h("b", null, r.symbol), " ", badge(r.verdict)),
      h("td", { class: "r" }, r.qty.toLocaleString("en-IN")), h("td", { class: "r" }, num(r.buy_price)), h("td", { class: "r" }, bdt(r.invested)),
      h("td", null, Charts.fmtDate(r.best_date) + (cfg.plan3 ? (r.exit === "target" ? " (target)" : r.exit === "open" ? " (still held)" : " (3 months)") : r.status === "open" ? " (15-day)" : "")), h("td", { class: "r g" }, num(r.sell_price)),
      h("td", { class: "r" }, String(r.days_held)), h("td", { class: "r" }, bdt(r.proceeds)),
      h("td", { class: "r " + cls(r.profit) }, sbdt(r.profit)), h("td", { class: "r " + cls(r.ret) }, spct(r.ret, 1)));
    const dayCard = (d, open) => h("details", { class: "card pday", open: open || null },
      h("summary", null,
        h("span", { class: "pd-date" }, Charts.fmtDate(d.date)),
        h("span", { class: "pd-syms" }, d.lots.map(l => l.symbol).join(" · ")),
        h("span", { class: "pd-inv small muted" }, bdt(d.invested)),
        h("span", { class: "pd-pl" }, d.status === "open" ? h("span", { class: "small muted" }, cfg.plan3 ? "Open · valued at today's close " : "Open · 15-day best ") : null,
          h("span", { class: cls(d.profit) }, `${sbdt(d.profit)} (${spct(d.ret, 1)})`))),
      h("div", { class: "tbl-wrap" }, h("table", null,
        h("thead", null, h("tr", null, ["Pick", "Share", "Shares", "Bought at", "Invested", cfg.plan3 ? "Sold / valued" : "Best day", cfg.plan3 ? "Price" : "Best price", "Days", "Sold for", "Profit", "Return"]
          .map((c, i) => h("th", { class: [2, 3, 4, 6, 7, 8, 9, 10].includes(i) ? "r" : "" }, c)))),
        h("tbody", null, d.lots.map(lotRow)))),
      d.status === "open" && cfg.plan3 ? h("p", { class: "small muted", style: "margin:6px 0 0" },
        `Some lots are still held (3 months run to ${Charts.fmtDate(d.lots[0].sell_by)}); they are valued at today's close.`) :
      d.status === "open" ? h("p", { class: "small muted", style: "margin:6px 0 0" },
        `Its month isn't over yet (runs to ${Charts.fmtDate(d.lots[0].sell_by)}), so each lot uses the best price from day 3 to day ${T.buffer}.`) : null);
    const out = h("div", { class: "pview", style: `--pc:var(${colorVar})` }, ...head,
      cfg.plan3 ? h("p", { class: "sub", style: "margin-top:12px" }, `${label}: each session, Tk 1,00,000 goes in: ${amts}, whole shares at that day's close. ` +
        `Each lot is sold at +25% on the first day its high reaches it (from 3 sessions after buying; a share can't be sold sooner), otherwise at the close 3 months after buying. No stop-loss. Commission is not counted. ` +
        `Finished lots: ${T.lots - (P.days.reduce((a, d) => a + d.lots.filter(l => l.status === "open").length, 0))} (${T.targets || 0} reached +25%). Only days bought at least 1 month ago are shown; lots still held are valued at today's close. ` +
        `Shown: ${Charts.fmtDate(T.first)} to ${Charts.fmtDate(T.last)}.`) :
      h("p", { class: "sub", style: "margin-top:12px" }, `${label}: each session, Tk 1,00,000 goes in: ${amts}, whole shares at that day's close. ` +
        `Each lot is sold at the highest day's high from 3 days after buying (a share can't be sold sooner) to its sell-by date (one month). Commission is not counted. ` +
        `Days whose month is over use the best price of that month (${T.closed_days} days, final). Days whose month isn't over yet but are at least ${T.buffer} days old use the best price from day 3 to day ${T.buffer} (${T.open_days} days). ` +
        `Shown: ${Charts.fmtDate(T.first)} to ${Charts.fmtDate(T.last)}.`),
      cfg.plan3 ? h("div", { class: "note" }, h("b", null, "A plan you could follow. "),
        "Unlike the Portfolio page, this doesn't use hindsight: it sells at a fixed +25% target or after 3 months. Open lots can still go up or down before they are sold.") :
      h("div", { class: "note" }, h("b", null, "Best case, in hindsight. "),
        "Nobody knows the month's top in advance, so this is the most these picks could have made, not what you would really get. " +
        cfg.liveNote),
      src ? h("p", { class: "small muted", style: "margin-top:6px" },
        `Where each day's list came from: ${src.reconstructed} days before the site saved tags (walk-forward tag, the model as it stood that day), ` +
        `${src.backfilled} days from the tags the site saved, filled in after the fact (this page didn't exist yet), ${src.live} days live.`) : null,
      h("div", { class: "grid tiles ptiles", style: "margin-top:12px" },
        tile("Total bought", bdt(T.invested), `${T.days} days · ${T.lots} lots`),
        tile("Total sold for", bdt(T.proceeds), `held ${num(T.avg_days, 1)} days on average`),
        tile("Profit", sbdt(T.profit), `${spct(T.ret, 1)} on money bought · ${T.wins} of ${T.lots} lots in profit`, cls(T.profit)),
        tile(cfg.plan3 ? "Sold lots" : "Finished days (1 month)", sbdt(T.closed_profit), cfg.plan3 ? `target hit or 3 months over` : `${T.closed_days} days, final`, cls(T.closed_profit)),
        tile(cfg.plan3 ? "Still held (today's close)" : `Open days (${T.buffer}-day best)`, sbdt(T.open_profit), cfg.plan3 ? "not sold yet" : `${T.open_days} days`, cls(T.open_profit)),
        tile("Cash needed", bdt(T.peak_cash), "most money in at once, re-using sale proceeds"),
        tile("Return on cash needed", spct(T.peak_ret, 1), "profit ÷ cash needed", cls(T.peak_ret))),
      h("h2", null, PSETS.map(x => x[1]).join(" vs ")),
      compare,
      h("h2", null, "Profit over time"),
      h("p", { class: "sub" }, cfg.plan3 ? `Profit by each date, each lot counted on the day it is sold (lots still held on today's date, at today's close). All ${PSETS.length} portfolios, the selected one in bold.`
        : `Profit by each date, each lot counted on the day of its best price (for open days, the best from day 3 to day 15). All ${PSETS.length} portfolios, the selected one in bold.`),
      chart,
      h("h2", null, "Day by day"),
      h("p", { class: "sub" }, `Newest first. Open a day to see its ${n === 1 ? "lot" : n + " lots"}; click a lot for the share's page. ${cfg.plan3 ? "A new day is added once it is 1 month old, so every lot shown has had at least a month." : `A new day is added once it is ${T.buffer} days old.`}`),
      P.days.map((d, i) => dayCard(d, i === 0)),
      h("p", { class: "small muted", style: "margin-top:6px" }, `Prices are corrected for bonus shares and dividends. The full lot-by-lot record is in ${cfg.csv} in the repository.`));
    requestAnimationFrame(() => {
      const c = P.curve, pos = Object.fromEntries(c.dates.map((d, i) => [d, i]));
      const align = k => {                       // other sets on this set's dates
        const o = SRC[k].curve, v = new Array(c.dates.length).fill(null);
        let last = null;
        const m = Object.fromEntries((o.dates || []).map((d, i) => [d, o.realized[i]]));
        c.dates.forEach((d, i) => { if (m[d] != null) last = m[d]; v[i] = last; });
        return v;
      };
      Charts.line(chart, {
        dates: c.dates, height: 260, label: cfg.chart, endLabels: true, zero: true,
        yFormat: v => (Math.abs(v) >= 1000 ? Math.round(v / 1000) + "k" : Math.round(v)),
        series: PSETS.map(([k, l, cv]) => ({ name: l, values: k === key ? c.realized : align(k), color: css(cv), width: k === key ? 3 : 1.5,
          dash: k === key ? null : "4 3", fmt: v => sbdt(v) })),
      });
    });
    return out;
  }

  // ---------- Bottom picks: shares at the bottom of their 2-year range with a habit of bouncing back (analysis/bottom.py)
  async function viewBottom() {
    if (!S.bot) {
      const res = await fetch("data/bottom.json", { cache: "no-cache" });
      if (!res.ok) return h("div", { class: "note" }, "Bottom picks aren't available yet. They appear after the next site update.");
      S.bot = await res.json();
    }
    const B = S.bot, R = B.rules || {}, L = B.list || [], SG = B.signs || {};
    const NEG = new Set(["tiny_float", "dear"]);
    const pos = p => h("span", null, h("span", { class: "bbar", title: "Where today's price sits in its 2-year range" }, h("i", { style: `left:calc(${Math.min(1, Math.max(0, p || 0)) * 100}% - 2px)` })), pct(p));
    const bySym = Object.fromEntries(S.summary.stocks.map(r => [r.sym, r]));
    const info = b => h("div", { class: "bline small" },
      h("div", null, h("b", null, `Bottom score ${b.score}`), b.z ? h("span", { class: "muted" }, ` → ranks as ${b.rank_score} (Z needs one more point)`) : null, " · ",
        pos(b.pos), ` of 2-year range (${num(b.range_lo)} – ${num(b.range_hi)}) · `, h("b", null, `sitting at the bottom: no new low for ${b.low_age} sessions`)),
      h("div", { class: "bsigns" }, (b.signs || []).map(k => h("span", { class: "bsign" + (NEG.has(k) ? " neg" : "") }, (NEG.has(k) ? "− " : "+ ") + (SG[k] || k)))),
      h("div", null, h("b", null, "3-month plan: "), `target Tk ${num(b.target)} (+${pct(R.target)})`, h("span", { class: "muted" }, ` · stretch Tk ${num(b.target2)} (+${pct(R.target2)})`),
        ` · no stop-loss · sell by ${Charts.fmtDate(b.sell_by)}`));
    return h("div", { class: "bview" },
      h("h1", null, "Bottom picks"),
      h("p", { class: "sub" }, `Shares near the bottom of their 2-year range that haven't moved yet, for a hold of up to 3 months: today's top ${L.length}, as of ${Charts.fmtDate(B.asof)}. ` +
        `On the list: price in the bottom ${pct(R.bottom)} of its 2-year range, up less than ${pct(R.max_r20)} over the last month, Tk ${R.min_turnover} mn+ turnover a day, price Tk ${R.min_price}+, ` +
        `and sitting at the bottom, not a falling knife: no new ${R.low_window}-session low in the last ${R.no_new_low} sessions, its 10-day average not falling, and its recent low holding.`),
      h("p", { class: "sub" }, `Bottom score: +1 each for 2+ past bounces of ${pct(R.rebound)}+, a big bounce habit (4+ bounces or 28%+ on average), volume dried up (last month at most half its 6-month norm), ` +
        `volume waking (last week 1.3×+ the month), price still quiet (up less than 3% this week), cheap on book (price ≤ 0.8× book value); −1 each for a very small free float and price 2×+ book value. ` +
        `Z-category shares rank one point lower. Ties: non-Z first, then the site's lead. The card's own take-profit and stop are the site's usual 1-month plan; the purple line is the 3-month plan.`),
      h("div", { class: "note" }, h("b", null, "How it did (Jun 2025 – Sep 2026, 3 months after buying, against the average share). "),
        "Score 4+ beat the average share in all 3 periods (+7.2%, +4.0%, +2.9%), touched +30% within 3 months 27% / 45% / 16% of the time (average share 21% / 30% / 11%) and ended 15%+ down far less often. " +
        "Z shares at score 4 were weaker in the latest period and crashed more, so they rank one lower. A +25–35% target did as well as holding; stop-losses made it worse. The thresholds were picked on the same data, so expect less. " +
        "Leaving out shares still making new lows (falling knives) cost some return on average, since part of a bounce comes straight off the low, but did better in the falling market of Jun–Aug 2026."),
      L.length ? h("div", { class: "picks" }, L.map(b => { const r = bySym[b.sym]; return r ? pickCard(r, b.rank, "buy", info(b)) : null; }))
        : h("div", { class: "note" }, "No share is on the bottom list today."),
      h("p", { class: "small", style: "margin-top:8px" }, h("a", { href: "#bport" }, "Bottom portfolio: what following this list's 3-month plan every day would have made →")));
  }

  // ---------- Volume portfolio: the Volume spike list's top 20 tracked for 10 sessions, and top 1/3/5/10 bought every day
  // (analysis/volport.py). Same principle as the Portfolio page: buy at the day's close, sell at the best price
  // from session 3 (2 sessions' wait) to session 10; the plain 10-session hold is shown beside it.
  async function viewVolPort(arg) {
    if (!S.vport) {
      const res = await fetch("data/volport.json", { cache: "no-cache" });
      if (!res.ok) return h("div", { class: "note" }, "The volume portfolio isn't available yet. It appears after the next site update.");
      S.vport = await res.json();
    }
    const V = S.vport;
    if (!V.sets) return h("div", { class: "note" }, "The volume portfolio is being rebuilt. Please refresh in a few minutes.");
    const R = V.rules, HOLD = R.hold;
    const PSETS = PSETS_ALL.filter(x => V.sets[x[0]] && V.sets[x[0]].totals && V.sets[x[0]].totals.lots);
    if (!PSETS.length) return h("div", { class: "note" }, "No volume portfolio days yet.");
    const key = PSETS.some(x => x[0] === arg) ? arg : (S.vset || "top3");
    S.vset = key;
    const [, label, colorVar] = PSETS.find(x => x[0] === key);
    const n = +key.slice(3);
    const P = V.sets[key], T = P.totals;
    const bdt = x => (x == null ? "–" : "Tk " + Math.round(x).toLocaleString("en-IN"));
    const sbdt = x => (x == null ? "–" : (x > 0 ? "+" : x < 0 ? "−" : "") + "Tk " + Math.abs(Math.round(x)).toLocaleString("en-IN"));
    const cls = x => (x == null ? "" : x >= 0 ? "up" : "down");
    const SRC_LBL = { reconstructed: "rebuilt tag", backfilled: "backfilled", live: "live" };
    const srcChip = s => h("span", { class: "vp-src vp-" + s, title: s === "reconstructed" ? "Before the site saved its tags: the tag the model gave that day, walk-forward (no later data)"
      : s === "backfilled" ? "Tag the site saved that day, tracked after the fact" : "Tracked live" }, SRC_LBL[s] || s);

    const segBtns = h("div", { class: "pseg", role: "tablist", "aria-label": "Portfolio size" },
      PSETS.map(([k, l, c]) => h("a", { href: "#vport/" + k, role: "tab", "aria-selected": String(k === key), class: k === key ? "on" : "",
        style: `--pc:var(${c})` }, l)));
    const compare = h("div", { class: "tbl-wrap" }, h("table", null,
      h("thead", null, h("tr", null, ["Portfolio", "Split of Tk 1,00,000", "Lots", "Max profit", "Return", "In profit", "Cash needed", "Return on cash", "Hold 10 sessions", "In profit"]
        .map((c, i) => h("th", { class: i > 1 ? "r" : "" }, c)))),
      h("tbody", null, PSETS.map(([k, l, c]) => {
        const t = V.sets[k].totals, am = Object.values(V.sets[k].amounts);
        const split = am.length === 1 ? "all on #1" : new Set(am).size === 1 ? `${bdt(am[0])} each` : am.map(a => Math.round(a / 1000) + "k").join(" / ");
        return h("tr", { class: k === key ? "pcur" : "", style: `--pc:var(${c})`, onclick: () => { location.hash = "#vport/" + k; } },
          h("td", null, h("span", { class: "pdot" }), h("b", null, l)), h("td", { class: "small" }, split),
          h("td", { class: "r" }, String(t.lots || 0)), h("td", { class: "r " + cls(t.profit) }, sbdt(t.profit)),
          h("td", { class: "r " + cls(t.ret) }, spct(t.ret, 1)), h("td", { class: "r" }, `${t.wins} of ${t.lots}`),
          h("td", { class: "r" }, bdt(t.peak_cash)), h("td", { class: "r " + cls(t.peak_ret) }, spct(t.peak_ret, 1)),
          h("td", { class: "r " + cls(t.profit10) }, `${sbdt(t.profit10)} (${spct(t.ret10, 1)})`), h("td", { class: "r" }, `${t.wins10} of ${t.lots}`));
      }))));

    const months = h("div", { class: "tbl-wrap" }, h("table", null,
      h("thead", null, h("tr", null, ["Month", "Days", "Lots", "Bought", "Max profit", "Return", "Hold 10 sessions", "Return"].map((c, i) => h("th", { class: i ? "r" : "" }, c)))),
      h("tbody", null, (P.months || []).map(mo => h("tr", null,
        h("td", null, Charts.fmtDate(mo.month + "-01").replace(/^\d+\s/, "")), h("td", { class: "r" }, String(mo.days)), h("td", { class: "r" }, String(mo.lots)),
        h("td", { class: "r" }, bdt(mo.invested)), h("td", { class: "r " + cls(mo.profit) }, sbdt(mo.profit)), h("td", { class: "r " + cls(mo.profit) }, spct(mo.profit / mo.invested, 1)),
        h("td", { class: "r " + cls(mo.profit10) }, sbdt(mo.profit10)), h("td", { class: "r " + cls(mo.profit10) }, spct(mo.profit10 / mo.invested, 1)))))));

    const lotRow = r => h("tr", { onclick: () => go(r.symbol) },
      h("td", null, "#" + r.rank), h("td", null, h("b", null, r.symbol), " ", badge(r.verdict)),
      h("td", { class: "r" }, `${num(r.spike, 1)}× `, h("span", { class: "small muted" }, `#${r.vrank}`)),
      h("td", { class: "r" }, r.qty.toLocaleString("en-IN")), h("td", { class: "r" }, num(r.buy_price)), h("td", { class: "r" }, bdt(r.invested)),
      h("td", null, Charts.fmtDate(r.best_date)), h("td", { class: "r g" }, num(r.sell_price)),
      h("td", { class: "r" }, String(r.days_held)), h("td", { class: "r " + cls(r.profit) }, sbdt(r.profit)), h("td", { class: "r " + cls(r.ret) }, spct(r.ret, 1)),
      h("td", { class: "r " + cls(r.ret10) }, spct(r.ret10, 1) + (r.status === "open" ? " so far" : "")));
    const dayCard = (d, open) => h("details", { class: "card pday", open: open || null },
      h("summary", null,
        h("span", { class: "pd-date" }, Charts.fmtDate(d.date)),
        h("span", { class: "pd-syms" }, d.lots.map(l => l.symbol).join(" · "), " ", srcChip(d.source)),
        h("span", { class: "pd-inv small muted" }, bdt(d.invested)),
        h("span", { class: "pd-pl" }, d.status === "open" ? h("span", { class: "small muted" }, "Open · best so far ") : null,
          h("span", { class: cls(d.profit) }, `${sbdt(d.profit)} (${spct(d.ret, 1)})`),
          h("span", { class: "small muted" }, d.status === "open" ? " · now " : " · 10-day "), h("span", { class: "small " + cls(d.ret10) }, spct(d.ret10, 1)))),
      h("div", { class: "tbl-wrap" }, h("table", null,
        h("thead", null, h("tr", null, ["Pick", "Share", "Spike · list #", "Shares", "Bought at", "Invested", "Best day", "Best price", "Session", "Max profit", "Return", "10-day close"]
          .map((c, i) => h("th", { class: [2, 3, 4, 5, 7, 8, 9, 10, 11].includes(i) ? "r" : "" }, c)))),
        h("tbody", null, d.lots.map(lotRow)))));

    // ---- the top-20 tracker
    const tracker = h("div");
    const drawTracker = () => {
      tracker.textContent = "";
      const days = V.days || [];
      if (!days.length) return;
      let i = days.findIndex(x => x.date === S.vday);
      if (i < 0) i = Math.max(0, days.findIndex(x => x.rows.some(r => r.sessions > 0)));
      const D = days[i];
      S.vday = D.date;
      const sel = h("select", { "aria-label": "Day", onchange: e => { S.vday = e.target.value; drawTracker(); } },
        days.map(x => h("option", { value: x.date, selected: x.date === D.date ? "" : null }, `${Charts.fmtDate(x.date)} · ${SRC_LBL[x.source]}`)));
      const step = k => h("button", { class: "chip", type: "button", disabled: (k < 0 ? i === 0 : i === days.length - 1) ? "" : null,
        onclick: () => { S.vday = days[i - k].date; drawTracker(); } }, k < 0 ? "Older ›" : "‹ Newer");
      const cell = x => h("td", { class: "r vp-c " + cls(x), style: x == null ? null : `--a:${Math.min(1, Math.abs(x) / 0.12).toFixed(2)}` }, x == null ? "" : spct(x, 1));
      const avg = k => { const v = D.rows.map(r => r[k]).filter(x => x != null); return v.length ? v.reduce((a, b) => a + b, 0) / v.length : null; };
      tracker.appendChild(h("div", { style: "display:flex;gap:8px;align-items:center;flex-wrap:wrap;margin-bottom:8px" },
        step(1), sel, step(-1), srcChip(D.source),
        h("span", { class: "small muted" }, D.rows[0] && D.rows[0].sessions < HOLD ? `${D.rows[0].sessions} of ${HOLD} sessions so far` : `all ${HOLD} sessions done`)));
      tracker.appendChild(h("div", { class: "tbl-wrap" }, h("table", { class: "vp-tbl" },
        h("thead", null, h("tr", null, ["#", "Share", "Tag", "Spike", "Bought at", ...Array.from({ length: HOLD }, (_, j) => "D" + (j + 1)), `Max (D${R.first_sell}–${HOLD})`, "10-day"]
          .map((c, j) => h("th", { class: j > 2 ? "r" : "" }, c)))),
        h("tbody", null, D.rows.map(r => h("tr", { class: r.tag === "Sell" ? "vp-sell" : "", onclick: () => go(r.symbol) },
          h("td", null, String(r.vrank)), h("td", null, h("b", null, r.symbol)), h("td", null, badge(r.tag)),
          h("td", { class: "r" }, num(r.spike, 1) + "×"), h("td", { class: "r" }, num(r.buy_price)),
          ...Array.from({ length: HOLD }, (_, j) => cell(r["d" + (j + 1)])),
          h("td", { class: "r " + cls(r.best) }, h("b", null, spct(r.best, 1)), r.best_day ? h("div", { class: "small muted" }, "D" + r.best_day) : null),
          h("td", { class: "r " + cls(r.r10 ?? r.last) }, r.r10 != null ? spct(r.r10, 1) : r.last != null ? spct(r.last, 1) + " now" : "–")))),
        h("tfoot", null, h("tr", null, h("td", { colspan: 5 }, h("b", null, "Average of the 20")),
          ...Array.from({ length: HOLD }, (_, j) => cell(avg("d" + (j + 1)))),
          h("td", { class: "r " + cls(avg("best")) }, h("b", null, spct(avg("best"), 1))), h("td", { class: "r " + cls(avg("r10")) }, spct(avg("r10"), 1)))))));
    };
    drawTracker();

    const ST = V.stats || {};
    const stRow = (k, l) => { const s = ST[k]; if (!s || !s.n) return null;
      return h("tr", null, h("td", null, l), h("td", { class: "r" }, s.n.toLocaleString("en-IN")),
        h("td", { class: "r " + cls(s.best) }, h("b", null, spct(s.best, 1))), h("td", { class: "r " + cls(s.best_med) }, spct(s.best_med, 1)),
        h("td", { class: "r" }, pct(s.hit5)), h("td", { class: "r" }, pct(s.hit10)),
        h("td", { class: "r " + cls(s.r10) }, spct(s.r10, 1)), h("td", { class: "r " + cls(s.r10_med) }, spct(s.r10_med, 1)), h("td", { class: "r" }, pct(s.up10))); };
    const statTbl = h("div", { class: "tbl-wrap" }, h("table", null,
      h("thead", null, h("tr", null, ["Group", "Shares", "Avg max profit", "Median max", "Reached +5%", "Reached +10%", "Avg 10-day", "Median 10-day", "Up after 10"]
        .map((c, i) => h("th", { class: i ? "r" : "" }, c)))),
      h("tbody", null, stRow("all", h("b", null, "All top 20")), stRow("tag_Buy", "Tag Buy"), stRow("tag_Neutral", "Tag Neutral"), stRow("tag_Sell", "Tag Sell"),
        stRow("rank_1_1", "List #1"), stRow("rank_2_3", "List #2–3"), stRow("rank_4_5", "List #4–5"), stRow("rank_6_10", "List #6–10"), stRow("rank_11_20", "List #11–20"))));

    const am = Object.values(P.amounts);
    const amts = n === 1 ? "all of it on the #1 share" : `${bdt(am[0])} for each of the top ${n}`;
    const chart = h("div");
    const sd = V.source_days || {};
    const firstSaved = ((V.days || []).slice().reverse().find(x => x.source !== "reconstructed") || {}).date;
    const out = h("div", { class: "pview", style: `--pc:var(${colorVar})` },
      h("h1", null, "Volume portfolio"),
      h("p", { class: "sub" }, `What if you bought the top of the Volume spike list every day (only shares tagged Buy or Neutral, Sell tags skipped) and sold each one at its best price within the next ${HOLD} sessions? Pick a portfolio size:`),
      segBtns,
      h("p", { class: "sub", style: "margin-top:12px" }, `${label}: each session, Tk 1,00,000 goes in: ${amts} of that day's Volume spike list (turnover vs the previous ${R.spike_days} sessions, biggest first) whose tag is Buy or Neutral, whole shares at that day's close. ` +
        `Each lot is sold at the highest day's high from session ${R.first_sell} (a share bought can't be sold for 2 sessions) to session ${HOLD}. Commission is not counted. ` +
        `Days with ${R.first_sell}–${HOLD - 1} sessions so far use the best price so far (open). Shown: ${Charts.fmtDate(T.first)} to ${Charts.fmtDate(T.last)}.`),
      h("div", { class: "note" }, h("b", null, "Max profit is the best case, in hindsight. "),
        `Nobody knows the top in advance, so it is the most these shares could have made. "Hold ${HOLD} sessions" is the plain result of selling at the ${HOLD}th session's close. ` +
        `Days before ${Charts.fmtDate(firstSaved)} use the tag the model gave that day walk-forward (rebuilt, no later data); later days use the tag the site saved.`),
      h("div", { class: "grid tiles ptiles", style: "margin-top:12px" },
        tile("Total bought", bdt(T.invested), `${T.days} days · ${T.lots} lots`),
        tile("Max profit", sbdt(T.profit), `${spct(T.ret, 1)} on money bought · ${T.wins} of ${T.lots} lots in profit · best on session ${num(T.avg_days, 1)} on average`, cls(T.profit)),
        tile(`Hold ${HOLD} sessions`, sbdt(T.profit10), `${spct(T.ret10, 1)} on money bought · ${T.wins10} of ${T.lots} in profit`, cls(T.profit10)),
        tile("Finished days", sbdt(T.closed_profit), `${T.closed_days} days, all ${HOLD} sessions done`, cls(T.closed_profit)),
        tile("Open days (best so far)", sbdt(T.open_profit), `${T.open_days} days`, cls(T.open_profit)),
        tile("Cash needed", bdt(T.peak_cash), "most money in at once, re-using sale proceeds"),
        tile("Return on cash needed", spct(T.peak_ret, 1), "max profit ÷ cash needed", cls(T.peak_ret))),
      h("h2", null, PSETS.map(x => x[1]).join(" vs ")),
      compare,
      h("h2", null, "Profit over time"),
      h("p", { class: "sub" }, `Max profit by each date, each lot counted on the day of its best price. All ${PSETS.length} portfolios, the selected one in bold.`),
      chart,
      h("h2", null, `Top 20 volume spikes: the next ${HOLD} sessions`),
      h("p", { class: "sub" }, `Every day's top 20 of the Volume spike list (all tags), bought at the close: D1–D${HOLD} is the close after each session vs the buy price; ` +
        `Max is the best high from D${R.first_sell} to D${HOLD} (the first sessions you could sell). ${(V.stats.all || {}).n || 0} shares over ${V.days.length} days (${sd.reconstructed || 0} rebuilt, ${sd.backfilled || 0} backfilled, ${sd.live || 0} live).`),
      statTbl,
      h("div", { style: "margin-top:12px" }, tracker),
      h("h2", null, `${label} month by month`),
      months,
      h("h2", null, "Day by day"),
      h("p", { class: "sub" }, `Newest first. Open a day to see its ${n === 1 ? "lot" : n + " lots"}; click a lot for the share's page. A new day is added once it is ${R.first_sell} sessions old.`),
      P.days.slice(0, S.vmore ? P.days.length : 40).map((d, i) => dayCard(d, i === 0)),
      P.days.length > 40 && !S.vmore ? h("button", { class: "chip", type: "button", onclick: () => { S.vmore = true; route(); } }, `Show all ${P.days.length} days`) : null,
      h("p", { class: "small muted", style: "margin-top:6px" }, "Prices are corrected for bonus shares and dividends. The full lot-by-lot record is in data/volume_portfolio.csv in the repository."));
    requestAnimationFrame(() => {
      const c = P.curve;
      const align = k => {
        const o = V.sets[k].curve, v = new Array(c.dates.length).fill(null);
        let last = null;
        const m = Object.fromEntries((o.dates || []).map((d, i) => [d, o.realized[i]]));
        c.dates.forEach((d, i) => { if (m[d] != null) last = m[d]; v[i] = last; });
        return v;
      };
      Charts.line(chart, {
        dates: c.dates, height: 260, label: "Volume portfolio profit", endLabels: true, zero: true,
        yFormat: v => (Math.abs(v) >= 1000 ? Math.round(v / 1000) + "k" : Math.round(v)),
        series: PSETS.map(([k, l, cv]) => ({ name: l, values: k === key ? c.realized : align(k), color: css(cv), width: k === key ? 3 : 1.5,
          dash: k === key ? null : "4 3", fmt: v => sbdt(v) })),
      });
    });
    return out;
  }

  // ---------- Seasonality: each share's yearly habit, and what to buy in the running month
  async function viewSeason() {
    if (!S.season) {
      const res = await fetch("data/seasonal.json", { cache: "no-cache" });
      if (!res.ok) return h("div", { class: "note" }, "Seasonality isn't available yet. It appears after the next site update.");
      S.season = await res.json();
    }
    const Z = S.season, mn = Z.min_years || 2;
    if (S.seMon == null) S.seMon = Z.month - 1;
    const mi = S.seMon, isNow = mi === Z.month - 1, MN = MONTHS[mi];
    // one calendar month's habit for a share
    const habit = (sym, i) => {
      const yrs = [];
      Z.years.forEach(y => { const v = Z.shares[sym].y[y][i]; if (v != null) yrs.push({ y, v, ex: Z.mkt[y][i] == null ? null : v - Z.mkt[y][i] }); });
      const n = yrs.length;
      if (!n) return { n: 0, yrs };
      const avg = yrs.reduce((a, b) => a + b.v, 0) / n, exs = yrs.filter(x => x.ex != null);
      const ex = exs.length ? exs.reduce((a, b) => a + b.ex, 0) / exs.length : null;
      const up = yrs.filter(x => x.v > 0).length, beat = exs.filter(x => x.ex > 0).length;
      const worst = Math.min(...yrs.map(x => x.v));
      let lab = "mixed";
      if (n >= mn && up === n && beat === exs.length && avg >= 0.03) lab = "strong";
      else if (n >= mn && up === n && avg >= 0.01) lab = "good";
      else if (n >= mn && up === 0 && avg <= -0.02) lab = "avoid";
      return { n, yrs, avg, ex, up, beat, worst, lab };
    };
    const LAB = { strong: ["Strong habit", "sl-strong"], good: ["Good habit", "sl-good"], mixed: ["Mixed", "sl-mixed"], avoid: ["Falls this month", "sl-avoid"] };
    const labChip = l => h("span", { class: "slab " + LAB[l][1] }, LAB[l][0]);
    const all = Object.keys(Z.shares).filter(sym => S.bySym[sym] && !NON_SHARE.has(S.bySym[sym].sector)).map(sym => {
      const r = S.bySym[sym], z = Z.shares[sym];
      return { sym, r, z, hb: habit(sym, mi) };
    }).filter(x => x.hb.n);
    const yrsTxt = hb => hb.yrs.map(x => `${x.y}: ${spct(x.v, 1)}`).join(", ");
    const mkLine = hb => hb.ex == null ? "" : ` (${spct(hb.ex, 1)} vs the market on average)`;

    // best bets: strong/good habit, not tagged Sell; Buy tag first, then by habit vs market
    const tagW = v => v === "Buy" ? 0 : v === "Neutral" ? 1 : 2;
    const best = all.filter(x => (x.hb.lab === "strong" || x.hb.lab === "good") && x.r.s.verdict !== "Sell")
      .sort((a, b) => tagW(a.r.s.verdict) - tagW(b.r.s.verdict) || (a.hb.lab === "strong" ? 0 : 1) - (b.hb.lab === "strong" ? 0 : 1) || (b.hb.ex ?? b.hb.avg) - (a.hb.ex ?? a.hb.avg))
      .slice(0, 12);
    const avoid = all.filter(x => x.hb.lab === "avoid").sort((a, b) => a.hb.avg - b.hb.avg).slice(0, 10);

    const betCard = (x, i) => {
      const hb = x.hb, o = x.r.s, mtd = isNow ? x.z.mtd : null;
      const left = mtd == null ? null : hb.avg - mtd;
      let room = null;
      if (mtd != null) room = left > 0.01 ? h("span", { class: "up" }, `already ${spct(mtd, 1)} this month, so about ${spct(left, 1)} left vs its usual ${MN}`)
        : h("span", { class: "rd" }, `already ${spct(mtd, 1)} this month: most of its usual ${MN} gain (${spct(hb.avg, 1)}) may be taken`);
      const why = o.verdict === "Buy" ? "Seasonal habit and today's Buy tag agree: the strongest case."
        : "Seasonal habit only; today's tag is Neutral, so wait for a better entry or a Buy tag.";
      return h("div", { class: "card bet " + (o.verdict === "Buy" ? "bet-buy" : ""), onclick: () => go(x.sym) },
        patBar(x.r, 2, false),
        h("div", { class: "bet-hd" }, h("span", { class: "rank" }, "#" + (i + 1)), h("b", null, x.sym), badge(o.verdict), entryFlag(x.r), labChip(hb.lab)),
        h("div", { class: "small muted" }, x.r.sector + " · Tk " + num(x.z.turn, 1) + " mn a day"),
        h("div", { class: "bet-big up" }, spct(hb.avg, 1), h("span", { class: "small muted" }, ` average ${MN}, up ${hb.up} of ${hb.n} years`)),
        h("div", { class: "small" }, `${MN} in past years — ${yrsTxt(hb)}${mkLine(hb)}.`),
        room ? h("div", { class: "small" }, room) : null,
        h("div", { class: "small" }, `Take-profit chance now: ${pct(o.hit)}. `, h("i", null, why)));
    };

    const chips = h("div", { class: "mchips" }, MONTHS.map((m, i) => h("button", { type: "button",
      class: "mchip" + (i === mi ? " on" : "") + (i === Z.month - 1 ? " now" : ""), onclick: () => { S.seMon = i; route(); } }, m + (i === Z.month - 1 ? " •" : ""))));

    // full table
    const box = h("div"), count = h("span", { class: "small muted" });
    const heat = v => {
      if (v == null) return "transparent";
      const a = Math.min(1, Math.abs(v) / 0.12);
      return `color-mix(in srgb, var(${v >= 0 ? "--buy" : "--sell"}) ${Math.round(12 + a * 70)}%, transparent)`;
    };
    const strip = sym => h("div", { class: "mstrip" }, MONTHS.map((m, i) => {
      const hb = habit(sym, i);
      return h("span", { class: "mcell" + (i === mi ? " now" : ""), style: `background:${heat(hb.n ? hb.avg : null)}`,
        title: hb.n ? `${m}: ${spct(hb.avg, 1)} average, up ${hb.up} of ${hb.n} years` : `${m}: no data`,
        onclick: e => { e.stopPropagation(); S.seMon = i; route(); } }, m[0]);
    }));
    const ORD = { strong: 0, good: 1, mixed: 2, avoid: 3 };
    const render = () => {
      const q = (S.seQ || "").trim().toUpperCase();
      const rows = all.filter(x => (!q || x.sym.includes(q)) && (!S.seGood || x.hb.lab === "strong" || x.hb.lab === "good"))
        .sort((a, b) => ORD[a.hb.lab] - ORD[b.hb.lab] || b.hb.avg - a.hb.avg);
      count.textContent = `${rows.length} shares`;
      box.textContent = "";
      const yh = Z.years.map(y => `${MN} ${y}`);
      box.appendChild(rows.length ? h("div", { class: "tbl-wrap" }, h("table", null,
        h("thead", null, h("tr", null, ["Share", "Habit", ...yh, "Average", "vs market", isNow ? "So far this month" : null, "Tag", "TP chance", "Turnover", "Month by month (avg)"]
          .filter(c => c != null).map((c, i) => h("th", { class: i >= 2 && i < 2 + yh.length + 6 ? "r" : "" }, c)))),
        h("tbody", null, rows.slice(0, 250).map(x => h("tr", { onclick: () => go(x.sym) },
          h("td", null, h("b", null, x.sym), h("div", { class: "small muted" }, x.r.sector)),
          h("td", null, labChip(x.hb.lab)),
          ...Z.years.map(y => { const v = x.z.y[y][mi]; return h("td", { class: "r " + (v == null ? "muted" : v >= 0 ? "up" : "down") }, v == null ? "–" : spct(v, 1)); }),
          h("td", { class: "r " + (x.hb.avg >= 0 ? "up" : "down") }, h("b", null, spct(x.hb.avg, 1))),
          h("td", { class: "r " + (x.hb.ex == null ? "" : x.hb.ex >= 0 ? "up" : "down") }, x.hb.ex == null ? "–" : spct(x.hb.ex, 1)),
          isNow ? h("td", { class: "r " + (x.z.mtd == null ? "" : x.z.mtd >= 0 ? "up" : "down") }, x.z.mtd == null ? "–" : spct(x.z.mtd, 1)) : null,
          h("td", null, badge(x.r.s.verdict)), h("td", { class: "r" }, pct(x.r.s.hit)),
          h("td", { class: "r muted" }, x.z.turn == null ? "–" : "Tk " + num(x.z.turn, 1) + " mn"),
          h("td", null, strip(x.sym)))))))
        : h("div", { class: "empty" }, q ? `No share matches “${q}”` : "No shares match."));
    };
    const chk = (k, l, def) => { if (S[k] == null) S[k] = def; return h("label", { class: "small" }, h("input", { type: "checkbox", checked: S[k] ? "" : null, onchange: e => { S[k] = e.target.checked; render(); } }), " " + l); };
    const input = h("input", { type: "search", placeholder: "Search a share, e.g. SHEPHERD", autocomplete: "off", value: S.seQ || "",
      "aria-label": "Search seasonality", oninput: e => { S.seQ = e.target.value; render(); } });
    render();

    const mk = Z.years.map(y => Z.mkt[y][mi] == null ? null : `${y}: ${spct(Z.mkt[y][mi], 1)}`).filter(Boolean).join(", ");
    const nStrong = all.filter(x => x.hb.lab === "strong").length, nGood = all.filter(x => x.hb.lab === "good").length;
    return h("div", { class: "season" },
      h("h1", null, isNow ? `Seasonality: what usually rises in ${MN}` : `Seasonality: ${MN}`),
      h("p", { class: "sub" }, `Many DSE shares repeat a yearly habit: the same months up, the same months down. This page shows how each share did in ${MN} ` +
        `(last day of the month before to the last day of ${MN}) in every earlier year we have, and picks the ones whose habit says buy${isNow ? " now" : ""}.`),
      chips,
      h("div", { class: "tiles" },
        tile(`Typical share in ${MN}`, mk || "–", "the whole market's median, each year"),
        tile("Strong habit", String(nStrong), "shares up every year, beat the market every year, +3% or more", "up"),
        tile("Good habit", String(nGood), "shares up every year, +1% or more", "up"),
        tile("Falls this month", String(all.filter(x => x.hb.lab === "avoid").length), "shares down every year, −2% or worse", "down")),
      h("div", { class: "note season-how" }, h("b", null, "How to use it: "),
        h("ol", null,
          h("li", null, h("b", null, "Best case: "), "a Strong or Good habit ", h("i", null, "and"), " a Buy tag today. Both point the same way."),
          h("li", null, h("b", null, "Habit with a Neutral tag: "), "fine to watch; buy on a dip or when the tag turns Buy."),
          h("li", null, h("b", null, "Habit with a Sell tag: "), "skip it. Today's signals beat a two-year habit, so these are left out of the list below."),
          h("li", null, h("b", null, "Already ran up this month? "), `If a share has already made its usual ${MN} gain, the habit has little left to give.`),
          h("li", null, h("b", null, "Falls this month: "), "avoid buying, or sell into strength if you hold it."))),
      h("h2", null, `✅ Best seasonal buys for ${MN}`),
      h("p", { class: "small muted", style: "margin-top:-6px" }, "Shares with a Strong or Good habit and not tagged Sell. Buy-tagged first, then Strong before Good, then by how much they beat the market."),
      best.length ? h("div", { class: "bets" }, best.map(betCard)) : h("div", { class: "empty" }, `No share has a clear ${MN} habit without a Sell tag.`),
      h("h2", null, `⛔ Usually fall in ${MN}`),
      avoid.length ? h("div", { class: "tbl-wrap" }, h("table", null,
        h("thead", null, h("tr", null, ["Share", "Past years", "Average", "Tag now"].map((c, i) => h("th", { class: i === 2 ? "r" : "" }, c)))),
        h("tbody", null, avoid.map(x => h("tr", { onclick: () => go(x.sym) },
          h("td", null, h("b", null, x.sym), h("div", { class: "small muted" }, x.r.sector)),
          h("td", { class: "small" }, yrsTxt(x.hb)),
          h("td", { class: "r down" }, h("b", null, spct(x.hb.avg, 1))), h("td", null, badge(x.r.s.verdict)))))))
        : h("div", { class: "empty" }, `No share fell in every past ${MN}.`),
      h("h2", null, `Every share in ${MN}`),
      h("div", { class: "search" }, h("span", { class: "ico", "aria-hidden": "true" }, "⌕"), input),
      h("div", { style: "display:flex;gap:14px;align-items:center;flex-wrap:wrap;margin:8px 0" },
        chk("seGood", "Only Strong / Good habits", false), count),
      box,
      h("p", { class: "small muted", style: "margin-top:6px" }, "The month grid shows each calendar month's average (green up, red down). Click a cell, or a month above, to switch month."),
      h("div", { class: "note", style: "margin-top:12px" }, h("b", null, `Only ${Z.years.length} earlier years so far. `),
        `DSE's archive starts in Sep 2024 (history here from ${Charts.fmtDate(Z.first)}), so each month has at most ${Z.years.length} past years and two years can line up by luck. ` +
        "Seasonality isn't used in the Top picks ranking; treat it as a second opinion that gets more reliable every year. Results, dividends, news and the market can break any habit. Prices are corrected for bonus shares and dividends."));
  }

  function viewHow() {
    const p = (...x) => h("p", null, ...x);
    return h("div", { class: "prose" },
      h("h1", null, "How the scores work"),
      p("Everything here comes only from DSE prices, volumes and trades plus the weekly company snapshot. No news, no opinions."),
      h("h2", null, "The plan"),
      p("Your goal: at least +5% within the next month. Buy today (or at the next session) and keep a sell order at the share's take-profit (shares can't be sold for the next 2 sessions; from the 3rd session on it fills when the day's high gets there), or exit on a close at its own stop-loss. If neither is reached, sell by the sell-by date one month later."),
      h("h2", null, "Take-profit: set per share, never below +5%"),
      h("ul", null,
        h("li", null, "Just under the nearest resistance above the price: its 3-month high, its usual price level, or the top of its 2-year regular range."),
        h("li", null, "Used only if it is at least 5% away and within what the share usually moves in a month (1.2 × daily swing × √20, at most 15%). Otherwise the take-profit is the +5% minimum.")),
      h("h2", null, "Stop-loss: set per share"),
      h("ul", null,
        h("li", null, h("b", null, "Support first: "), "just under the lowest close of the last 20 sessions, less half a normal day's move as a buffer, if that is between max(3%, 1.2 normal days) and 12% below the price."),
        h("li", null, h("b", null, "Then the 3-month low: "), "the same rule using the lowest close of the last 3 months."),
        h("li", null, h("b", null, "Otherwise volatility: "), "the share's usual 2-week swing, kept between 4% and 12%.")),
      h("h2", null, "How the verdict is decided"),
      h("ul", null,
        h("li", null, h("b", null, "The odds: "), "a model trained walk-forward on two years of DSE data (cycle position, price vs its usual level, journey, trend, money flow, liquidity, risk, relative strength, fundamentals, junk pattern, similar past setups, and the take-profit and stop distances) estimates the chance that the take-profit comes first, that the stop comes first, or neither."),
        h("li", null, h("b", null, "Lead: "), "chance of the take-profit first minus chance of the stop first, in points."),
        h("li", null, h("b", null, "Paid-up size: "), "paid-up capital (shares issued × face value) in Tk crore: Very low (under 10), Low (10–30), Mid (30–100), Large (over 100). " +
          "Free float is the part held by the public, so how much actually trades; it is shown at the top of each share as a % and in Tk crore, marked “thin” when under Tk 10 crore. Small paid-up and small float make a share easy to push up or down: it can jump fast when the market is dry, " +
          "but falls just as fast and can be hard to sell. In the last two years, in dry markets low paid-up shares rose 10%+ in a month slightly more often (23% vs 20% for large ones) but their typical move was no better."),
        h("li", null, h("b", null, "Journey (what the share is doing now): "), "from its last month and this week, measured against its own usual monthly move, not against an old low. " +
          "Rising / Rising, dipping: up over the month (dipping = down this week). Turning down: up over the month but has given back much of it from its recent high. " +
          "Sideways (lifting / slipping): flat over the month. Turning up: down over the month but lifting clearly off its recent low. Falling / Falling, bouncing: down over the month. " +
          "Each share's page also says whether it is doing better or worse than the market, and the market mood: gloomy (under 30% of shares above their 20-day average), calm, or overheated (over 70%)."),
        h("li", null, h("b", null, "Buy (all must hold): "), "lead of +15 points or more (+25 for operator / junk shares); price below its usual level; journey not Turning down; not in a drastic fall (10%+ down in a week, a limit-down day in 4 weeks, or RSI below 35); if it has been falling (Falling / Falling, bouncing, or 5%+ down in a week), a sign of a turn: a higher 10-day low, the 5-day average back above the 10-day, or 3%+ off its 10-day low; and when the market is gloomy or overheated, the share is doing better than the market over the last month. These are fixed levels: a share isn't compared with other shares."),
        h("li", null, h("b", null, "Sell (either one): "), "the stop is more likely to come first than the take-profit while the price is at or above its usual level; or the price is more than 20% above its usual level without a +15 lead."),
        h("li", null, h("b", null, "Neutral: "), "everything else. Each share's page lists every condition it met or missed, the reasoning behind its plan, and what changed since the previous session."),
        h("li", null, h("b", null, "Usual price level: "), "the share's 2-year average, unless the share has moved to a new price range (last year's average 30%+ away from the year before's, like PENINSULA going from about Tk 11 to Tk 20–25). Then the old range would mislead, so last year's average is used."),
        h("li", null, h("b", null, "Why it matters: "), "on unseen days, shares with a +15 lead that were below their usual level did much better (about +0.9% per trade) than those above it (about +0.2%), and shares 20%+ above their usual level lost about 0.3% per trade."),
        h("li", null, h("b", null, "Honest check: "), "on unseen days, Buys reached their take-profit first about 60% of the time and hit their stop first about 17% (a random share: about 51% and 26%), about +1.8% per trade. Sells hit their stop first 29% of the time and made only about +0.6% per trade. Commission is not counted."),
        h("li", null, h("b", null, "Confidence (0–100): "), "history, liquidity, cycle regularity and how clear-cut the odds are. Junk shares are scaled down by a quarter, dead ones by half."),
        h("li", null, h("b", null, "Ranking: "), "Buys first, then Neutral, each ordered by lead; a Buy whose breakout retest failed is moved down. No per-sector limit: the Top list is the ranking itself. A second order for the Buys, from a model trained on how much past Buys really made, is saved every day and compared with this one on the Live record page; it does not change the pick pages.")),
      h("h2", null, "Trade plans"),
      h("ul", null,
        h("li", null, h("b", null, "Buy zone: "), "from about one normal day's move below today's price to half a day's move above it. Buying above the zone is chasing."),
        h("li", null, h("b", null, "Reward : risk: "), "take-profit distance ÷ stop distance. Each plan shows the win rate needed to break even next to this share's odds."),
        h("li", null, h("b", null, "Position size: "), "shares so that hitting the stop costs your chosen % of capital (default 1%), capped at 15% of capital per share and 10% of its daily turnover.")),
      h("h2", null, "My stocks"),
      p("Star any share to watch it, and add what you own with your buy price. After each update the My stocks page lists tag changes, watched Buys inside their buy zone, and holdings near their stop-loss or tagged Sell. It is saved only in your browser; use Export / Import to back it up or move it."),
      h("h2", null, "Ranges"),
      h("ul", null,
        h("li", null, h("b", null, "Regular range: "), "the 10th to 90th percentile of all closing prices over the last 2 years."),
        h("li", null, h("b", null, "Outlier low / high: "), "the true lowest and highest close in those 2 years."),
        h("li", null, h("b", null, "Current swing: "), "the same percentiles over the last 3 months, a lighter band on the chart.")),
      h("h2", null, "What the model looks at"),
      p("Cycle position, trend & momentum (returns, moving averages, RSI), money flow (volume vs normal, up-day vs down-day volume, trade size), liquidity, risk (volatility, circuit hits, drawdown), relative strength vs market and sector, fundamentals (category, holdings, reserves), junk pattern (volume spikes, circuit runs, pumps, small paid-up capital) and similar past setups in the same share."),
      p("Market mood is shown as a banner but is not fed to the model: with two years of history the model would learn what the market happened to do rather than which shares beat others."),
      p("Mood levels: five market readings (4-week index move 30%, breadth 30%, risers vs fallers over 5 days 15%, 1-week index move 15%, turnover against its 6-month norm in the index's direction 10%) are each ranked against the last two years, blended, ranked again and smoothed over 3 days into a 0–100 score: better than that % of past sessions. Levels: Hostile (under 10), Weak (10–25), Soft (25–40), Neutral (40–60), Firm (60–75), Strong (75–90), Hot (90+). The level only changes once the score is 3 points past an edge, and the arrow shows the change over 5 sessions (±5 or more = improving / slipping). It is relative to the last two years, so it describes the market, not a forecast, and it does not change any Buy / Sell tag (those use breadth directly)."),
      h("h2", null, "Calendar effects"),
      p("Month-of-year effects, weekday effects (including Thursday, the last session before DSE's weekend) and a 2-year-cycle tilt were all tested as add-ons to the expected move. None made it more accurate on unseen periods, so they are shown for reference on the Track record page. The Sunday dip after the weekend appears as a timing tip."),
      h("h2", null, "How it stays honest"),
      p("A gradient-boosted decision-tree model is retrained monthly in the backtest using only data available at the time. Its odds are calibrated to match how often things actually happened over the full two years."),
      h("h2", null, "Bonus shares"),
      p("DSE caps daily moves at about 10%, so a larger overnight drop with an opening gap is treated as a record-date adjustment (bonus, dividend) and earlier prices are scaled so charts and ranges stay continuous."),
      h("h2", null, "Limits"),
      h("ul", null,
        h("li", null, "Only two years of data, so each calendar month and some cycles rest on very few samples."),
        h("li", null, "Fundamentals come from the latest weekly snapshot and are applied to the past as-is."),
        h("li", null, "It cannot see news, announcements or manipulation before it shows in the data."),
        h("li", null, "This is a research tool, not financial advice.")),
      h("h2", null, "Updates"),
      p("Twice each trading day (Sunday–Thursday): around 3:00 PM Dhaka (preliminary) and around 4:10 PM (final)."));
  }

  // ---------- Stock page
  // Volume-backed breakout and the nearest resistance zone (see analysis/features.py: breakout, resistance_zone)
  function brkCard(d) {
    const b = d.brk || {}, z = d.res, m = d.metrics, o = d.s;
    const state = b.state === "today" ? h("b", { class: "up" }, "Breakout today") : b.state === "recent" ? h("b", { class: "up" }, "Recent breakout, holding")
      : m.brk_dist20 > 0 ? h("b", null, "Above 20-day high, but no volume") : "None";
    const zoneTxt = !z ? "None within +30% (clear air)" :
      h("span", null, `Tk ${num(z.lo)}–${num(z.hi)} `, h("b", { class: z.near ? "down" : "" }, spct(z.dist)), ` · ${z.touches} touch${z.touches === 1 ? "" : "es"}${z.touches >= 3 ? " (strong)" : ""}`);
    const beforeTp = z && o.target_dist != null && z.dist < o.target_dist - 0.005;
    return h("div", { class: "card" }, h("h3", null, "Breakout, resistance & support"), h("div", { class: "kv" }, ...[
      ["Volume-backed breakout", state],
      ["Close vs previous 20-day high", spct(m.brk_dist20)],
      ["Turnover vs 20-session average", b.valx != null ? num(b.valx, 1) + "×" : "–"],
      b.level != null ? ["Level it cleared", `Tk ${num(b.level)}`] : null,
      ["Nearest resistance zone", zoneTxt],
      ["Nearest support zone", !d.sup ? "None within −30%" : `Tk ${num(d.sup.lo)}–${num(d.sup.hi)} ${spct(d.sup.dist)} · ${d.sup.touches} touch${d.sup.touches === 1 ? "" : "es"}${d.sup.touches >= 3 ? " (strong)" : ""}`],
      z ? ["Zone vs take-profit", beforeTp ? h("span", null, h("span", { class: "down" }, `before the take-profit (${spct(o.target_dist)}): may cap the move`),
        roomNote(o) ? h("div", { class: "small muted" }, roomNote(o)) : null) : "at or beyond the take-profit"] : null,
    ].filter(Boolean).flatMap(([k, v]) => [h("div", null, k), h("div", null, v)])),
      h("div", { class: "small muted", style: "margin-top:6px" }, "Breakout: close above the highest close of the previous 20 sessions on 2×+ the average turnover, closing in the upper half of the day's range; it keeps counting for 5 sessions while the price holds above that level. Resistance zone: swing highs of the last year (highest close within 10 sessions either side) within 3% of the nearest one above the price."));
  }
  // Smart money and retest, in full (see analysis/features.py: smart_money, retest)
  function flowCard(d) {
    const m = d.sm, t = d.rt, sp = d.spring, fc = HZ().flow_check || {}, ev = fc.every || {}, by = fc.buys || {};
    const kv = pairs => h("div", { class: "kv" }, pairs.filter(Boolean).flatMap(([k, v]) => [h("div", null, k), h("div", null, v)]));
    const smState = !m ? "Not enough history" : m.state === 2 ? h("b", { class: "up" }, `Strong accumulation, ${m.days} session${m.days === 1 ? "" : "s"} in a row`)
      : m.state === 1 ? h("b", { class: "up" }, `Accumulation, ${m.days} session${m.days === 1 ? "" : "s"} in a row`)
      : m.state === -1 ? h("b", { class: "down" }, `Distribution, ${m.days} session${m.days === 1 ? "" : "s"} in a row`) : "No clear footprint";
    const rtState = !t || !t.level ? "No volume breakout in the last year" : t.state === 1 ? h("b", { class: "up" }, "Retesting and holding")
      : t.state === -1 ? h("b", { class: "down" }, "Retest failed") : t.days > 30 ? "Breakout too old to retest (over 30 sessions)" : "Not retesting now";
    const row = (k, lbl) => {
      const e = ev[k], b = by[k];
      if (!e || !e.n) return null;
      return h("tr", { class: (m && SM_KEY[m.state] === k) || (t && RT_KEY[t.state] === k) || (sp && SP_KEY[sp.state] === k) ? "hl" : "" }, h("td", null, lbl), h("td", { class: "r" }, e.n.toLocaleString()),
        h("td", { class: "r" }, pct(e.target)), h("td", { class: "r" }, pct(e.stop)), h("td", { class: "r " + (e.vs >= 0 ? "up" : "down") }, spct(e.vs, 1)),
        h("td", { class: "r " + (b && b.n >= 100 ? (b.vs >= 0 ? "up" : "down") : "muted") }, b && b.n >= 100 ? spct(b.vs, 1) : "few"));
    };
    return h("div", { class: "card", style: "grid-column:1 / -1" }, h("h3", null, "Smart money & retest"),
      kv([
        ["Smart money (last 20 sessions)", smState],
        m ? ["Net turnover on up vs down days", h("span", { class: m.flow >= 0 ? "up" : "down" }, `${spct(m.flow, 0)} of all turnover`)] : null,
        m ? ["Money flow (closes near high vs low)", spct(m.cmf, 0)] : null,
        m ? ["Turnover vs 6-month norm", m.volx != null ? `${num(m.volx, 1)}×` : "–"] : null,
        m ? ["Trade size vs usual", m.sizex != null ? `${num(m.sizex, 1)}×` : "–"] : null,
        m ? ["Price box (20 sessions)", `${pct(m.box)} high to low · ${spct(m.move, 1)} overall`] : null,
        ["Breakout after accumulation", sp ? h("b", { class: "up" }, sp.state === 2 ? "Today" : `${sp.date || sp.days + " sessions ago"}, holding`) : "No"],
        ["Retest", rtState],
        t && t.level ? ["Breakout level", `Tk ${num(t.level)} · ${t.date || t.days + " sessions ago"} · close ${spct(t.dist, 1)} vs it`] : null,
        t && t.peak ? ["Highest close since", `Tk ${num(t.peak)}`] : null,
      ]),
      m && m.text ? h("p", { class: "small", style: "margin:8px 0 0" }, m.text) : null,
      t && t.text ? h("p", { class: "small", style: "margin:6px 0 0" }, t.text, d.s && d.s.retest_down ? h("b", { class: "down" }, " Ranked lower among Buys.") : null) : null,
      sp && sp.text ? h("p", { class: "small", style: "margin:6px 0 0" }, sp.text) : null,
      ev.all ? h("details", { class: "small", style: "margin-top:8px" }, h("summary", null, "How these readings did before"),
        h("div", { class: "tbl-wrap" }, h("table", { class: "tbl small" }, h("thead", null, h("tr", null, h("th", null, "Reading"), h("th", { class: "r" }, "Cases"), h("th", { class: "r" }, "Take-profit first"),
          h("th", { class: "r" }, "Stop first"), h("th", { class: "r" }, "Month vs avg share"), h("th", { class: "r" }, "Buys: vs other Buys"))),
          h("tbody", null, row("all", "Any share"), row("strong", "Strong accumulation"), row("accum", "Accumulation"), row("distrib", "Distribution"),
            row("spring", "Breakout after accumulation (day)"), row("spring_hold", "… still holding (next 4 days)"),
            row("retest", "Retest holding"), row("failed", "Retest failed")))),
        h("p", { class: "muted" }, "Each case is a share on a day with that reading, traded with that day's plan (its own take-profit and stop, up to 20 sessions). ",
          "\"Month vs avg share\" compares its result with the average share bought the same day, so a good or bad market doesn't flatter it. ",
          "So far none of these readings beat the average share by much: they describe what the money is doing, they are not a buy signal on their own. ",
          "A failed retest has done worst, so a Buy with one is ranked lower among Buys (it keeps its tag). The others are not used in the tag or ranking.")) : null,
      h("div", { class: "small muted", style: "margin-top:6px" },
        "Accumulation: over the last 20 sessions the price stayed in a box under 12% tall (between −5% and +8% overall), turnover ran above its 6-month norm, and at least 20% more turnover came on up days than on down days. Strong: also closes mostly near the day's high and bigger trades than usual. Distribution is the mirror. Each is flagged only after it has held 3 sessions in a row, and only while closes are not mostly near the day's low (buying) or high (selling). ",
        "Retest: after a volume-backed breakout 3–30 sessions ago the price ran 3%+ above the level it cleared, then today's low came back to within 3% of it and it closed no more than 1% under it. Failed: it closed 3%+ under that level in the last 5 sessions. ",
        "Breakout after accumulation: a volume-backed breakout with smart-money accumulation flagged in the 20 sessions before it; it keeps showing for 5 sessions while the price holds above the level."));
  }
  async function viewStock(sym) {
    let d = S.cache[sym];
    if (!d) {
      const res = await fetch(`data/stocks/${encodeURIComponent(sym)}.json`, { cache: "no-cache" });
      if (!res.ok) return h("div", null, h("a", { class: "back", href: "#top" }, "← Back"), h("p", null, `No data for ${sym}.`));
      d = S.cache[sym] = await res.json();
    }
    const m = d.metrics, info = d.info, L = d.levels, o = d.s;
    const priceBox = h("div"), volBox = h("div"), histBox = h("div");
    const kv = pairs => h("div", { class: "kv" }, pairs.flatMap(([k, v]) => [h("div", null, k), h("div", null, v)]));
    const c = Object.entries(d.contrib.short).sort((a, b) => Math.abs(b[1]) - Math.abs(a[1]));
    const mx = Math.max(4, ...c.map(x => Math.abs(x[1])));
    const rangeBtns = h("div", { class: "chips", style: "margin-bottom:8px" },
      [["3M", 63], ["6M", 125], ["1Y", 250], ["2Y", 500]].map(([lbl, n]) =>
        h("button", { class: "chip", style: n === S.range ? "border-color:var(--ink);font-weight:700" : "", onclick: () => { S.range = n; route(); } }, lbl)));
    const legTxt = d.leg === 1 ? "Rising" : d.leg === -1 ? "Falling" : "No clear swing";
    const out = h("div", null,
      h("a", { class: "back", href: "#top", onclick: e => { if (history.length > 1) { e.preventDefault(); history.back(); } } }, "← Back"),
      patBar(d, 4),
      h("div", { class: "hero" },
        h("div", null, h("h1", null, d.sym, " ", starBtn(d.sym)), h("div", { class: "muted" }, `${d.sector} · Category ${d.cat}`), h("div", null, entryFlag(d), " ", breakFlag(d), " ", flowFlags(d), " ", tags(d))),
        h("div", { style: "text-align:right" }, h("div", { class: "price num" }, num(d.close)), h("div", { class: d.chg >= 0 ? "up" : "down" }, spct(d.chg) + " today"))),
      h("div", { class: "grid two" },
        h("div", { class: "card decision" },
          h("div", { class: "dh" }, h("div", null, h("h3", null, `Next month · until ${SELLBY()}`), h("div", { class: "small muted" }, `Take-profit ${spct(o.target_dist)} · stop ${spct(-o.stop_dist)} · up to 20 trading days`)), badge(o.verdict)),
          expBlock(o, d),
          d.entry && entryFlag(d) ? h("div", { class: "small entryline " + d.entry.lab }, entryFlag(d), " ", d.entry.text) : null,
          h("div", null, phaseChip(o)), h("div", { class: "journey" }, o.journey),
          bs(o, true),
          h("div", { style: "display:flex;gap:22px;flex-wrap:wrap" }, moveStat(o), confStat(o), stat("rank", `${o.rank} / ${S.summary.universe}`))),
        tagPanel(o)),
      h("div", { style: "margin-top:12px" }, planCard(d)),
      h("div", { class: "grid two", style: "margin-top:12px" }, patCard(d)),
      h("h2", null, "The journey so far, and the expected path"),
      rangeBtns,
      h("div", { class: "legend" },
        h("span", null, h("i", { style: `background:${css("--ink")}` }), "Close (adjusted for bonus shares)"),
        h("span", null, h("i", { class: "area", style: `background:${css("--s2")};opacity:.22` }), "Current swing (3 months)"),
        h("span", null, h("i", { class: "area", style: `background:${css("--range")};opacity:.28` }), "Regular range (2 yrs, 10th–90th pct)"),
        h("span", null, h("i", { style: `background:${css("--muted")}` }), "Outlier low / high (2 yrs)"),
        d.res ? h("span", null, h("i", { class: "area", style: `background:${css("--sell")};opacity:.3` }), "Resistance zone") : null,
        h("span", null, h("i", { class: "dot", style: `background:${css("--buy")}` }), "Swing low"),
        h("span", null, h("i", { class: "dot", style: `background:${css("--sell")}` }), "Swing high"),
        h("span", null, h("i", { class: "area", style: `background:${o.verdict === "Sell" ? css("--sell") : css("--buy")};opacity:.3` }), "Plan: take-profit and stop-loss until " + SELLBY())),
      h("div", { class: "card" }, priceBox, h("div", { class: "small muted", style: "margin-top:10px" }, "Volume (green = up day, red = down day)"), volBox),
      h("div", { class: "grid two", style: "margin-top:12px" },
        h("div", { class: "card" }, h("h3", null, "The cycle"), kv([
          ["Regular range (2 yrs)", `${tk(L.p10_all)} – ${tk(L.p90_all)}`],
          ["Outlier low / high (2 yrs)", `${tk(L.min_all)} / ${tk(L.max_all)}`],
          ["Current swing range (3 months)", `${tk(L.p10_60)} – ${tk(L.p90_60)}`],
          ["Position in regular range", pct(m.band_all)],
          ["Room to regular high", spct(d.up_room)],
          ["Drop to 2-year low", spct(d.down_risk == null ? null : -d.down_risk)],
          ["Longer swing (since last big turn)", `${legTxt}${d.leg_days != null ? ", day " + d.leg_days : ""}`],
          ["Typical rise", m.up_len != null ? `${Math.round(m.up_len)} days, ${spct(m.up_pct, 0)}` : "–"],
          ["Typical fall", m.dn_len != null ? `${Math.round(m.dn_len)} days, ${spct(m.dn_pct, 0)}` : "–"],
          ["Completed swings / regularity", `${m.n_legs ?? "–"} / ${m.regularity != null ? pct(m.regularity) : "–"}`],
        ])),
        brkCard(d),
        flowCard(d),
        h("div", { class: "card" }, h("h3", null, "How the outlook changed"),
          h("div", { class: "small muted", style: "margin-bottom:4px" }, "Lead (take-profit chance minus stop chance, points) over the last 3 months"),
          histBox,
          h("div", { class: "chips small", style: "margin-top:6px" }, (() => {
            const hv = d.history.short, out = [];
            for (let i = 0; i < hv.dates.length; i++) if (!i || hv.verdict[i] !== hv.verdict[i - 1]) out.push([hv.dates[i], hv.verdict[i]]);
            return out.slice(-4).map(([dt, v]) => h("span", null, Charts.fmtDate(dt), " ", badge(v)));
          })()))),
      h("div", { class: "grid two", style: "margin-top:12px" },
        h("div", { class: "card" }, h("h3", null, "What moved the score"),
          h("div", { class: "small muted", style: "margin-bottom:6px" }, "Points each angle adds towards Buy (green) or Sell (red)"),
          c.map(([a, v]) => h("div", { class: "contrib" }, h("div", null, a),
            h("div", { class: "bar" }, h("div", { class: "mid" }), h("span", { class: v >= 0 ? "pos" : "neg", style: `width:${(Math.abs(v) / mx) * 50}%` })),
            h("div", { class: "num small", style: "text-align:right" }, (v > 0 ? "+" : "") + v.toFixed(1))))),
        h("div", { class: "card" }, h("h3", null, "Money flow & risk"), kv([
          ["This week / 4 weeks", `${spct(m.ret5)} / ${spct(m.ret20)}`],
          ["Vs market / sector (4 wks)", `${spct(m.rel_mkt20)} / ${spct(m.rel_sec20)}`],
          ["Volume vs normal (5 days)", m.vol_ratio5 != null ? Math.exp(m.vol_ratio5).toFixed(1) + "×" : "–"],
          ["Up-day vs down-day volume", m.updown_vol != null ? Math.exp(m.updown_vol).toFixed(1) + "×" : "–"],
          ["Average trade size vs normal", m.trade_size != null ? Math.exp(m.trade_size).toFixed(1) + "×" : "–"],
          ["RSI (14)", m.rsi != null ? Math.round(m.rsi) : "–"],
          ["Daily swing (4 wks)", pct(m.vol20, 1)],
          ["Usual reach of the day's high (4 wks)", m.reach20 != null ? "+" + pct(m.reach20, 1) : "–"],
          ["Days the high reached +5% (4 wks)", m.reach5_hits20 ?? "–"],
          ["Upper-circuit hits (4 wks)", m.uc_hits20 ?? "–"],
          ["Median turnover", d.liq != null ? `Tk ${num(d.liq, 1)} mn/day` : "–"],
          ["Junk score", pct(m.junk_score)],
        ]))),
      h("div", { class: "grid two", style: "margin-top:12px" },
        h("div", { class: "card" }, h("h3", null, "Similar past setups"),
          d.analogs.short.length ? h("div", null,
            h("div", { class: "small muted", style: "margin:4px 0" }, `The ${d.analogs.short.length} most similar earlier days in ${d.sym} and the month after`),
            h("div", { class: "chips" }, d.analogs.short.map(a => h("span", { class: "chip", style: "cursor:default" }, Charts.fmtDate(a.date) + " ",
              h("b", { class: a.ret >= 0 ? "up" : "down" }, spct(a.ret))))),
            h("div", { class: "small", style: "margin-top:4px" }, `Average ${spct(m.analog_ret_short)}, ${pct(m.analog_win_short)} rose`))
            : h("div", { class: "empty small" }, "Not enough history yet")),
        h("div", { class: "card" }, h("h3", null, "Company snapshot"), kv([
          ["Category", info.market_category], ["Paid-up capital", d.paidup ? `${cr(d.paidup_cr)} · ${d.paidup} paid-up (${PAIDUP_RANGE[d.paidup]})` : "–"],
          ["Free float (held by the public)", d.float_cr != null ? `${cr(d.float_cr)} · ${num(info.public_pct, 1)}% of paid-up` : "–"],
          ["Market cap", `Tk ${num(info.market_cap_mn, 0)} mn`], ["Face value", num(info.face_value, 0)],
          ["Reserves", `Tk ${num(info.reserve_mn, 0)} mn`],
          ["Sponsor / Govt", `${num(info.sponsor_pct, 1)}% / ${num(info.govt_pct, 1)}%`],
          ["Institute / Foreign / Public", `${num(info.institute_pct, 1)}% / ${num(info.foreign_pct, 1)}% / ${num(info.public_pct, 1)}%`],
          ...d.actions.map(a => [`Bonus/dividend reset ${Charts.fmtDate(a.date)}`, `≈${a.pct}%`]),
        ]))));

    requestAnimationFrame(() => {
      const s = d.series, n = s.dates.length, from = Math.max(0, n - S.range);
      const cut = a => a.slice(from);
      const dates = cut(s.dates);
      const at = new Map(s.dates.map((x, i) => [x, i]));
      const markers = d.pivots.map(p => ({ i: at.get(p.date) - from, v: p.price, color: p.kind > 0 ? css("--sell") : css("--buy") })).filter(p => p.i >= 0);
      Charts.line(priceBox, {
        dates, height: 320, label: `${d.sym} price`, yFormat: v => num(v, v < 10 ? 2 : 1),
        bands: [
          { lo: cut(s.p10_all), hi: cut(s.p90_all), color: css("--range"), opacity: 0.16, name: "Regular range", order: 3 },
          { lo: cut(s.p10_60), hi: cut(s.p90_60), color: css("--s2"), opacity: 0.12, name: "Current swing", order: 2, strong: true },
          ...(d.res ? [(() => {                     // nearest resistance zone, drawn over the last 3 months (adjusted prices)
            const k = s.close[n - 1] / d.close, z = i => (n - 1 - i < 63 ? 1 : null);
            return { lo: cut(s.close.map((_, i) => z(i) && d.res.lo * k)), hi: cut(s.close.map((_, i) => z(i) && d.res.hi * k)),
              color: css("--sell"), opacity: 0.18, name: "Resistance zone" };
          })()] : []),
        ],
        series: [
          { name: "Outlier high", values: cut(s.max_all), color: css("--muted"), width: 1, endLabel: false },
          { name: "Outlier low", values: cut(s.min_all), color: css("--muted"), width: 1, endLabel: false },
          { name: "Close", values: cut(s.close), color: css("--ink"), width: 2, endLabel: false, order: 1, strong: true },
        ],
        markers,
        lastPrice: { value: s.close[n - 1], text: num(s.close[n - 1], s.close[n - 1] < 10 ? 2 : 1) },
        projection: { steps: 20, from: s.close[n - 1], mid: s.close[n - 1],
          lo: s.close[n - 1] * (1 - o.plan.risk_pct), hi: s.close[n - 1] * (1 + o.plan.reward_pct),
          color: o.verdict === "Sell" ? css("--sell") : css("--buy"), label: SELLBY(), text: `TP Tk ${num(o.plan.take_profit)}` },
      });
      const cl = s.close;
      Charts.columns(volBox, {
        dates, height: 100, name: "Volume", color: css("--muted"), values: cut(s.volume), fmt: v => Math.round(v).toLocaleString(),
        yFormat: v => v >= 1e6 ? (v / 1e6).toFixed(1) + "M" : v >= 1e3 ? Math.round(v / 1e3) + "K" : v,
        colors: cut(cl.map((x, i) => i && x < cl[i - 1] ? css("--sell") : css("--buy"))),
      });
      const hs = d.history.short;
      Charts.line(histBox, {
        dates: hs.dates, height: 200, label: "Outlook history", yFormat: v => Math.round(v),
        series: [{ name: "Lead (points)", values: hs.exp.map(v => v == null ? null : v * 100), color: css("--s1"), fmt: v => v.toFixed(0) }],
      });
    });
    return out;
  }

  // ---------- My stocks
  function addHolding(sym, qty, price) {
    MY.holdings.push({ sym, qty: Math.max(1, Math.round(qty)), price: +price, date: S.summary.asof });
    mySave();
  }
  function holdingAdvice(hd, r) {
    const o = r.s, p = o.plan, pnl = r.close / hd.price - 1;
    const tp = Math.max(hd.price * (1 + GOAL()), p.take_profit), sl = p.stop;
    if (r.close >= tp) return ["good", `Up ${spct(pnl)}: take-profit reached (Tk ${num(tp)}). Sell`];
    if (r.close <= sl * 1.01) return ["bad", `At or near its stop-loss (Tk ${num(sl)}). Exit`];
    if (o.verdict === "Sell") return ["bad", `Sell: more likely to fall to its stop (Tk ${num(sl)}) than reach its take-profit first (${pct(o.stop_p)} vs ${pct(o.hit)})`];
    if (o.verdict === "Buy") return ["good", `Hold: still a Buy. Take profit at Tk ${num(tp)}, stop Tk ${num(sl)}`];
    return ["info", `Hold: Neutral. Take profit at Tk ${num(tp)} (at least +5% on your price), stop Tk ${num(sl)}`];
  }
  function changes() {
    const asof = S.summary.asof;
    const syms = [...new Set([...Object.keys(MY.watch), ...MY.holdings.map(x => x.sym)])].filter(x => S.bySym[x]);
    let stored = [];
    if (MY.changes && MY.changes.asof === asof) stored = MY.changes.items;
    else {
      const prev = (MY.seen && MY.seen.tags) || {};
      for (const sym of syms) {
        const t = S.bySym[sym].s.verdict;
        if (prev[sym] && prev[sym] !== t) stored.push({ sym, kind: t === "Buy" ? "good" : t === "Sell" ? "bad" : "info", text: `tag changed ${prev[sym]} → ${t}` });
      }
      MY.seen = { asof, tags: Object.fromEntries(syms.map(x => [x, S.bySym[x].s.verdict])) };
      MY.changes = { asof, items: stored };
      store(MY_KEY, JSON.stringify(MY));
    }
    const live = [];
    for (const sym of Object.keys(MY.watch)) {
      const r = S.bySym[sym]; if (!r) continue;
      const p = r.s.plan;
      if (r.s.verdict === "Buy" && r.close >= p.entry_lo && r.close <= p.entry_hi) live.push({ sym, kind: "good", text: `is a Buy and inside its buy zone (Tk ${num(p.entry_lo)}–${num(p.entry_hi)})` });
    }
    for (const hd of MY.holdings) {
      const r = S.bySym[hd.sym]; if (!r) continue;
      const [kind, text] = holdingAdvice(hd, r);
      if (kind === "bad") live.push({ sym: hd.sym, kind, text: text.charAt(0).toLowerCase() + text.slice(1) });
    }
    return stored.concat(live);
  }
  function viewMine() {
    const s = S.summary;
    const alerts = changes();
    const watch = Object.entries(MY.watch).filter(([x]) => S.bySym[x]);
    const symIn = h("input", { list: "symlist", placeholder: "Symbol", "aria-label": "Symbol", style: "width:140px;text-transform:uppercase" });
    const qtyIn = h("input", { type: "number", min: "1", placeholder: "Shares", "aria-label": "Number of shares", style: "width:110px" });
    const priceIn = h("input", { type: "number", min: "0", step: "0.1", placeholder: "Buy price", "aria-label": "Buy price", style: "width:120px" });
    const msg = h("span", { class: "small muted" });
    const add = () => {
      const sym = symIn.value.trim().toUpperCase();
      if (!S.bySym[sym]) { msg.textContent = `“${sym}” isn't a listed share.`; return; }
      if (!(+qtyIn.value > 0) || !(+priceIn.value > 0)) { msg.textContent = "Enter the number of shares and your buy price."; return; }
      addHolding(sym, +qtyIn.value, +priceIn.value); route();
    };
    symIn.addEventListener("change", () => { const r = S.bySym[symIn.value.trim().toUpperCase()]; if (r && !priceIn.value) priceIn.value = r.close; });
    const capIn = h("input", { type: "number", min: "1000", step: "1000", value: MY.capital, "aria-label": "Your capital in Taka" });
    const riskIn = h("input", { type: "number", min: "0.1", max: "10", step: "0.1", value: MY.risk, "aria-label": "Risk per trade in percent" });
    const saveSettings = () => { MY.capital = Math.max(1000, +capIn.value || 0); MY.risk = Math.min(10, Math.max(0.1, +riskIn.value || 1)); mySave(); };
    capIn.addEventListener("change", saveSettings); riskIn.addEventListener("change", saveSettings);
    let invested = 0, value = 0;
    MY.holdings.forEach(hd => { const r = S.bySym[hd.sym]; invested += hd.qty * hd.price; value += hd.qty * (r ? r.close : hd.price); });
    const fileIn = h("input", { type: "file", accept: "application/json", style: "display:none", onchange: e => {
      const f = e.target.files[0]; if (!f) return;
      f.text().then(t => { const x = JSON.parse(t); MY = { ...MY, watch: x.watch || {}, holdings: x.holdings || [], capital: x.capital || MY.capital, risk: x.risk || MY.risk }; mySave(); route(); })
        .catch(() => { msg.textContent = "That file couldn't be read."; });
    } });
    return h("div", null,
      h("h1", null, "My stocks"),
      h("p", { class: "sub" }, "Your watchlist and holdings, checked against today's tags and trade plans. Saved in this browser only: use Export to keep a backup or move to another device."),
      h("div", { class: "card", style: "margin-bottom:12px" }, h("h3", null, "What changed · data to " + Charts.fmtDate(s.asof)),
        alerts.length ? h("ul", { class: "alerts" }, alerts.map(a => h("li", { class: "al-" + a.kind, onclick: () => go(a.sym) }, h("b", null, a.sym), " ", a.text)))
          : h("div", { class: "empty small" }, watch.length || MY.holdings.length ? "Nothing new since your last visit." : "Star shares (☆) or add holdings below, and changes will show up here after each update.")),
      h("h2", null, `Holdings (${MY.holdings.length})`),
      MY.holdings.length ? h("div", { class: "grid tiles", style: "margin-bottom:10px" },
        tile("Invested", `Tk ${Math.round(invested).toLocaleString()}`), tile("Value now", `Tk ${Math.round(value).toLocaleString()}`),
        tile("Profit / loss", `${value >= invested ? "+" : "−"}Tk ${Math.abs(Math.round(value - invested)).toLocaleString()}`, spct(invested ? value / invested - 1 : 0), value >= invested ? "up" : "down")) : null,
      h("div", { class: "filters" }, symIn, qtyIn, priceIn, h("button", { class: "chip", type: "button", onclick: add }, "＋ Add holding"), msg,
        h("datalist", { id: "symlist" }, s.stocks.map(r => h("option", { value: r.sym })))),
      MY.holdings.length ? h("div", { class: "tbl-wrap" }, h("table", null,
        h("thead", null, h("tr", null, ["Share", "Shares", "Bought at", "Now", "P/L", "Tag", "What to do", ""].map((c, i) => h("th", { class: i >= 1 && i <= 4 ? "r" : "" }, c)))),
        h("tbody", null, MY.holdings.map((hd, i) => {
          const r = S.bySym[hd.sym];
          if (!r) return h("tr", null, h("td", null, hd.sym), h("td", { colspan: 7, class: "muted" }, "No longer listed"));
          const pnl = r.close / hd.price - 1, [kind, adv] = holdingAdvice(hd, r);
          return h("tr", { onclick: () => go(hd.sym) }, h("td", null, h("b", null, hd.sym)), h("td", { class: "r" }, hd.qty.toLocaleString()),
            h("td", { class: "r" }, num(hd.price)), h("td", { class: "r" }, num(r.close)),
            h("td", { class: "r " + (pnl >= 0 ? "up" : "down") }, `${spct(pnl)} (Tk ${Math.round((r.close - hd.price) * hd.qty).toLocaleString()})`),
            h("td", null, badge(r.s.verdict)), h("td", { class: "adv adv-" + kind, style: "white-space:normal;min-width:260px" }, adv),
            h("td", null, h("button", { class: "chip", type: "button", title: "Remove", onclick: e => { e.stopPropagation(); MY.holdings.splice(i, 1); mySave(); route(); } }, "✕")));
        })))) : h("div", { class: "empty small" }, "No holdings yet."),
      h("h2", null, `Watchlist (${watch.length})`),
      watch.length ? h("div", { class: "tbl-wrap" }, h("table", null,
        h("thead", null, h("tr", null, ["Share", "Price", "Tag", "TP / stop odds", "Journey", "Plan", "Since you added", ""].map((c, i) => h("th", { class: i === 1 || i === 3 ? "r" : "" }, c)))),
        h("tbody", null, watch.map(([sym, w]) => {
          const r = S.bySym[sym], o = r.s, p = o.plan;
          return h("tr", { onclick: () => go(sym) }, h("td", null, h("b", null, sym)), h("td", { class: "r" }, num(r.close)),
            h("td", null, badge(o.verdict)), h("td", { class: "r" }, `${pct(o.hit)} / ${pct(o.stop_p)}`), h("td", null, o.phase),
            h("td", { class: "small", style: "white-space:normal;min-width:220px" }, o.verdict === "Sell" ? "Avoid" : `Buy ${num(p.entry_lo)}–${num(p.entry_hi)}, sell at ${num(p.take_profit)} or ${num(p.stop)}, else by ${p.sell_by}`),
            h("td", { class: "small muted" }, w.tag && w.tag !== o.verdict ? `${w.tag} → ${o.verdict}` : `added ${Charts.fmtDate(w.added)}`),
            h("td", null, starBtn(sym)));
        })))) : h("div", { class: "empty small" }, "Tap ☆ on any share to watch it."),
      h("h2", null, "Position sizing"),
      h("div", { class: "card" },
        h("div", { class: "sizer" }, h("label", null, "Your capital (Tk) ", capIn), h("label", null, "Risk per trade (%) ", riskIn)),
        h("p", { class: "small muted", style: "margin-bottom:0" }, "Each trade plan sizes the position so that hitting the stop-loss costs about this % of your capital, capped at 15% of capital per share and 10% of the share's daily turnover. 1% is a common, cautious choice.")),
      h("h2", null, "Backup"),
      h("div", { class: "chips" },
        h("button", { class: "chip", type: "button", onclick: () => {
          const blob = new Blob([JSON.stringify({ watch: MY.watch, holdings: MY.holdings, capital: MY.capital, risk: MY.risk }, null, 2)], { type: "application/json" });
          const a = h("a", { href: URL.createObjectURL(blob), download: `dse-my-stocks-${s.asof}.json` }); document.body.appendChild(a); a.click(); a.remove();
        } }, "⤓ Export"),
        h("button", { class: "chip", type: "button", onclick: () => fileIn.click() }, "⤒ Import"), fileIn));
  }

  // ---------- routing
  const TABS = [["top", "Top picks"], ["mine", "My stocks"], ["all", "All shares"], ["sectors", "Sectors"], ["track", "Track record"], ["live", "Live record"], ["bottom", "Bottom picks"], ["portfolio", "Portfolio"], ["vport", "Volume portfolio"], ["bport", "Bottom portfolio"], ["season", "Seasonality"], ["how", "How it works"]];
  async function route() {
    const hash = decodeURIComponent(location.hash.slice(1)) || "top";
    const [view, arg] = hash.split("/");
    document.querySelectorAll("nav.tabs a").forEach(a => a.classList.toggle("on", a.dataset.v === view));
    let node;
    try {
      if (view === "s" && arg) node = await viewStock(arg);
      else if (view === "sectors") node = viewSectors();
      else if (view === "mine") node = viewMine();
      else if (view === "all") node = viewAll();
      else if (view === "track") node = viewTrack();
      else if (view === "live") node = await viewLive();
      else if (view === "portfolio") node = await viewPortfolio(arg);
      else if (view === "vport") node = await viewVolPort(arg);
      else if (view === "bottom") node = await viewBottom();
      else if (view === "bport") node = await viewPortfolio(arg, PCFG.bottom);
      else if (view === "how") node = viewHow();
      else if (view === "season") node = await viewSeason();
      else node = viewTop();
    } catch (e) {
      console.error(e);
      node = h("div", { class: "note" }, "This page couldn't be shown. Please refresh (Ctrl+Shift+R on a computer). " +
        "If it keeps happening, the site may be mid-update; try again in a few minutes.");
    }
    const a = app(); a.textContent = ""; a.appendChild(node);
    if (S.lastHash !== hash) window.scrollTo(0, 0);
    S.lastHash = hash;
  }

  // ---------- Header search: on every page; prefix matches first, Enter opens the top hit
  function findShares(q, n) {
    q = q.trim().toUpperCase().replace(/[^A-Z0-9]/g, "");
    if (!q) return [];
    const flat = sym => sym.replace(/[^A-Z0-9]/g, "");
    const scoreOf = sym => { const f = flat(sym); return f === q ? 0 : f.startsWith(q) ? 1 : f.includes(q) ? 2 : 9; };
    return S.summary.stocks.map(r => [scoreOf(r.sym), r]).filter(x => x[0] < 9)
      .sort((a, b) => a[0] - b[0] || a[1].sym.length - b[1].sym.length || a[1].sym.localeCompare(b[1].sym))
      .slice(0, n).map(x => x[1]);
  }
  function headerSearch() {
    const input = document.getElementById("hsearch"), list = document.getElementById("hsearch-list");
    let hits = [], sel = 0;
    if (matchMedia("(max-width: 640px)").matches) input.placeholder = "Find a share, e.g. BRACBANK";
    const close = () => { list.hidden = true; list.textContent = ""; };
    const open = sym => { input.value = ""; close(); input.blur(); go(sym); };
    const paint = () => {
      list.textContent = "";
      if (!input.value.trim()) return close();
      list.hidden = false;
      if (!hits.length) return list.appendChild(h("div", { class: "hs-empty" }, `No share matches “${input.value.trim()}”`));
      hits.forEach((r, i) => list.appendChild(h("div", { class: "hs-item" + (i === sel ? " on" : ""), role: "option",
        onmousedown: e => { e.preventDefault(); open(r.sym); } },
        h("span", { class: "hs-sym" }, r.sym), badge(r.s.verdict),
        h("span", { class: "hs-sec small muted" }, r.sector),
        h("span", { class: "hs-px num" }, num(r.close), " ", h("span", { class: "small " + (r.chg >= 0 ? "up" : "down") }, spct(r.chg))))));
    };
    input.addEventListener("input", () => { hits = findShares(input.value, 8); sel = 0; paint(); });
    input.addEventListener("focus", () => { if (input.value.trim()) paint(); });
    input.addEventListener("blur", () => setTimeout(close, 150));
    input.addEventListener("keydown", e => {
      if (e.key === "ArrowDown" && hits.length) { sel = (sel + 1) % hits.length; paint(); e.preventDefault(); }
      else if (e.key === "ArrowUp" && hits.length) { sel = (sel - 1 + hits.length) % hits.length; paint(); e.preventDefault(); }
      else if (e.key === "Enter" && hits.length) { open(hits[sel].sym); e.preventDefault(); }
      else if (e.key === "Escape") { input.value = ""; close(); input.blur(); }
    });
    document.addEventListener("keydown", e => {
      const t = e.target, typing = t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.tagName === "SELECT" || t.isContentEditable);
      if (e.key === "/" && !typing && !e.ctrlKey && !e.metaKey) { e.preventDefault(); input.focus(); }
    });
    document.getElementById("fab-search").addEventListener("click", () => {
      window.scrollTo(0, 0); input.focus();
    });
  }

  function setTheme(t, save) {
    if (t === "auto") document.documentElement.removeAttribute("data-theme");
    else document.documentElement.setAttribute("data-theme", t);
    if (save) store("theme2", t);
    const btn = document.getElementById("theme");
    btn.textContent = { auto: "◐ Auto", light: "☀ Light", dark: "☾ Dark" }[t];
    btn.setAttribute("aria-label", `Theme: ${t} (click to change)`);
  }

  async function init() {
    // A saved choice wins; with none, phones start light (not dark), computers follow the system setting.
    setTheme(load("theme2") || (matchMedia("(max-width: 640px)").matches ? "light" : "auto"));
    document.getElementById("theme").addEventListener("click", () => {
      const cur = document.documentElement.getAttribute("data-theme") || "auto";
      setTheme(cur === "auto" ? "light" : cur === "light" ? "dark" : "auto", true); route();
    });
    const nav = document.querySelector("nav.tabs");
    TABS.forEach(([v, label]) => nav.appendChild(h("a", { href: "#" + v, "data-v": v, class: v === "portfolio" ? "nav-port" : v === "vport" ? "nav-vport" : v === "bottom" || v === "bport" ? "nav-bottom" : v === "season" ? "nav-season" : null }, label)));
    try {
      const [s, t] = await Promise.all([
        fetch("data/summary.json", { cache: "no-cache" }).then(r => r.json()),
        fetch("data/track.json", { cache: "no-cache" }).then(r => r.json()),
      ]);
      if (!s.horizons || !s.horizons.short || s.horizons.long) throw new Error("unexpected data format");
      S.summary = s; S.track = t;
      s.stocks.forEach(r => { S.bySym[r.sym] = r; });
      document.getElementById("asof").textContent =
        `Data to ${Charts.fmtDate(s.asof)} · ${s.run === "prelim" ? "preliminary (3 PM)" : "final"} · updated ${s.generated} Dhaka`;
    } catch (e) {
      app().textContent = "Could not load the data. Please refresh in a minute (Ctrl+Shift+R); the site may be mid-update.";
      return;
    }
    navCount();
    headerSearch();
    window.addEventListener("hashchange", route);
    let rt, lastW = window.innerWidth;
    window.addEventListener("resize", () => {
      if (window.innerWidth === lastW) return;   // ignore mobile address-bar height changes
      lastW = window.innerWidth; clearTimeout(rt); rt = setTimeout(route, 200);
    });
    route();
  }
  init();
})();
