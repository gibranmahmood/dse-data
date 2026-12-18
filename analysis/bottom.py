"""
Bottom picks: shares at rock bottom of their own 2-year range that have a habit of bouncing
back, and a Top 1 / 3 / 5 / 10 portfolio that buys them every day.

A share is on a day's bottom list when, using only what was known that day:
  - its close is in the bottom 15% of its 2-year range (lowest to highest close of the last
    500 sessions, at least 250 sessions of history),
  - it bounced at least twice before: a swing low (the lowest close within 20 sessions either
    side, so known 20 sessions later) followed by a close 20%+ higher within 60 sessions. A
    rebound counts from the day both are known, so nothing looks ahead,
  - it trades: average turnover of Tk 1 mn+ a day over 20 sessions, price Tk 3+, not a fund or bond,
  - its tag that day is not Sell.

Order: Buy tags first, then Neutral. Within each, shares already turning up (close above the
10-day average and higher than 5 sessions ago) first, then by lead (chance of take-profit first
minus chance of stop first). Top 10 kept.

Why this order (study, Oct 2025 to Sep 2026, 60-session result against the average share): the
bottom list alone lagged the market (about -2.4%; without the bounce habit -4.2%), shares already
turning up lagged least (about -1.0%), and among the site's own Buy calls (Sep to Dec 2026) bottom
shares did better than other Buys (+2.0% vs +1.2% a call). Short history, so not a proven edge.

Tags come from data/signals.csv (what the site saved that day); days before the first saved day
use the walk-forward tag (the model as it stood that day), as on the Volume portfolio. The list
is built for the last BACKFILL_MONTHS months, so the portfolio has a record from the start.

Portfolio: exactly the Portfolio page's rules (analysis/portfolio.py): each day Tk 1,00,000 goes
into the top 1 / 3 / 5 / 10 of the list at the day's close, each lot sold at the best day's high
from 3 days after buying to one month later (hindsight best case).
"""

import numpy as np
import pandas as pd

from analysis import portfolio, scorecard

RANGE_DAYS, RANGE_MIN = 500, 250   # 2-year range
BOTTOM = 0.15                      # bottom 15% of the range
SWING = 20                         # swing low: lowest close within 20 sessions either side
REBOUND, REBOUND_DAYS = 0.20, 60   # +20% within 60 sessions
MIN_REBOUNDS = 2
MIN_TURNOVER = 1.0                 # Tk mn a day, 20-session average
MIN_PRICE = 3.0
TOP = 10
BACKFILL_MONTHS = 3
LIVE_FROM = "2026-12-18"
SETS = portfolio.SETS


def features(m, shares):
    """Date x symbol tables: range position, rebounds known so far, typical rebound, turnover, turning."""
    C = m.close[shares]
    arr = C.values
    n = len(C)
    cmin = C.rolling(2 * SWING + 1, center=True, min_periods=2 * SWING + 1).min()
    swing = (C == cmin).values
    known = np.zeros(arr.shape)
    size_sum = np.zeros(arr.shape)                     # sum of rebound sizes, added when known
    for j in range(arr.shape[1]):
        c = arr[:, j]
        for i in np.where(swing[:, j])[0]:
            seg = c[i + 1:min(i + 1 + REBOUND_DAYS, n)]
            hit = np.where(seg >= c[i] * (1 + REBOUND))[0]
            if len(hit):
                k = max(i + SWING, i + 1 + hit[0])
                if k < n:
                    known[k, j] += 1
                    size_sum[k, j] += np.nanmax(seg[:k - i]) / c[i] - 1   # rise seen by the day it's known
    nreb = pd.DataFrame(known, index=C.index, columns=shares).cumsum()
    avg_up = pd.DataFrame(size_sum, index=C.index, columns=shares).cumsum() / nreb.where(nreb > 0)
    lo = C.rolling(RANGE_DAYS, min_periods=RANGE_MIN).min()
    hi = C.rolling(RANGE_DAYS, min_periods=RANGE_MIN).max()
    pos = (C - lo) / (hi - lo)
    turnover = m.value[shares].rolling(20, min_periods=10).mean()
    turning = (C > C.rolling(10).mean()) & (C > C.shift(5))
    up20 = C / C.rolling(20).min() - 1
    return {"pos": pos, "nreb": nreb, "avg_up": avg_up, "turnover": turnover, "turning": turning,
            "up20": up20, "lo": lo, "hi": hi}


def day_tags(sig, recon):
    """{date: DataFrame(symbol -> verdict, lead, rank)}: saved tags, walk-forward tags before them."""
    sig = sig[sig["horizon"] == "short"]
    saved = {str(d): g.set_index("symbol").assign(lead=lambda x: x["buy"] - x["sell"])[["verdict", "lead", "rank"]]
             for d, g in sig.groupby("date")}
    first = min(saved) if saved else "9999"
    out = {}
    for d, t in (recon or {}).items():
        if str(d) < first:
            out[str(d)] = pd.DataFrame({"verdict": t["verdict"], "lead": t["buy"] - t["sell"], "rank": np.nan})
    out.update(saved)
    return out, first


def day_list(F, i, d, tags, m, shares, sector, non_equity):
    """The day's whole bottom list (all qualifying shares, ranked)."""
    dt = m.dates[i]
    t = tags.get(d)
    if t is None:
        return pd.DataFrame()
    price = m.raw_close.loc[dt, shares]
    q = pd.DataFrame({k: F[k].loc[dt] for k in ("pos", "nreb", "avg_up", "turnover", "turning", "up20")})
    q["price"] = price
    q = q[(q["pos"] <= BOTTOM) & (q["nreb"] >= MIN_REBOUNDS) & (q["turnover"] >= MIN_TURNOVER)
          & (q["price"] >= MIN_PRICE) & m.traded.loc[dt, shares]]
    q = q[~q.index.map(lambda s: sector.get(s) in non_equity).astype(bool)]
    q = q.join(t, how="inner")
    q = q[q["verdict"].isin(["Buy", "Neutral"])]
    if q.empty:
        return q
    q["is_buy"] = q["verdict"].eq("Buy")
    q = q.sort_values(["is_buy", "turning", "lead"], ascending=[False, False, False], kind="stable")
    q["brank"] = np.arange(1, len(q) + 1)
    return q


def build(sig, m, recon=None, sector=None, non_equity=()):
    """Every day's bottom list (last BACKFILL_MONTHS months) as rows, and today's full list."""
    shares = m.info.index[m.info["is_equity"] & ~m.info["is_fund"]]
    sector = sector if sector is not None else m.info["sector"]
    F = features(m, shares)
    tags, first_saved = day_tags(sig, recon)
    start = (pd.Timestamp(m.dates[-1]) - pd.DateOffset(months=BACKFILL_MONTHS)).strftime("%Y-%m-%d")
    rows, today = [], pd.DataFrame()
    for i, d in enumerate(str(x) for x in m.dates):
        if d < start:
            continue
        q = day_list(F, i, d, tags, m, shares, sector, non_equity)
        if i == len(m.dates) - 1:
            today = q
        if q.empty:
            continue
        src = "reconstructed" if d < first_saved else "live" if d >= LIVE_FROM else "backfilled"
        for s, r in q.head(TOP).iterrows():
            rows.append({"date": d, "source": src, "rank": int(r["brank"]), "symbol": s, "verdict": r["verdict"],
                         "price": float(r["price"]), "pos": round(float(r["pos"]), 4), "rebounds": int(r["nreb"]),
                         "avg_up": round(float(r["avg_up"]), 4), "turning": bool(r["turning"]),
                         "lead": round(float(r["lead"]), 4), "sell_by": scorecard.sell_by_date(d), "horizon": "short"})
    return pd.DataFrame(rows), today, F


def lots(picks, m):
    if picks.empty:
        return pd.DataFrame()
    return portfolio.build_all(picks, m)


def _f(x, n=4):
    return None if x is None or not np.isfinite(x) else round(float(x), n)


def summary(picks, today, lots_, m, sig, F):
    """Site data: today's list with its plan, the portfolio sets, and where each day's list came from."""
    last = str(m.dates[-1])
    plan = sig[(sig["date"] == last) & (sig["horizon"] == "short")].set_index("symbol")
    dt = m.dates[-1]
    rows = []
    for s, r in today.iterrows():
        p = plan.loc[s] if s in plan.index else None
        rows.append({"rank": int(r["brank"]), "sym": s, "sector": str(m.info.at[s, "sector"]),
                     "cat": str(m.info.at[s, "market_category"]), "verdict": r["verdict"], "price": _f(r["price"], 2),
                     "pos": _f(r["pos"]), "rebounds": int(r["nreb"]), "avg_up": _f(r["avg_up"]), "turning": bool(r["turning"]),
                     "up20": _f(r["up20"]), "lead": _f(r["lead"]), "site_rank": None if p is None or pd.isna(p["rank"]) else int(p["rank"]),
                     "take_profit": None if p is None else _f(p["take_profit"], 2), "stop": None if p is None else _f(p["stop"], 2),
                     "sell_by": None if p is None else str(p["sell_by"]), "phase": None if p is None else str(p["phase"]),
                     "range_lo": _f(F["lo"].at[dt, s] * r["price"] / m.close.at[dt, s], 2),
                     "range_hi": _f(F["hi"].at[dt, s] * r["price"] / m.close.at[dt, s], 2)})
    if lots_.empty:
        sets = {k: portfolio.summary(pd.DataFrame(), m, a) for k, a in SETS.items()}
    else:
        sets = portfolio.summary_all(lots_, m)["sets"]
    src = picks.groupby("source")["date"].nunique().to_dict() if len(picks) else {}
    return {"asof": last, "top": TOP, "list": rows,
            "rules": {"bottom": BOTTOM, "range_days": RANGE_DAYS, "rebound": REBOUND, "rebound_days": REBOUND_DAYS,
                      "min_rebounds": MIN_REBOUNDS, "min_turnover": MIN_TURNOVER, "min_price": MIN_PRICE,
                      "backfill_months": BACKFILL_MONTHS, "live_from": LIVE_FROM},
            "source_days": {k: int(src.get(k, 0)) for k in ("reconstructed", "backfilled", "live")},
            "first": str(picks["date"].min()) if len(picks) else None, "sets": sets}
