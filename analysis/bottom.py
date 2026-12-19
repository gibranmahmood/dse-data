"""
Bottom picks: shares near the bottom of their own 2-year range that haven't moved yet, ranked by a
bottom score, for a hold of up to 3 months. And a Top 1 / 3 / 5 / 10 portfolio that buys them every day.

A share is on a day's bottom list when, using only what was known that day:
  - its close is in the bottom 25% of its 2-year range (lowest to highest close of the last
    500 sessions, at least 250 sessions of history), and it is up less than 10% over 20 sessions,
  - it trades: average turnover of Tk 0.5 mn+ a day over 20 sessions, price Tk 3+, not a fund or bond,
  - it is sitting at the bottom, not still falling: no new 60-session closing low in the last 10
    sessions, its 10-day average not falling, and its recent low holding (the last 10 sessions' low no
    more than 2% under the low of the 30 sessions before). Tested (Jun 2025 to Nov 2026): this costs
    some return on average (part of a bounce comes straight off the low) but did better in the falling
    market of Jun to Aug 2026; kept as the user's risk rule.

Bottom score (+1 each): bounced 20%+ within 60 sessions at least twice before (a swing low: lowest
close within 20 sessions either side, counted only once both are known); a big habit (4+ such
bounces, or 28%+ on average); volume dried up (20-session turnover at most half its 120-session
norm); volume waking (5-session turnover 1.3x+ its 20-session average); price still quiet (up less
than 3% over 5 sessions); cheap (price at most 0.8x book value per share).
(-1 each): very small free float (bottom 30% of shares by paid-up held by the public); dear (price
2x+ book value). Book value per share = (paid-up + reserves) / shares from the latest weekly snapshot.

Rank: score, minus 1 for Z category (Z shares need one more point to rank level), non-Z first on
a tie, then the site's lead, then lower in the range. Top 20 kept.

Why (study, Jun 2025 to Sep 2026, against the average share): over 60 sessions, score 4+ beat
the average share in all 3 periods (+7.2%, +4.0%, +2.9%), touched +30% within 3 months 27/45/16% of
the time (average share 21/30/11%) and ended 15%+ down far less often. Z shares at score 4 were
weaker in the latest period and crashed more, hence the -1. The thresholds were picked on the same
data, so expect less.

3-month plan: target +25% (a second level at +35% is shown), no stop-loss (tight stops made it
worse), sell by 3 months after buying.

Portfolio: each day Tk 1,00,000 goes into the top 1 / 3 / 5 / 10 of the list at the day's close
(as the Portfolio page: Tk 40k/30k/30k for Top 3, equal otherwise), whole shares. Each lot follows
the plan: sold at +25% the first day the high reaches it (from the 3rd session; a share bought can't
be sold sooner), otherwise at the close on its sell-by date. A buying day joins once it is a month
old; lots still running are valued at the latest close and marked open. Prices are the bonus / dividend corrected series; commission not counted.
"""

import numpy as np
import pandas as pd

from analysis import portfolio

RANGE_DAYS, RANGE_MIN = 500, 250   # 2-year range
BOTTOM = 0.25                      # bottom 25% of the range
MAX_R20 = 0.10                     # not moved yet: up less than 10% over 20 sessions
SWING = 20                         # swing low: lowest close within 20 sessions either side
REBOUND, REBOUND_DAYS = 0.20, 60   # a bounce: +20% within 60 sessions
MIN_TURNOVER = 0.5                 # Tk mn a day, 20-session average
MIN_PRICE = 3.0
DRY, WAKE, QUIET = 0.5, 1.3, 0.03
BIG_REBOUNDS, BIG_AVG = 4, 0.28
CHEAP, DEAR = 0.8, 2.0
TINY_FLOAT_Q = 0.30
# Sitting at the bottom, not a falling knife: no new 60-session closing low in the last 10 sessions,
# the 10-day average not falling (at most -1% over 5 sessions), and the last 10 sessions' low at most
# 2% under the low of the 30 sessions before.
NO_NEW_LOW, LOW_WINDOW, MA_SLOPE, LOW_SLACK = 10, 60, -0.01, 0.02
TARGET, TARGET2 = 0.25, 0.35
HOLD_MONTHS = 3
FIRST_SELL = 3                     # first session a lot can be sold
MIN_AGE_MONTHS = 1                 # a buying day joins the portfolio once it is a month old
TOP = 20
BACKFILL_MONTHS = 6
LIVE_FROM = "2026-12-20"
SETS = portfolio.SETS
SIGNS = [("habit", "2+ past bounces"), ("big_habit", "big bounce habit"), ("dry", "volume dried up"),
         ("wake", "volume waking"), ("quiet", "price still quiet"), ("cheap", "cheap on book"),
         ("tiny_float", "very small free float"), ("dear", "dear on book")]


def rebounds(C):
    """Bounces known by each day: count and average size (the rise seen by the day it is known)."""
    arr, n = C.values, len(C)
    swing = (C == C.rolling(2 * SWING + 1, center=True, min_periods=2 * SWING + 1).min()).values
    known, size = np.zeros(arr.shape), np.zeros(arr.shape)
    for j in range(arr.shape[1]):
        c = arr[:, j]
        for i in np.where(swing[:, j])[0]:
            seg = c[i + 1:min(i + 1 + REBOUND_DAYS, n)]
            hit = np.where(seg >= c[i] * (1 + REBOUND))[0]
            if len(hit):
                k = max(i + SWING, i + 1 + hit[0])
                if k < n:
                    known[k, j] += 1
                    size[k, j] += np.nanmax(seg[:k - i]) / c[i] - 1
    nreb = pd.DataFrame(known, index=C.index, columns=C.columns).cumsum()
    avg = pd.DataFrame(size, index=C.index, columns=C.columns).cumsum() / nreb.where(nreb > 0)
    return nreb, avg


def features(m, shares):
    """Date x symbol tables for the bottom test and every sign of the score."""
    info = m.info.reindex(shares)
    C, V = m.close[shares], m.value[shares]
    lo = C.rolling(RANGE_DAYS, min_periods=RANGE_MIN).min()
    hi = C.rolling(RANGE_DAYS, min_periods=RANGE_MIN).max()
    nreb, avg_up = rebounds(C)
    v5, v20 = V.rolling(5).mean(), V.rolling(20, min_periods=10).mean()
    v120 = V.rolling(120, min_periods=60).mean()
    nav = (info["paid_up_capital_mn"] + info["reserve_mn"]) / (info["outstanding_shares"] / 1e6)
    pb = m.raw_close[shares] / nav.where(nav > 0)
    float_mn = info["paid_up_capital_mn"] * info["public_pct"] / 100
    tiny = float_mn <= float_mn.quantile(TINY_FLOAT_Q)
    S = {
        "habit": nreb >= 2,
        "big_habit": (nreb >= BIG_REBOUNDS) | (avg_up >= BIG_AVG),
        "dry": (v20 / v120) <= DRY,
        "wake": (v5 / v20) >= WAKE,
        "quiet": (C / C.shift(5) - 1) < QUIET,
        "cheap": pb <= CHEAP,
        "tiny_float": pd.DataFrame(np.repeat(tiny.values[None, :], len(C), 0), index=C.index, columns=shares),
        "dear": pb >= DEAR,
    }
    score = sum(S[k].fillna(False).astype(int) for k in ("habit", "big_habit", "dry", "wake", "quiet", "cheap")) \
        - S["tiny_float"].fillna(False).astype(int) - S["dear"].fillna(False).astype(int)
    L = m.low[shares]
    low_age = C.rolling(LOW_WINDOW).apply(lambda a: LOW_WINDOW - 1 - np.argmin(a), raw=True)
    ma10 = C.rolling(10).mean()
    held_low = L.rolling(10).min() >= L.shift(10).rolling(30).min() * (1 - LOW_SLACK)
    stable = (low_age >= NO_NEW_LOW) & (ma10 / ma10.shift(5) - 1 >= MA_SLOPE) & held_low
    return {"stable": stable, "low_age": low_age, "pos": (C - lo) / (hi - lo), "r20": C / C.shift(20) - 1, "turnover": v20, "lo": lo, "hi": hi,
            "nreb": nreb, "avg_up": avg_up, "pb": pb, "dry_ratio": v20 / v120, "wake_ratio": v5 / v20,
            "r5": C / C.shift(5) - 1, "signs": S, "score": score}


def day_tags(sig, recon):
    """{date: DataFrame(symbol -> verdict, lead)}: saved tags, walk-forward tags before them."""
    sig = sig[sig["horizon"] == "short"]
    saved = {str(d): g.set_index("symbol").assign(lead=lambda x: x["buy"] - x["sell"])[["verdict", "lead"]]
             for d, g in sig.groupby("date")}
    first = min(saved) if saved else "9999"
    out = {str(d): pd.DataFrame({"verdict": t["verdict"], "lead": t["buy"] - t["sell"]})
           for d, t in (recon or {}).items() if str(d) < first}
    out.update(saved)
    return out, first


def day_list(F, dt, tag, m, shares, zcat):
    """The day's whole bottom list, ranked."""
    q = pd.DataFrame({"pos": F["pos"].loc[dt], "r20": F["r20"].loc[dt], "turnover": F["turnover"].loc[dt],
                      "score": F["score"].loc[dt], "price": m.raw_close.loc[dt, shares],
                      "stable": F["stable"].loc[dt].fillna(False).astype(bool)})
    q = q[(q["pos"] <= BOTTOM) & (q["r20"] < MAX_R20) & (q["turnover"] >= MIN_TURNOVER)
          & (q["price"] >= MIN_PRICE) & m.traded.loc[dt, shares] & q["stable"]]
    if q.empty:
        return q
    q["z"] = zcat.reindex(q.index).astype(int)
    q["rank_score"] = q["score"] - q["z"]
    t = tag if tag is not None else pd.DataFrame(columns=["verdict", "lead"])
    q["verdict"] = t["verdict"].reindex(q.index).fillna("–")
    q["lead"] = t["lead"].reindex(q.index)
    q = q.sort_values(["rank_score", "z", "lead", "pos"], ascending=[False, True, False, True], na_position="last", kind="stable")
    q["brank"] = np.arange(1, len(q) + 1)
    return q


def sell_by(d):
    return (pd.Timestamp(d) + pd.Timedelta(days=1) + pd.DateOffset(months=HOLD_MONTHS)).strftime("%Y-%m-%d")


def build(sig, m, recon=None, sector=None, non_equity=()):
    """Every day's top 20 (last BACKFILL_MONTHS months) as rows, today's list, and the features."""
    shares = m.info.index[m.info["is_equity"] & ~m.info["is_fund"]]
    if sector is not None:
        shares = shares[~sector.reindex(shares).isin(list(non_equity))]
    F = features(m, shares)
    zcat = m.info["market_category"].reindex(shares).eq("Z")
    tags, first_saved = day_tags(sig, recon)
    start = (pd.Timestamp(m.dates[-1]) - pd.DateOffset(months=BACKFILL_MONTHS)).strftime("%Y-%m-%d")
    rows, today = [], pd.DataFrame()
    for i, dt in enumerate(m.dates):
        d = str(dt)
        if d < start:
            continue
        q = day_list(F, dt, tags.get(d), m, shares, zcat)
        if i == len(m.dates) - 1:
            today = q
        src = "reconstructed" if d < first_saved else "live" if d >= LIVE_FROM else "backfilled"
        for s, r in q.head(TOP).iterrows():
            rows.append({"date": d, "source": src, "rank": int(r["brank"]), "symbol": s, "verdict": r["verdict"],
                         "price": float(r["price"]), "score": int(r["score"]), "rank_score": int(r["rank_score"]),
                         "z": bool(r["z"]), "sell_by": sell_by(d)})
    return pd.DataFrame(rows), today, F


def lots(picks, m):
    """Every set's lots under the 3-month plan, in the Portfolio page's columns."""
    if picks.empty:
        return pd.DataFrame()
    last = str(m.dates[-1])
    min_age = (pd.Timestamp(last) - pd.DateOffset(months=MIN_AGE_MONTHS)).strftime("%Y-%m-%d")
    pos = {str(d): i for i, d in enumerate(m.dates)}
    out = []
    for k, amounts in SETS.items():
        for r in picks[picks["rank"].isin(amounts)].itertuples():
            i = pos[r.date]
            amt = amounts[int(r.rank)]
            qty = int(amt // r.price)
            base = m.close.at[m.dates[i], r.symbol]
            if qty == 0 or not (np.isfinite(base) and base > 0) or r.date > min_age:   # bought less than a month ago
                continue
            fut = [x for x in m.dates[i + FIRST_SELL:] if str(x) <= r.sell_by]
            hit = None
            for x in fut:
                if m.high.at[x, r.symbol] >= base * (1 + TARGET):
                    hit = x
                    break
            if hit is not None:
                ret, sdate, status = TARGET, str(hit), "closed"
            elif last >= r.sell_by:
                x = fut[-1] if fut else m.dates[i]
                ret, sdate, status = m.close.at[x, r.symbol] / base - 1, str(x), "closed"
            else:
                ret, sdate, status = m.close.at[m.dates[-1], r.symbol] / base - 1, last, "open"
            invested = qty * r.price
            sell = r.price * (1 + ret)
            out.append({"date": r.date, "rank": int(r.rank), "symbol": r.symbol, "verdict": r.verdict, "amount": amt, "qty": qty,
                        "buy_price": round(r.price, 2), "invested": round(invested, 2), "sell_by": r.sell_by, "status": status,
                        "exit": "target" if hit is not None else "sell-by" if status == "closed" else "open",
                        "sessions": len(fut), "best_date": sdate, "sell_price": round(sell, 2),
                        "days_held": int((pd.Timestamp(sdate) - pd.Timestamp(r.date)).days),
                        "proceeds": round(qty * sell, 2), "profit": round(qty * sell - invested, 2), "ret": round(ret, 4), "set": k})
    return pd.DataFrame(out)


def _f(x, n=4):
    return None if x is None or pd.isna(x) or not np.isfinite(x) else round(float(x), n)


def summary(picks, today, lots_, m, sig, F):
    """Site data: today's top 20 with their score and 3-month plan, and the portfolio sets."""
    last = str(m.dates[-1])
    dt = m.dates[-1]
    rows = []
    for s, r in today.head(TOP).iterrows():
        k = m.raw_close.at[dt, s] / m.close.at[dt, s]
        rows.append({"rank": int(r["brank"]), "sym": s, "verdict": r["verdict"], "price": _f(r["price"], 2),
                     "score": int(r["score"]), "rank_score": int(r["rank_score"]), "z": bool(r["z"]),
                     "signs": [key for key, _ in SIGNS if bool(F["signs"][key].at[dt, s])],
                     "pos": _f(r["pos"]), "r20": _f(r["r20"]), "low_age": int(F["low_age"].at[dt, s]), "rebounds": int(F["nreb"].at[dt, s]),
                     "avg_up": _f(F["avg_up"].at[dt, s]), "pb": _f(F["pb"].at[dt, s], 2),
                     "dry_ratio": _f(F["dry_ratio"].at[dt, s], 2), "wake_ratio": _f(F["wake_ratio"].at[dt, s], 2),
                     "range_lo": _f(F["lo"].at[dt, s] * k, 2), "range_hi": _f(F["hi"].at[dt, s] * k, 2),
                     "target": _f(r["price"] * (1 + TARGET), 2), "target2": _f(r["price"] * (1 + TARGET2), 2),
                     "sell_by": sell_by(last)})
    sets = {}
    for k, a in SETS.items():
        L = lots_[lots_["set"] == k].drop(columns="set") if len(lots_) else pd.DataFrame()
        sm = portfolio.summary(L, m, a)
        if len(L):
            sm["totals"]["targets"] = int((L["exit"] == "target").sum())
            sm["totals"]["closed_days"] = int(L.loc[L["status"] == "closed", "date"].nunique())
        sets[k] = sm
    src = picks.groupby("source")["date"].nunique().to_dict() if len(picks) else {}
    return {"asof": last, "top": TOP, "list": rows, "signs": dict(SIGNS),
            "rules": {"no_new_low": NO_NEW_LOW, "low_window": LOW_WINDOW, "bottom": BOTTOM, "max_r20": MAX_R20, "range_days": RANGE_DAYS, "rebound": REBOUND,
                      "rebound_days": REBOUND_DAYS, "min_turnover": MIN_TURNOVER, "min_price": MIN_PRICE,
                      "target": TARGET, "target2": TARGET2, "hold_months": HOLD_MONTHS,
                      "backfill_months": BACKFILL_MONTHS, "live_from": LIVE_FROM, "min_age_months": MIN_AGE_MONTHS},
            "plan": "3month",
            "source_days": {k: int(src.get(k, 0)) for k in ("reconstructed", "backfilled", "live")},
            "first": str(picks["date"].min()) if len(picks) else None, "sets": sets}
