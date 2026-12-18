"""
Score every DSE share for the next month (20 trading days, e.g. 1 Oct -> 1 Nov) and
build the website data.

    python analyze.py                 # full run, writes site/data/
    python analyze.py --run prelim    # label the page as the 3 PM preliminary update

The plan is a race: buy today, sell at the share's own take-profit (at least +5%, up to its
nearest resistance; a resting sell order, so the day's high counts) or at its own stop-loss (from
its supports and volatility, on a close), whichever comes first, or at the end of the month. For each share:
- calibrated chances that the target comes first / the stop comes first / neither
- expected trade result (commission not counted)
- tag from fixed levels: Buy when the lead (target-first minus stop-first chance) is +15 or
  more (+25 for junk shares), the price is below its 2-year average and the share is not
  Turning down, plus the falling-share and market-mood checks; Sell when the stop is more likely first while the price is at or
  above its 2-year average, or the price is 20%+ above that average without a +15 lead
- journey, trade plan (buy zone, target, stop, sell-by date) and projected range

Everything is checked walk-forward on periods the model never saw, and today's scores
are appended to data/signals.csv (a forward record the model can never revise).
"""

import argparse
import os
import time
import warnings

import numpy as np
import pandas as pd

from analysis import backtest, bottom, expected as E, features, model, pickrank, portfolio, prep, report, scorecard, seasonal, spikes, volport

SITE_DATA = "site/data"
SIGNALS_CSV = "data/signals.csv"
SIGNAL_COLS = ["date", "symbol", "horizon", "buy", "sell", "move", "direction", "exp", "hit", "phase", "conf", "verdict", "rank",
               "price", "take_profit", "stop", "sell_by", "rank_old", "rank_new"]   # the plan as shown that day, so each call can be scored later
SCORECARD_CSV = "data/scorecard.csv"
PORTFOLIO_CSV = "data/portfolio.csv"
SPIKES_CSV = "data/spike_study.csv"
VOLPORT_CSV = "data/volume_portfolio.csv"
BOTTOM_CSV = "data/bottom_portfolio.csv"
BUCKETS = ([-9, 0, 0.1, 0.2, 0.3, 9], ["Below 0 (stop more likely)", "0 to +10 pts", "+10 to +20 pts", "+20 to +30 pts", "+30 pts or more"])


def log(msg, t0=[time.time()]):
    print(f"[{time.time() - t0[0]:6.1f}s] {msg}", flush=True)


RETEST_PENALTY = 0.10   # lead points taken off a Buy's ranking when its breakout retest failed
CHASE_PENALTY = 0.10    # ... and when it is Chasing today (up 8%+, or 2x+ volume on a 2%+ up day; patterns.chasing_wide)


def build_table(t, panel_day, goal, flat_avg):
    """Day table (buy = target-first chance, sell = stop-first chance) -> trade value, tag, ranking."""
    t = t.copy()
    p = panel_day.reindex(t.index)
    t["hit"], t["stop_p"] = t["buy"], t["sell"]
    t["stop_dist"] = p["stop_dist"].fillna(0.08)
    t["target_dist"] = p["target_dist"].fillna(goal)
    t["value"] = E.trade_value(t["buy"], t["sell"], t["target_dist"], t["stop_dist"], flat_avg)
    t["exp"] = t["value"] + E.COST                                               # gross expected result
    t["phase"] = E.phase(p["ret5"], p["ret20"], p["dist_ma20"], p["vol20"], p["dd20"], p["up20"])
    t["junk"] = p["type_junk"].fillna(0) > 0
    t["dev2y"], t["band_all"] = p["dev2y"], p["band_all"]
    t["lead"] = t["buy"] - t["sell"]
    t["drastic"], t["falling"], signs = E.fall_state(t["phase"], p["ret5"], p["rsi"], p["lc_hits20"], p["higher_low"], p["ma5_vs_ma10"], p["off_low10"])
    t["turn_signs"] = signs.apply(lambda r: ", ".join(r.index[r.values]), axis=1)
    t["ret5"], t["rsi"], t["lc_hits20"] = p["ret5"], p["rsi"], p["lc_hits20"]
    t["ret20"], t["mkt_ret20"], t["breadth"] = p["ret20"], p["mkt_ret20"], p["breadth"]
    t["mkt_ok"] = E.market_ok(p["breadth"], p["ret20"], p["mkt_ret20"]).fillna(True)
    t["room"] = E.room(p["res_dist"], p["sup_dist"], t["stop_dist"], t["target_dist"])
    t["verdict"] = E.race_tag(t["buy"], t["sell"], t["phase"], t["junk"], t["dev2y"].fillna(0),
                              t["drastic"], t["falling"], t["turn_signs"] != "", t["mkt_ok"])
    t["tier"] = t["verdict"].map(E.TIER)
    # A Buy whose breakout retest failed is ranked lower among Buys (not untagged): on unseen days such
    # Buys did ~0.8% worse per trade than other Buys of the same day. Display flags: see features.retest.
    t["retest_failed"] = (p["rt_state"] == -1) & (t["verdict"] == "Buy")
    # A Chasing Buy (a loud jump today) is ranked lower too: on unseen days (Nov 2025-Nov 2026) this lifted the
    # top 5 Buys a day by ~0.1% per trade in both halves of the year; the top 20 were unchanged.
    t["chasing"] = (p["chasing"] == 1) & (t["verdict"] == "Buy")
    t["rank_score"] = t["tier"] + t["lead"] - RETEST_PENALTY * t["retest_failed"] - CHASE_PENALTY * t["chasing"] + 1e-6 * t["conf"]
    t["sell_score"] = (2 - t["tier"]) - t["lead"] + 1e-6 * t["conf"]
    t["rank"] = t["rank_score"].rank(ascending=False, method="first").astype(int)
    for k in pickrank.PANEL_COLS:                                                # inputs of the Buy-list order
        t[k] = p[k]
    return t


def apply_pick(t, pick):
    """The site keeps the lead order (rank, rank_score). The pickrank order (trained on what past Buys really
    made) is only saved alongside as rank_new, so the live record keeps comparing the two; rank_old = rank."""
    t = t.copy()
    t["rank_old"] = t["rank"]
    t["pick_score"] = pick.reindex(t.index)
    buy = (t["verdict"] == "Buy") & t["pick_score"].notna()
    alt = t["rank_score"].copy()
    alt[buy] = (t["tier"] + t["pick_score"].clip(0, 0.999) - RETEST_PENALTY * t["retest_failed"] + 1e-6 * t["conf"])[buy]
    t["rank_new"] = alt.rank(ascending=False, method="first").astype(int)
    return t


def tag_check(tables_all, lab, res, universe):
    """How each tag turned out on unseen days, trading the +5% / -5% race."""
    d = pd.concat([t[["verdict"]].assign(date=k) for k, t in tables_all.items()])
    d = d.set_index("date", append=True).swaplevel()
    d.index.names = ["date", "symbol"]
    d["lab"], d["res"] = lab.reindex(d.index), res.reindex(d.index)
    d = d.dropna()
    d = d[d.index.get_level_values("symbol").isin(universe)]
    rows = []
    for v in ["Buy", "Neutral", "Sell"]:
        x = d[d["verdict"] == v]
        rows.append({"verdict": v, "n": int(len(x)), "share": float(len(x) / len(d)),
                     "target": float((x["lab"] == 1).mean()), "stop": float((x["lab"] == -1).mean()),
                     "neither": float((x["lab"] == 0).mean()), "gross": float(x["res"].mean()),
                     "net": float(x["res"].mean() - E.COST)})
    return rows


def room_check(tables_all, lab, res, universe):
    """How Buys did on unseen days by the room under resistance (see expected.room): clear, capped, tight."""
    d = pd.concat([t.loc[t["verdict"] == "Buy", ["room", "target_dist", "stop_dist"]].assign(date=k) for k, t in tables_all.items()])
    d = d.set_index("date", append=True).swaplevel()
    d.index.names = ["date", "symbol"]
    d["lab"], d["res"] = lab.reindex(d.index), res.reindex(d.index)
    d = d.dropna()
    d = d[d.index.get_level_values("symbol").isin(universe)]
    return {k: {"n": int(len(x)), "target": float((x["lab"] == 1).mean()), "stop": float((x["lab"] == -1).mean()),
                "gross": float(x["res"].mean())} for k, x in d.groupby("room")}


FLOW_KEYS = {"strong": ("sm_state", 2), "accum": ("sm_state", 1), "distrib": ("sm_state", -1),
             "spring": ("spring", 2), "spring_hold": ("spring", 1),
             "retest": ("rt_state", 1), "failed": ("rt_state", -1)}


def flow_check(W, tables_all, lab_w, res_w, universe):
    """How shares did after each smart-money / retest reading (display only, see features.smart_money / retest).
    every: all shares on every day with a finished month, the trade result also against that day's average share.
    buys: Buy-tagged shares on unseen days, against all Buys of the same day."""
    cols = [s for s in universe if s in lab_w.columns]
    lab, res = lab_w[cols], res_w[cols]
    live = W["type_dead"][cols].fillna(1) == 0
    base = res.where(live)
    day_avg = base.mean(axis=1)
    out = {"every": {}, "buys": {}}

    def stats(mask, ref):
        x, r = lab.where(mask).stack().dropna(), res.where(mask)
        if not len(x):
            return {"n": 0}
        return {"n": int(len(x)), "target": float((x == 1).mean()), "stop": float((x == -1).mean()),
                "gross": float(r.stack().mean()), "vs": float(r.sub(ref, axis=0).stack().mean())}
    out["every"]["all"] = stats(live & res.notna(), day_avg)
    for k, (col, v) in FLOW_KEYS.items():
        out["every"][k] = stats(live & (W[col][cols] == v), day_avg)
    days = [d for d in tables_all if d in lab.index]
    buy = pd.DataFrame(False, index=lab.index, columns=cols)
    for d in days:
        b = tables_all[d].index[tables_all[d]["verdict"] == "Buy"].intersection(cols)
        buy.loc[d, b] = True
    buy_avg = res.where(buy).mean(axis=1)
    out["buys"]["all"] = stats(buy & res.notna(), buy_avg)
    for k, (col, v) in FLOW_KEYS.items():
        out["buys"][k] = stats(buy & (W[col][cols] == v), buy_avg)
    return out


def edge_deciles(tables_all, lab, res, universe):
    """Every unseen day, shares split into 10 equal groups by lead (target-first minus stop-first chance)."""
    d = pd.concat([t[["buy", "sell"]].assign(date=k) for k, t in tables_all.items()])
    d = d.set_index("date", append=True).swaplevel()
    d.index.names = ["date", "symbol"]
    d["lab"], d["res"] = lab.reindex(d.index), res.reindex(d.index)
    d = d.dropna()
    d = d[d.index.get_level_values("symbol").isin(universe)]
    d["edge"] = d["buy"] - d["sell"]
    d["q"] = d.groupby(level="date")["edge"].transform(lambda x: np.floor(x.rank(pct=True, method="first") * 10 - 1e-9))
    rows = []
    for q, x in d.groupby("q"):
        rows.append({"group": int(q) + 1, "n": int(len(x)), "edge": float(x["edge"].mean()),
                     "target": float((x["lab"] == 1).mean()), "stop": float((x["lab"] == -1).mean()),
                     "gross": float(x["res"].mean()), "net": float(x["res"].mean() - E.COST)})
    return rows[::-1]


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--run", default="final", choices=["final", "prelim"])
    ap.add_argument("--out", default=SITE_DATA)
    args = ap.parse_args()
    warnings.simplefilter("ignore")

    m = prep.load()
    log(f"loaded {len(m.symbols)} symbols x {len(m.dates)} days; {len(m.actions)} bonus/dividend adjustments")
    panel, ex = features.build(m)
    log(f"features: {panel.shape[1]} columns")

    key = "short"
    hz = features.HORIZONS[key]
    days, goal = hz["days"], hz["thr"]
    equities = m.info.index[m.info["is_equity"]]
    shares = m.info.index[m.info["is_equity"] & ~m.info["is_fund"]]
    btype, info = ex["btype"], m.info
    stop_w, tgt_w = ex["wide"]["stop_dist"], ex["wide"]["target_dist"]
    lab_w, res_w, held_w = E.race(m.close, days, tgt_w, stop_w, high=m.high, with_days=True)
    lab, res = lab_w.stack(future_stack=True).reindex(panel.index), res_w.stack(future_stack=True).reindex(panel.index)
    le, re_ = lab_w[equities].stack(), res_w[equities].stack()
    base_t, base_s = float((le == 1).mean()), float((le == -1).mean())
    flat_avg = float(re_[le == 0].mean())
    log(f"race own target (median {tgt_w[equities].stack().median():.1%}) vs own stop (median {stop_w[equities].stack().median():.1%}) over {days} sessions: target first {base_t:.0%}, stop first {base_s:.0%}, "
        f"neither {1 - base_t - base_s:.0%} (avg {flat_avg:+.1%})")

    # ---- calibrated race odds, walk-forward (unseen) and live
    oos = model.smooth_race(model.walk_forward_race(panel, lab, days, m.dates))
    rcal = model.RaceCalibrator().fit(oos, lab, base_t, base_s)
    live = model.fit_race(panel, lab, m.dates[-days - 1])

    def odds(raw):
        c = rcal.apply(raw)
        return pd.DataFrame({"sell": c["stop"], "flat": 1 - c["stop"] - c["target"], "buy": c["target"]}, index=raw.index)

    # ---- honest checks on unseen days
    oos_c = odds(oos)
    oos_days = sorted(oos.index.get_level_values("date").unique())
    tables_all = {d: build_table(model.day_table(oos_c.xs(d, level="date"), panel.xs(d, level="date"), btype.loc[d], info),
                                 panel.xs(d, level="date"), goal, flat_avg) for d in oos_days}
    rebal = backtest.rebalance_dates(oos.index, m, days)
    wk, calib, summary = backtest.run(m, ex, key, days, goal, {d: tables_all[d] for d in rebal}, "lead", *BUCKETS, result=res_w, label=lab_w)
    tcheck = tag_check(tables_all, lab, res, shares)
    deciles = edge_deciles(tables_all, lab, res, shares)
    rcheck = room_check(tables_all, lab, res, shares)
    wf, wf_models = pickrank.walk_forward(tables_all, res_w, list(m.dates), days, shares)
    pick_mdl = pickrank.fit_live(tables_all, res_w, list(m.dates), days, shares)
    pcheck = pickrank.check(tables_all, wf, res_w, lab_w, shares, info["sector"], prep.NON_EQUITY, RETEST_PENALTY)
    for k in ("old", "new"):
        r = pcheck[k]
        if r["n"]:
            log(f"  top {pickrank.TOP_N} Buys by {k} order, {pcheck['days']} unseen days: n={r['n']}, target first {r['target']:.0%}, stop first {r['stop']:.0%}, avg trade {r['gross']:+.2%}")
    for k, r in rcheck.items():
        log(f"  Buy, resistance {k:6s} n={r['n']}: target first {r['target']:.0%}, stop first {r['stop']:.0%}, avg trade {r['gross']:+.2%}")
    fcheck = flow_check(ex["wide"], tables_all, lab_w, res_w, shares)
    for grp, rows in fcheck.items():
        for k, r in rows.items():
            if r.get("n"):
                log(f"  {grp:5s} {k:8s} n={r['n']:6d}: target first {r['target']:.0%}, stop first {r['stop']:.0%}, avg trade {r['gross']:+.2%}, vs same day {r['vs']:+.2%}")
    for r in deciles:
        log(f"  group {r['group']:2d}: lead {r['edge']:+.2f}, target {r['target']:.0%}, stop {r['stop']:.0%}, net {r['net']:+.2%}")
    log(f"top20 race trades {summary['top20_total']:+.1%} vs market {summary['market_total']:+.1%}, "
        f"all shares {summary['all_total']:+.1%} ({summary['periods']} months)")
    for r in tcheck:
        log(f"  {r['verdict']:8s} {r['share']:5.1%}: target first {r['target']:.0%}, stop first {r['stop']:.0%}, "
            f"avg trade {r['gross']:+.2%} ")

    # ---- live scoring
    fwd_wide = ex["fwd"][key]
    q25, q50, q75 = E.path_quantiles(fwd_wide, days)

    def score_days(rows):
        prob = odds(model.smooth_race(model.predict_race(live, rows)))
        out = {}
        for d in prob.index.get_level_values("date").unique():
            pd_ = panel.xs(d, level="date")
            t = build_table(model.day_table(prob.xs(d, level="date"), pd_, btype.loc[d], info), pd_, goal, flat_avg)
            t = apply_pick(t, pickrank.score(pick_mdl, t))
            t["path_lo"] = t["exp"] + (q25 - q50).reindex(t.index).fillna(0)
            t["path_hi"] = t["exp"] + (q75 - q50).reindex(t.index).fillna(0)
            out[d] = t
        return out

    mk = E.market_path(fwd_wide, equities)
    cal_live = E.calendar_tables(mk, days)
    today = m.dates[-1]
    extra = {
        "goal": goal, "buy_lead": E.BUY_LEAD, "junk_lead": E.JUNK_LEAD, "sell_dev": E.SELL_DEV, "no_buy_phases": list(E.NO_BUY_PHASES), "cost": E.COST, "base_target": base_t, "base_stop": base_s,
        "flat_avg": flat_avg, "verdict_check": tcheck, "deciles": deciles, "room_check": rcheck, "flow_check": fcheck,
        "pick_check": pcheck, "pick_weights": pickrank.weights(pick_mdl), "retest_penalty": RETEST_PENALTY,
        "sell_by": (pd.Timestamp(today) + pd.Timedelta(days=1) + pd.DateOffset(months=1)).strftime("%Y-%m-%d"),   # bought next session
        "phase_text": E.PHASE_TEXT,
        "base": cal_live["base"], "month_raw": cal_live["month_raw"], "weekday_raw": cal_live["weekday_raw"],
        "thursday": E.thursday_stats(m.close, equities, m.dates),
    }
    H = {key: {"wk": wk, "calib": calib, "summary": summary, "score_days": score_days,
               "contrib": lambda pt: model.race_contributions(live, pt), "extra": extra}}
    tables = report.build(m, panel, ex, H, report.mood(ex["market"]), args.out, args.run)
    log(f"site data written to {args.out}")
    sig = save_signals(tables, today, m, panel)
    sc = scorecard.score(sig[sig["horizon"] == key], m)
    sc.to_csv(SCORECARD_CSV, index=False)
    scj = scorecard.summary(sc, tcheck, today)
    bf = backfill_picks(sig[sig["horizon"] == key], panel, wf_models)
    recon = scorecard.reconstruct(tables_all, wf, lab_w, res_w, held_w, info["sector"], prep.NON_EQUITY,
                                  sig["date"].min(), shares, RETEST_PENALTY)
    scj["top_picks"] = scorecard.top_picks(sc, info["sector"], prep.NON_EQUITY, today, backfill=bf, recon=recon)
    for k in ("old", "new"):
        f = scj["top_picks"][k]["all"]["finished"]
        if f["n"]:
            log(f"  top 5 {k} order, every day {scj['top_picks']['first']}..{scj['top_picks']['last']}: n={f['n']}, target first {f['target']:.0%}, stop first {f['stop']:.0%}, avg {f['net']:+.2%}")
    scj["pick_check"] = pcheck
    report._dump(scj, f"{args.out}/scorecard.json")
    log(f"live record: {(sc['status'] == 'closed').sum()} calls closed, {(sc['status'] == 'open').sum()} open")
    lots = portfolio.build_all(sig, m)
    lots.to_csv(PORTFOLIO_CSV, index=False)
    report._dump(portfolio.summary_all(lots, m), f"{args.out}/portfolio.json")
    log(f"top-N portfolios: {len(lots)} lots")
    close_all = seasonal.load_close()
    seasonal_page(tables[key], m, close_all, today, args.out)
    log(f"seasonality: history from {close_all.index[0].date()}")
    ev = spikes.build(sig, m)
    ev.to_csv(SPIKES_CSV, index=False)
    report._dump(spikes.summary(ev, m), f"{args.out}/spikes.json")
    log(f"first-spike study: {len(ev)} events")
    vtrack = volport.build(sig, m, {d: t["verdict"] for d, t in tables_all.items()}, info["sector"], prep.NON_EQUITY)
    vlots = volport.build_lots(vtrack)
    vlots.to_csv(VOLPORT_CSV, index=False)
    report._dump(volport.summary(vtrack, vlots, m), f"{args.out}/volport.json")
    log(f"volume portfolio: {vtrack['date'].nunique() if len(vtrack) else 0} days tracked, {len(vlots)} lots")
    bpicks, btoday, bfeat = bottom.build(sig, m, {d: t[["verdict", "buy", "sell"]] for d, t in tables_all.items()}, info["sector"], prep.NON_EQUITY)
    blots = bottom.lots(bpicks, m)
    blots.to_csv(BOTTOM_CSV, index=False)
    report._dump(bottom.summary(bpicks, btoday, blots, m, sig, bfeat), f"{args.out}/bottom.json")
    log(f"bottom picks: {len(btoday)} on the list today, {bpicks['date'].nunique() if len(bpicks) else 0} days, {len(blots)} lots")
    if os.environ.get("VOLPORT_DUMP"):
        pd.to_pickle({"sig": sig, "recon": {d: t["verdict"] for d, t in tables_all.items()}}, os.environ["VOLPORT_DUMP"])
    t = tables[key]
    print(t.sort_values("rank_score", ascending=False).head(8)[["hit", "stop_p", "stop_dist", "value", "phase", "verdict", "conf"]].round(3).to_string())
    print(t["verdict"].value_counts().to_string())


def seasonal_page(t, m, close_all, today, out):
    """seasonal.json: every share's return in each calendar month of each year (and the market's),
    plus what it has done so far this month, its tag, take-profit chance and turnover."""
    r = lambda x, n=4: None if x is None or pd.isna(x) else round(float(x), n)
    mo = seasonal.months(close_all)
    this_month = pd.Timestamp(today).to_period("M").to_timestamp()
    whole = mo[mo.index < this_month]                                      # finished months only
    mkt = whole.median(axis=1)
    last_me = close_all[close_all.index < this_month].iloc[-1]             # close at the end of last month
    mtd = close_all.iloc[-1] / last_me - 1
    t20 = m.value.rolling(20, min_periods=5).mean().iloc[-1]
    years = sorted(set(whole.index.year))
    shares = {}
    for k in t.index:
        if k not in whole.columns or not m.info.at[k, "is_equity"]:
            continue
        x = whole[k]
        if x.notna().sum() == 0:
            continue
        shares[k] = {"y": {str(y): [r(x.get(pd.Timestamp(y, i, 1) + pd.offsets.MonthEnd(0))) for i in range(1, 13)] for y in years},
                     "mtd": r(mtd.get(k)), "turn": r(t20.get(k), 2)}
    report._dump({"asof": str(today), "first": str(close_all.index[0].date()), "month": pd.Timestamp(today).month,
                  "year": pd.Timestamp(today).year, "min_years": seasonal.MIN_YEARS, "years": [str(y) for y in years],
                  "mkt": {str(y): [r(mkt.get(pd.Timestamp(y, i, 1) + pd.offsets.MonthEnd(0))) for i in range(1, 13)] for y in years},
                  "shares": shares}, f"{out}/seasonal.json")


def backfill_picks(sig, panel, models):
    """New-order rank of each saved Buy on days saved before the new order went live (no rank_old).

    Uses what was saved that day (odds, plan, confidence, tag) and that day's features, scored by the
    walk-forward model as it stood that day (trained only on Buys whose month was over before it),
    so nothing from after the day is used. Shown on the Live record marked as backfilled."""
    out = []
    old = sig[sig["rank_old"].isna() & (sig["verdict"] == "Buy")]
    for d, g in old.groupby("date"):
        mdl = models.get(str(d))
        if mdl is None:
            continue
        t = g.set_index("symbol")
        p = panel.xs(str(d), level="date").reindex(t.index)
        t["lead"] = t["buy"] - t["sell"]
        t["value"] = t["exp"] - E.COST
        t["target_dist"] = t["take_profit"] / t["price"] - 1
        t["stop_dist"] = 1 - t["stop"] / t["price"]
        for k in ["dev2y", "band_all", "ret5", "ret20", "rsi"] + pickrank.PANEL_COLS:
            t[k] = p[k]
        t["retest_failed"] = (p["rt_state"] == -1)
        sc = pickrank.score(mdl, t) - RETEST_PENALTY * t["retest_failed"]
        out.append(pd.DataFrame({"date": d, "symbol": t.index, "r_bf": sc.rank(ascending=False, method="first").values}))
    return pd.concat(out) if out else pd.DataFrame(columns=["date", "symbol", "r_bf"])


def save_signals(tables, date, m, panel):
    parts = []
    for key, t in tables.items():
        rec = t.reindex(columns=["buy", "sell", "move", "direction", "exp", "hit", "phase", "conf", "verdict", "rank", "rank_old", "rank_new"]).round(4)
        price = m.raw_close.iloc[-1].reindex(t.index)
        rec["price"] = price
        rec["take_profit"] = price * (1 + t["target_dist"])
        rec["stop"] = price * (1 - t["stop_dist"])
        rec["sell_by"] = scorecard.sell_by_date(date)
        rec = rec.reset_index(names="symbol")
        rec.insert(0, "date", str(date))
        rec.insert(2, "horizon", key)
        parts.append(rec)
    new = pd.concat(parts)[SIGNAL_COLS]
    if os.path.exists(SIGNALS_CSV):
        old = pd.read_csv(SIGNALS_CSV).reindex(columns=SIGNAL_COLS)
        old = scorecard.fill_plan(old[old["date"] != str(date)], m, panel)   # rows saved before the plan was recorded
        new = pd.concat([old, new])
    new = new.sort_values(["date", "horizon", "rank"], ascending=[False, False, True])
    new[["price", "take_profit", "stop"]] = new[["price", "take_profit", "stop"]].round(2)
    new.to_csv(SIGNALS_CSV, index=False)
    return new


if __name__ == "__main__":
    main()
