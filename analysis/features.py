"""
Everything measured about every stock on every day, without looking ahead.

Each feature is a date x symbol table computed only from data up to that date,
so the same numbers serve today's scores and the historical backtest.
Features are grouped into the angles shown on the site (ANGLES).
"""

import numpy as np
import pandas as pd

HORIZON = 5        # one trading week: sets the swing-detection threshold
# The timeframe scored: one month = 20 DSE trading days (Sun-Thu, about 1 Oct -> 1 Nov),
# with a +5% profit goal. thr is also the band for the rise / fall odds.
HORIZONS = {
    "short": {"days": 20, "thr": 0.05, "label": "1 month", "after": "month", "long_label": "next 20 trading days"},
}
RANGE_DAYS = 500   # "regular range" = up to 2 years of history (all we have for now)
ANALOG_K = 7


# ------------------------------------------------------------ helpers
def _sum(df, w, minp=None):
    return df.rolling(w, min_periods=minp or max(2, w // 2)).sum()


def _mean(df, w, minp=None):
    return df.rolling(w, min_periods=minp or max(2, w // 2)).mean()


def _median(df, w, minp=None):
    return df.rolling(w, min_periods=minp or max(2, w // 2)).median()


def _q(df, w, q, minp):
    return df.rolling(w, min_periods=minp).quantile(q)


def _log_ratio(a, b):
    return np.log((a + 1e-9) / (b + 1e-9))


# ------------------------------------------------------------ swings (causal zigzag)
def zigzag(close, thr):
    """
    Walk forward through one stock's closes. A swing high is confirmed once the
    price falls `thr` below it (and vice versa), so every value at day t uses only
    data up to t. Returns per-day arrays and the list of confirmed pivots.
    """
    n = len(close)
    out = {k: np.full(n, np.nan) for k in
           ["leg_dir", "leg_days", "leg_move", "up_len", "dn_len", "up_pct", "dn_pct",
            "n_legs", "regularity"]}
    pivots = []          # (index, price, kind) kind: +1 high, -1 low
    legs = []            # (dir, length, pct)
    direction = 0        # 0 = not yet known, 1 = rising leg, -1 = falling leg
    hi_i = lo_i = start = None
    for t in range(n):
        c = close[t]
        if np.isnan(c):
            continue
        th = 0.10 if np.isnan(thr[t]) else thr[t]
        if hi_i is None:
            hi_i = lo_i = start = t
        if direction >= 0 and c > close[hi_i]:
            hi_i = t
        if direction <= 0 and c < close[lo_i]:
            lo_i = t
        if direction >= 0 and c <= close[hi_i] * (1 - th):
            if direction == 1:
                legs.append((1, hi_i - start, close[hi_i] / close[start] - 1))
            pivots.append((hi_i, close[hi_i], 1))
            direction, start, lo_i = -1, hi_i, t
        elif direction <= 0 and c >= close[lo_i] * (1 + th):
            if direction == -1:
                legs.append((-1, lo_i - start, close[lo_i] / close[start] - 1))
            pivots.append((lo_i, close[lo_i], -1))
            direction, start, hi_i = 1, lo_i, t
        if direction != 0:
            out["leg_dir"][t] = direction
            out["leg_days"][t] = t - start
            out["leg_move"][t] = c / close[start] - 1
        ups = [l for l in legs if l[0] == 1]
        dns = [l for l in legs if l[0] == -1]
        out["n_legs"][t] = len(legs)
        if ups:
            out["up_len"][t] = np.median([l[1] for l in ups[-6:]])
            out["up_pct"][t] = np.median([l[2] for l in ups[-6:]])
        if dns:
            out["dn_len"][t] = np.median([l[1] for l in dns[-6:]])
            out["dn_pct"][t] = np.median([l[2] for l in dns[-6:]])
        if len(legs) >= 3:
            lens = np.array([l[1] for l in legs[-8:]], float)
            out["regularity"][t] = float(np.clip(1 - lens.std() / (lens.mean() + 1e-9), 0, 1))
    return out, pivots


# ------------------------------------------------------------ main
def build(m):
    """Return (panel, wide, extras). panel: long (date, symbol) feature table."""
    c, h, l, o = m.close, m.high, m.low, m.open
    v, val, tr = m.volume, m.value, m.trade
    ret = c.pct_change(fill_method=None).fillna(0).clip(-0.5, 0.5)
    W = {}

    # ---- A. cycle position
    # Regular range: 10th-90th percentile of up to 2 years (everything known on that day).
    # Outliers: the true lowest / highest close in that same window.
    # Current swing: the same percentiles over the last 60 days only.
    p10_all, p90_all = _q(c, RANGE_DAYS, 0.10, 120), _q(c, RANGE_DAYS, 0.90, 120)
    min_all = c.rolling(RANGE_DAYS, min_periods=120).min()
    max_all = c.rolling(RANGE_DAYS, min_periods=120).max()
    p10_60, p90_60 = _q(c, 60, 0.10, 40), _q(c, 60, 0.90, 40)
    max120 = c.rolling(120, min_periods=40).max()
    W["band_all"] = ((c - p10_all) / (p90_all - p10_all).replace(0, np.nan)).clip(-1, 2)
    W["band60"] = ((c - p10_60) / (p90_60 - p10_60).replace(0, np.nan)).clip(-1, 2)
    up_room = (p90_all / c - 1).clip(-0.5, 2)
    down_risk = (1 - min_all / c).clip(0, 1)
    W["up_room"], W["down_risk"] = up_room, down_risk
    W["reward_risk"] = np.log((up_room.clip(lower=0) + 0.02) / (down_risk + 0.02)).clip(-3, 3)

    std60 = ret.rolling(60, min_periods=20).std()
    thr = (2 * std60 * np.sqrt(HORIZON)).clip(0.06, 0.25)
    zz = {k: pd.DataFrame(np.nan, index=c.index, columns=c.columns) for k in
          ["leg_dir", "leg_days", "leg_move", "up_len", "dn_len", "up_pct", "dn_pct", "n_legs", "regularity"]}
    pivots = {}
    for s in c.columns:
        out, piv = zigzag(c[s].values, thr[s].values)
        for k, arr in out.items():
            zz[k][s] = arr
        pivots[s] = piv
    typ_len = zz["up_len"].where(zz["leg_dir"] == 1, zz["dn_len"])
    typ_pct = zz["up_pct"].where(zz["leg_dir"] == 1, -zz["dn_pct"])
    W["leg_dir"] = zz["leg_dir"].fillna(0)
    W["leg_progress"] = (zz["leg_days"] / typ_len).clip(0, 3)
    W["leg_done"] = (zz["leg_move"].abs() / typ_pct.abs().replace(0, np.nan)).clip(0, 3)
    W["up_leg_young"] = ((W["leg_dir"] == 1) & (W["leg_progress"] < 0.6)).astype(float)
    W["down_leg_old"] = ((W["leg_dir"] == -1) & (W["leg_progress"] > 0.8)).astype(float)
    for k in ["leg_days", "leg_move", "up_len", "dn_len", "up_pct", "dn_pct", "n_legs", "regularity"]:
        W[k] = zz[k]

    # ---- B. trend & momentum
    for n in (5, 10, 20, 60):
        W[f"ret{n}"] = c / c.shift(n) - 1
    ma20, ma50 = _mean(c, 20), _mean(c, 50, 30)
    W["dist_ma20"] = (c / ma20 - 1).clip(-0.5, 0.5)
    W["dist_ma50"] = (c / ma50 - 1).clip(-0.5, 0.5)
    W["ma20_slope"] = (ma20 / ma20.shift(5) - 1).clip(-0.3, 0.3)
    gain = ret.clip(lower=0).ewm(alpha=1 / 14, min_periods=14).mean()
    loss = (-ret.clip(upper=0)).ewm(alpha=1 / 14, min_periods=14).mean()
    W["rsi"] = 100 - 100 / (1 + gain / loss.replace(0, np.nan))
    W["rsi"] = W["rsi"].fillna(50)
    W["higher_low"] = (l.rolling(10).min() / l.shift(10).rolling(10).min() - 1).clip(-0.5, 0.5)
    # Turn-around signs for falling shares (used by the Buy rule, not the model).
    W["ma5_vs_ma10"] = (_mean(c, 5, 5) / _mean(c, 10, 10) - 1).clip(-0.5, 0.5)
    W["off_low10"] = (c / l.rolling(10, min_periods=5).min() - 1).clip(0, 2)
    # Where the price sits against its last month: below the 20-day high, above the 20-day low (journey label).
    W["dd20"] = (c / c.rolling(20, min_periods=10).max() - 1).clip(-1, 0)
    W["up20"] = (c / c.rolling(20, min_periods=10).min() - 1).clip(0, 5)

    # ---- C. money flow
    med_v120 = _median(v, 120, 40)
    W["vol_ratio5"] = _log_ratio(_mean(v, 5), med_v120).clip(-4, 4)
    W["vol_ratio20"] = _log_ratio(_mean(v, 20), med_v120).clip(-4, 4)
    up_v = _sum(v.where(ret > 0, 0), 20)
    dn_v = _sum(v.where(ret < 0, 0), 20)
    W["updown_vol"] = _log_ratio(up_v, dn_v).clip(-4, 4)
    tsize = v / tr.replace(0, np.nan)
    W["trade_size"] = _log_ratio(_mean(tsize, 10, 3), _median(tsize, 120, 30)).clip(-3, 3).fillna(0)
    rng = (h - l).replace(0, np.nan)
    W["close_loc"] = _mean((((c - l) - (h - c)) / rng).fillna(0), 5)
    W["pv_diverge"] = (np.sign(W["ret10"]) * -W["vol_ratio20"]).clip(-4, 4)

    # ---- C2. volume-backed breakout & resistance zone
    brk = breakout(c, h, l, val, m.traded)
    W.update(brk)
    zone = resistance_zone(c, h)
    W.update(zone)
    W.update(support_zone(c))
    W.update(smart_money(c, h, l, v, val, ret, W["vol_ratio20"], W["trade_size"]))
    W.update(retest(c, l, W["brk_last_days"], W["brk_last_dist"]))
    W.update(spring(W["sm_state"], W["vol_breakout"], W["vol_breakout5"]))

    # ---- D. liquidity
    W["liq_value"] = np.log1p(_median(val, 60, 20))
    W["zero_days"] = _mean((v == 0).astype(float), 60, 20)
    W["med_trades"] = _median(tr, 60, 20)
    W["exit_days"] = (0.5 / _median(val, 60, 20).replace(0, np.nan)).clip(0, 50).fillna(50)  # days to sell Tk 0.5 mn at 100% of turnover

    # ---- E. risk
    W["vol20"] = ret.rolling(20, min_periods=10).std()
    W["vol60"] = std60
    W["uc_hits20"] = _sum((ret >= 0.095).astype(float), 20)
    W["lc_hits20"] = _sum((ret <= -0.095).astype(float), 20)
    W["drawdown120"] = (c / max120 - 1).clip(-1, 0)
    W["gap_down20"] = _sum((o / c.shift(1) - 1 < -0.05).astype(float), 20)
    # How far the day's high usually reaches above yesterday's close (a resting take-profit
    # order fills there even if the share closes lower), and how often it gets +5% intraday.
    reach = (h / c.shift(1) - 1).where(m.traded).clip(0, 0.15)
    W["reach20"] = _mean(reach.fillna(0), 20)
    W["reach5_hits20"] = _sum((reach >= 0.05).astype(float), 20)
    W["stop_dist"], W["stop_basis"] = dynamic_stop(c, W["vol20"])
    W["stop_sig"] = (W["stop_dist"] / (W["vol20"] * np.sqrt(20)).replace(0, np.nan)).clip(0, 5)
    # The share's usual price level: its 2-year average, unless it has moved to a new range
    # (last year's average 30%+ away from the year before's), then last year's average.
    avg2y = c.rolling(RANGE_DAYS, min_periods=120).mean()
    avg1y = c.rolling(250, min_periods=120).mean()
    shifted = ((avg1y / c.shift(250).rolling(250, min_periods=60).mean() - 1).abs() > 0.30)
    fair = avg2y.where(~shifted, avg1y)
    W["fair_shift"] = shifted.astype(float).where(c.notna())
    W["dev2y"] = (c / fair - 1).clip(-0.9, 3)
    W["target_dist"], W["target_basis"] = dynamic_target(c, W["vol20"], {1: c.rolling(60, min_periods=20).max(), 2: fair, 3: p90_all,
                                                                      4: c * (1 + zone["res_dist"].where(zone["res_dist"] < RES_NONE))})
    W["target_stop"] = (W["target_dist"] / W["stop_dist"]).clip(0, 5)

    # ---- F. relative strength & market
    mk = m.index
    mret5 = mk["cap_level"].pct_change(5)
    mret20 = mk["cap_level"].pct_change(20)
    sec_level = (1 + m.sector_ret.fillna(0)).cumprod()
    sec = m.info["sector"]
    s5 = (sec_level / sec_level.shift(5) - 1)[sec.values].set_axis(c.columns, axis=1)
    s20 = (sec_level / sec_level.shift(20) - 1)[sec.values].set_axis(c.columns, axis=1)
    W["rel_mkt5"] = W["ret5"].sub(mret5, axis=0)
    W["rel_mkt20"] = W["ret20"].sub(mret20, axis=0)
    W["rel_sec5"] = W["ret5"] - s5
    W["rel_sec20"] = W["ret20"] - s20
    W["sec_ret20"] = s20

    market = market_state(m, W, ret)
    for k in ["mkt_ret5", "mkt_ret20", "breadth", "adv_dec5", "turnover_trend", "mood"]:
        W[k] = pd.DataFrame(np.repeat(market[k].values[:, None], len(c.columns), axis=1),
                            index=c.index, columns=c.columns)

    # ---- G. fundamentals (latest weekly snapshot, held constant)
    info = m.info
    stat = pd.DataFrame(index=c.columns)
    for cat in "ABNZ":
        stat[f"cat_{cat}"] = (info["market_category"] == cat).astype(float)
    stat["is_fund"] = info["is_fund"].astype(float)
    stat["is_bond"] = (~info["is_equity"]).astype(float)
    stat["log_mcap"] = np.log1p(info["market_cap_mn"].fillna(0))
    stat["log_paidup"] = np.log1p(info["paid_up_capital_mn"].fillna(0))
    stat["sponsor_pct"] = info["sponsor_pct"].fillna(0) / 100
    stat["institute_pct"] = info["institute_pct"].fillna(0) / 100
    stat["foreign_pct"] = info["foreign_pct"].fillna(0) / 100
    stat["public_pct"] = info["public_pct"].fillna(0) / 100
    stat["log_float"] = np.log1p(info["float_cr"].fillna(0) * 10)          # free float, Tk mn
    stat["reserve_neg"] = (info["reserve_mn"].fillna(0) < 0).astype(float)
    for k in stat.columns:
        W[k] = pd.DataFrame(np.repeat(stat[k].values[None, :], len(c.index), axis=0),
                            index=c.index, columns=c.columns)
    face = info["face_value"].replace(0, np.nan)
    W["px_face"] = np.log(m.raw_close / face).clip(-3, 6)

    # ---- H. junk pattern & behaviour type
    spikes = (v > 5 * med_v120).astype(float)
    W["spikes250"] = _sum(spikes, 250, 60)
    W["uc_hits250"] = _sum((ret >= 0.095).astype(float), 250, 60)
    W["pump250"] = W["ret20"].rolling(250, min_periods=60).max().clip(0, 3)
    er_num = np.log(c / c.shift(120)).abs()
    er_den = np.log1p(ret).abs().rolling(120, min_periods=60).sum()
    W["trend_eff"] = (er_num / er_den.replace(0, np.nan)).clip(0, 1)
    junk = junk_score(W, stat)
    W["junk_score"] = junk
    btype = behaviour_type(W, junk)
    stage = junk_stage(W, c, v, med_v120)
    for k in ["accumulation", "markup", "distribution", "dump"]:
        W[f"stage_{k}"] = (stage == k).astype(float)
    for k in ["cycler", "trender", "junk", "dead"]:
        W[f"type_{k}"] = (btype == k).astype(float)
    W["cyc_x_band"] = W["type_cycler"] * (0.5 - W["band_all"].fillna(0.5))
    W["junk_x_markup"] = W["type_junk"] * W["stage_markup"]
    W["junk_x_dist"] = W["type_junk"] * W["stage_distribution"]

    # ---- I. similar past setups, for each timeframe
    fwd, fwd_max, analogs = {}, {}, {}
    for key, hz in HORIZONS.items():
        fwd[key] = c.shift(-hz["days"]) / c - 1
        # best close reached within the period (did it touch the profit goal at any point?)
        fwd_max[key] = c.rolling(hz["days"]).max().shift(-hz["days"]) / c - 1
        a_ret, a_win, analogs[key] = analog_features(W, fwd[key], hz["days"])
        W[f"analog_ret_{key}"], W[f"analog_win_{key}"] = a_ret, a_win

    history_days = c.notna().cumsum()
    W["history_days"] = history_days
    from .patterns import chasing_wide
    W["chasing"] = chasing_wide(c, v).astype(float)      # loud jump today: Buys ranked lower (analyze.CHASE_PENALTY)

    panel = pd.concat({k: W[k].stack(future_stack=True) for k in FEATURES + INFO_COLS}, axis=1)
    panel.index.names = ["date", "symbol"]
    extras = {"pivots": pivots, "btype": btype, "stage": stage, "market": market,
              "fwd": fwd, "fwd_max": fwd_max, "analogs": analogs, "bands": {"p10_60": p10_60, "p90_60": p90_60,
              "p10_all": p10_all, "p90_all": p90_all, "min_all": min_all, "max_all": max_all},
              "wide": W}
    return panel, extras


BRK_DAYS = 20       # breakout: close above the highest close of the previous 20 sessions
BRK_VOL = 2.0       # on turnover of 2x+ its average over those 20 traded sessions
BRK_LOC = 0.5       # closing in the upper half of the day's range (buyers held it)
BRK_HOLD = 5        # a breakout still counts for 5 sessions while the price holds above the old high


def breakout(c, h, l, val, traded):
    """
    Volume-backed breakout, known on the day: today's close clears the highest close of the
    previous 20 sessions, on at least 2x the average turnover of those sessions (no-trade days
    left out), closing in the upper half of the day's range. Recent breakouts (last 5 sessions)
    still count while the close holds above the level they broke.
    """
    prior_hi = c.shift(1).rolling(BRK_DAYS, min_periods=10).max()
    avg_val = val.where(traded & (val > 0)).shift(1).rolling(BRK_DAYS, min_periods=5).mean()
    vx = (val / avg_val).where(traded)
    loc = ((c - l) / (h - l).replace(0, np.nan)).fillna(0.5)
    today = (c > prior_hi) & (vx >= BRK_VOL) & (loc >= BRK_LOC)
    level = prior_hi.where(today).ffill(limit=BRK_HOLD - 1)                  # the level the latest breakout cleared
    recent = today.astype(float).rolling(BRK_HOLD, min_periods=1).max() > 0
    held = recent & (c > level)
    # The latest volume-backed breakout of the last year, however old: sessions since, and the level it cleared vs today.
    pos = pd.DataFrame(np.arange(len(c))[:, None].repeat(c.shape[1], 1), index=c.index, columns=c.columns)
    last_pos = pos.where(today).ffill()
    last_days = (pos - last_pos).where(c.notna())
    last_days = last_days.where(last_days <= RES_LOOK)
    last_level = prior_hi.where(today).ffill().where(last_days.notna())
    return {"brk_last_days": last_days, "brk_last_dist": (last_level / c - 1),
            "brk_dist20": (c / prior_hi - 1).clip(-0.5, 0.5),
            "brk_valx": np.log(vx.clip(lower=0.05)).clip(-3, 3).fillna(0),
            "vol_breakout": today.astype(float).where(c.notna()),
            "vol_breakout5": held.astype(float).where(c.notna()),
            "brk_level_dist": (level / c - 1).where(held).clip(-0.5, 0)}


SM_DAYS = 20        # smart-money read: the last 20 sessions
SM_RANGE = 0.12     # price held in a tight box: highest close under 12% above the lowest
SM_MOVE = (-0.05, 0.08)   # and not already running or collapsing over those 20 sessions
SM_HOLD = 3         # shown after 3 sessions in a row
SM_FLOW = 0.20      # net turnover: up-day minus down-day turnover, 20%+ of all turnover


def smart_money(c, h, l, v, val, ret, vol_ratio20, trade_size):
    """
    Smart-money footprint over the last 20 sessions, known on the day (display only, not a model input).
    Big buyers who want a lot of a share without chasing it push turnover up while the price stays
    in a box, and most of that turnover lands on up days (an on-balance-volume read). Sellers leave
    the mirror image.
      2  Strong accumulation: box + net up-day turnover 20%+ + turnover above its 6-month norm
         + closes mostly near the day's high (money flow) + bigger trades than usual
      1  Accumulation: box + net up-day turnover 20%+ + turnover above its 6-month norm
     -1  Distribution: box + net down-day turnover 20%+ + turnover above its 6-month norm
    Each is shown only after 3 sessions in a row and while the money flow agrees (see below).
    """
    side = np.sign(ret.fillna(0))
    tot = val.rolling(SM_DAYS, min_periods=15).sum().replace(0, np.nan)
    flow = (side * val).rolling(SM_DAYS, min_periods=15).sum() / tot
    clv = (((c - l) - (h - c)) / (h - l).replace(0, np.nan)).fillna(0)
    cmf = (clv * v).rolling(SM_DAYS, min_periods=15).sum() / v.rolling(SM_DAYS, min_periods=15).sum().replace(0, np.nan)
    box = c.rolling(SM_DAYS, min_periods=15).max() / c.rolling(SM_DAYS, min_periods=15).min() - 1
    mv = c / c.shift(SM_DAYS) - 1
    quiet = (box < SM_RANGE) & (mv >= SM_MOVE[0]) & (mv <= SM_MOVE[1])
    busy = vol_ratio20 > 0
    acc = quiet & busy & (flow >= SM_FLOW)
    strong = acc & (cmf > 0.05) & (trade_size > 0)
    dist = quiet & busy & (flow <= -SM_FLOW)
    state = pd.DataFrame(0.0, index=c.index, columns=c.columns).mask(acc, 1.0).mask(strong, 2.0).mask(dist, -1.0)
    # sessions in a row on the same side (accumulation 1 and 2 count together)
    sv = np.sign(state.values)
    st = np.zeros_like(sv)
    for t in range(len(sv)):
        prev = st[t - 1] if t else 0
        same = (sv[t] == sv[t - 1]) if t else np.zeros(sv.shape[1], bool)
        st[t] = np.where(sv[t] != 0, np.where(same, prev + 1, 1), 0)
    # Shown only once the footprint has held SM_HOLD sessions in a row, and only while the money flow
    # agrees (buying: closes not mostly near the day's low; selling: not mostly near the high), so a
    # window that merely drops an old run doesn't flash a one-day signal.
    streak = pd.DataFrame(st, index=c.index, columns=c.columns)
    shown = (streak >= SM_HOLD) & (((state > 0) & (cmf >= 0)) | ((state < 0) & (cmf <= 0)))
    state = state.where(shown, 0.0)
    ok = c.notna()
    return {"sm_state": state.where(ok), "sm_flow": flow.clip(-1, 1).where(ok), "sm_cmf": cmf.clip(-1, 1).where(ok),
            "sm_box": box.where(ok), "sm_move": mv.where(ok),
            "sm_days": pd.DataFrame(st, index=c.index, columns=c.columns).where(ok)}


SPRING_LOOK = 20    # breakout after accumulation: accumulation flagged in the 20 sessions before the breakout


def spring(sm_state, vb, vb5):
    """
    Volume-backed breakout that comes after smart-money accumulation (display only, not a model input):
      2  breakout today, with accumulation (3+ sessions, money flow agreeing) flagged in the 20 sessions before it
      1  that breakout was in the last 5 sessions and the price still holds above the level it cleared
    """
    acc_before = (sm_state > 0).astype(float).shift(1).rolling(SPRING_LOOK, min_periods=1).max() > 0
    today = (vb > 0) & acc_before
    last_was = today.astype(float).where(vb > 0).ffill().fillna(0) > 0      # the latest breakout came after accumulation
    held = (vb5 > 0) & last_was
    state = pd.DataFrame(0.0, index=vb.index, columns=vb.columns).mask(held, 1.0).mask(today, 2.0)
    return {"spring": state.where(vb.notna())}


RT_FROM, RT_TO = 3, 30   # a retest of a volume-backed breakout 3-30 sessions old
RT_RAN = 0.03       # after the breakout the price ran 3%+ above the level it cleared
RT_NEAR = 0.03      # and today's low came back to within 3% of that level
RT_HOLD = -0.01     # closing no more than 1% under it (holding); 3%+ under = failed
RT_FAIL = -0.03


def retest(c, l, brk_days, brk_dist):
    """
    Retest of the latest volume-backed breakout, known on the day (display only, not a model input):
      1  Retesting and holding: the price ran 3%+ above the broken level, came back so today's low is
         within 3% of it, and closed no more than 1% under it (old resistance acting as support)
     -1  Failed retest: it closed 3%+ under the level in the last 5 sessions and is still under it
    """
    level = c * (1 + brk_dist)
    T = len(c)
    cv, dv = c.values, brk_days.values
    peak = np.full(cv.shape, np.nan)
    for t in range(T):
        d = dv[t]
        okd = ~np.isnan(d) & (d >= 1) & (d <= RT_TO)
        if not okd.any():
            continue
        for j in np.flatnonzero(okd):
            peak[t, j] = np.nanmax(cv[t - int(d[j]):t + 1, j])
    peak = pd.DataFrame(peak, index=c.index, columns=c.columns)
    window = (brk_days >= RT_FROM) & (brk_days <= RT_TO) & (peak >= level * (1 + RT_RAN))
    hold = window & (l <= level * (1 + RT_NEAR)) & (c >= level * (1 + RT_HOLD))
    broke = window & (c < level * (1 + RT_FAIL))
    failed = broke & (broke & ~broke.shift(1, fill_value=False)).astype(float).rolling(5, min_periods=1).max().astype(bool)
    state = pd.DataFrame(0.0, index=c.index, columns=c.columns).mask(hold, 1.0).mask(failed, -1.0)
    ok = c.notna()
    return {"rt_state": state.where(ok), "rt_peak_dist": (peak / c - 1).where(window & ok),
            "rt_low_dist": (l / level - 1).where(window & ok)}


RES_LOOK = 250      # resistance from swing highs of the last year
RES_PEAK = 10       # a swing high is the highest close within 10 sessions either side (confirmed 10 sessions later)
RES_BAND = 0.03     # swing highs within 3% of each other form one zone
RES_NONE = 0.30     # distance used when no zone sits above the price


def resistance_zone(c, h):
    """
    Nearest resistance zone above today's close, known on the day: swing highs of the last year
    (a close that is the highest within 10 sessions either side, so it is confirmed 10 sessions
    later), grouped when within 3% of the nearest one above the price. The zone runs from the
    lowest of those closes to the highest day's high among them; touches = how many swing highs
    formed it (more touches, stronger ceiling).
    """
    win = 2 * RES_PEAK + 1
    peak = (c == c.rolling(win, center=True, min_periods=win).max()) & c.notna()
    known = peak.shift(RES_PEAK, fill_value=False)        # known on day t: peaks at t-10 and earlier
    cv, hv = c.values, h.values
    kv = known.values
    T, N = cv.shape
    lo = np.full((T, N), np.nan)
    hi = np.full((T, N), np.nan)
    n = np.zeros((T, N))
    for j in range(N):
        for t in range(T):
            p = cv[t, j]
            if np.isnan(p):
                continue
            a = max(0, t - RES_LOOK)
            idx = np.flatnonzero(kv[a:t + 1, j]) + a - RES_PEAK          # peak days, known by t
            idx = idx[idx >= 0]
            if not len(idx):
                continue
            pk = cv[idx, j]
            above = pk > p * 1.005
            if not above.any():
                continue
            near = pk[above].min()
            sel = above & (pk <= near * (1 + RES_BAND))
            lo[t, j], hi[t, j], n[t, j] = near, max(hv[idx[sel], j].max(), pk[sel].max()), sel.sum()
    lo = pd.DataFrame(lo, index=c.index, columns=c.columns)
    hi = pd.DataFrame(hi, index=c.index, columns=c.columns)
    dist = (lo / c - 1).clip(0, 1)
    return {"res_dist": dist.fillna(RES_NONE).where(c.notna()),
            "res_width": (hi / lo - 1).clip(0, 0.2).fillna(0).where(c.notna()),
            "res_touches": pd.DataFrame(n, index=c.index, columns=c.columns).where(c.notna()),
            "res_near": (dist < 0.03).astype(float).where(c.notna()),
            "res_top_dist": (hi / c - 1).clip(0, 1)}


def support_zone(c):
    """
    Nearest support zone below today's close, known on the day (display only, not a model input):
    the mirror of resistance_zone. Swing lows of the last year (a close that is the lowest within
    10 sessions either side, confirmed 10 sessions later), grouped when within 3% of the nearest one
    below the price. The zone runs from the lowest of those closes to the highest (closes, since the
    stop is judged on the close); touches = how many swing lows formed it. A close below it means the floor gave way.
    """
    win = 2 * RES_PEAK + 1
    trough = (c == c.rolling(win, center=True, min_periods=win).min()) & c.notna()
    kv = trough.shift(RES_PEAK, fill_value=False).values
    cv = c.values
    T, N = cv.shape
    top = np.full((T, N), np.nan)
    bot = np.full((T, N), np.nan)
    n = np.zeros((T, N))
    for j in range(N):
        for t in range(T):
            p = cv[t, j]
            if np.isnan(p):
                continue
            a = max(0, t - RES_LOOK)
            idx = np.flatnonzero(kv[a:t + 1, j]) + a - RES_PEAK
            idx = idx[idx >= 0]
            if not len(idx):
                continue
            pk = cv[idx, j]
            below = pk < p * 0.995
            if not below.any():
                continue
            near = pk[below].max()
            sel = below & (pk >= near * (1 - RES_BAND))
            top[t, j], bot[t, j], n[t, j] = near, pk[sel].min(), sel.sum()
    top = pd.DataFrame(top, index=c.index, columns=c.columns)
    bot = pd.DataFrame(bot, index=c.index, columns=c.columns)
    return {"sup_dist": (top / c - 1).clip(-1, 0).where(c.notna()),
            "sup_bot_dist": (bot / c - 1).clip(-1, 0).where(c.notna()),
            "sup_touches": pd.DataFrame(n, index=c.index, columns=c.columns).where(c.notna())}


STOP_RANGE = (0.03, 0.12)
STOP_BASIS = {0: "20-day low", 1: "3-month low", 2: "volatility"}


def dynamic_stop(c, vol):
    """
    Each share's own stop-loss distance, known on the day (no look-ahead):
    just under the nearest support (lowest close of the last 20 sessions, else of the
    last 60), less half a normal day's move as a buffer; used only if it sits between
    max(3%, 1.2 normal days) and 12% below the price. Otherwise a volatility stop:
    the share's usual 2-week swing, clipped to 4-12%.
    """
    sd = vol.clip(0.005, 0.08).fillna(0.02)
    lo = np.maximum(STOP_RANGE[0], 1.2 * sd)
    dist = pd.DataFrame(np.nan, index=c.index, columns=c.columns)
    basis = pd.DataFrame(2.0, index=c.index, columns=c.columns)
    for code, n in [(1, 60), (0, 20)]:                  # 20-day low overwrites, so it wins when both fit
        d = 1 - c.rolling(n, min_periods=10).min() * (1 - 0.5 * sd) / c
        ok = (d >= lo) & (d <= STOP_RANGE[1])
        dist = dist.mask(ok, d)
        basis = basis.mask(ok, code)
    volstop = (sd * np.sqrt(10)).clip(0.04, STOP_RANGE[1])
    dist = dist.fillna(volstop).where(c.notna())
    return dist, basis.where(c.notna())


GOAL_MIN, GOAL_MAX = 0.05, 0.15
TARGET_BASIS = {0: "minimum goal", 1: "3-month high", 2: "usual price level", 3: "top of regular range", 4: "resistance zone"}


def dynamic_target(c, vol, levels):
    """
    Each share's own take-profit (never below +5%), known on the day: the nearest resistance
    above the price, less 1% so the sell order gets filled before it - the 3-month high, the
    2-year average, the top of the 2-year regular range, or the bottom of the nearest resistance
    zone (swing highs of the last year) - if it is at least 5% away and
    within what the share usually moves in a month (1.2 x daily swing x sqrt(20), max 15%).
    Otherwise +5%.
    """
    sd = vol.clip(0.005, 0.08).fillna(0.02)
    cap = (1.2 * sd * np.sqrt(20)).clip(GOAL_MIN, GOAL_MAX)
    best = pd.DataFrame(np.inf, index=c.index, columns=c.columns)
    basis = pd.DataFrame(0.0, index=c.index, columns=c.columns)
    for code, lvl in levels.items():
        d = lvl * 0.99 / c - 1
        ok = (d >= GOAL_MIN) & (d <= cap) & (d < best)
        best = best.mask(ok, d)
        basis = basis.mask(ok, code)
    dist = best.where(np.isfinite(best), GOAL_MIN).where(c.notna())
    return dist, basis.where(c.notna())


MOOD_WINDOW = 500                      # ~2 years of sessions to rank against (at least 120)
MOOD_WEIGHTS = {"trend": 0.30, "breadth": 0.30, "risers": 0.15, "week": 0.15, "volume": 0.10}
MOOD_CUTS = [10, 25, 40, 60, 75, 90]    # score edges between the levels below
MOOD_LEVELS = ["Hostile", "Weak", "Soft", "Neutral", "Firm", "Strong", "Hot"]
MOOD_HYST = 3                           # the label changes only once the score is this far past an edge


def _past_rank(x, window=MOOD_WINDOW, min_periods=120):
    """0..1: share of the previous `window` sessions with a lower value (ties count half). Known on the day."""
    def f(a):
        v, h = a[-1], a[:-1]
        h = h[~np.isnan(h)]
        if np.isnan(v) or len(h) < min_periods - 1:
            return np.nan
        return ((h < v).sum() + 0.5 * (h == v).sum()) / len(h)
    return x.rolling(window + 1, min_periods=min_periods).apply(f, raw=True)


def mood_labels(score):
    """Band the 0-100 mood into MOOD_LEVELS; keep the previous label until the score is MOOD_HYST past its edges."""
    edges = [-np.inf] + MOOD_CUTS + [np.inf]
    out, cur = [], None
    for v in score:
        if np.isnan(v):
            out.append(None)
            continue
        new = int(np.searchsorted(MOOD_CUTS, v, side="right"))
        if cur is None or (new != cur and not (edges[cur] - MOOD_HYST <= v <= edges[cur + 1] + MOOD_HYST)):
            cur = new
        out.append(MOOD_LEVELS[cur])
    return pd.Series(out, index=score.index, dtype=object)


def market_state(m, W, ret):
    eq = m.info.index[m.info["is_equity"] & ~m.info["is_fund"]]
    mk = m.index
    ma20 = _mean(m.close[eq], 20)
    traded = m.traded[eq]
    df = pd.DataFrame(index=m.dates)
    df["mkt_ret5"] = mk["cap_level"].pct_change(5)
    df["mkt_ret20"] = mk["cap_level"].pct_change(20)
    df["eq_ret20"] = mk["eq_level"].pct_change(20)
    df["breadth"] = (m.close[eq] > ma20).where(ma20.notna()).mean(axis=1)
    up = ((ret[eq] > 0) & traded).sum(axis=1)
    dn = ((ret[eq] < 0) & traded).sum(axis=1)
    df["adv_dec5"] = ((up - dn).rolling(5).sum() / (up + dn).rolling(5).sum()).fillna(0)
    to = mk["turnover"]
    df["turnover_trend"] = np.log(to.rolling(20, min_periods=10).mean() / to.rolling(120, min_periods=40).mean())
    df["near_low"] = (W["band60"][eq] < 0.2).mean(axis=1)
    df["near_high"] = (W["band60"][eq] > 0.8).mean(axis=1)
    df["up_count"], df["down_count"] = up, dn
    df["turnover"] = to
    # Mood, 0 (worst) .. 100 (best): each input is ranked against its own last MOOD_WINDOW sessions,
    # so every input uses its full range; the blend is ranked again ("better than X% of past days"),
    # smoothed over 3 days, and banded into MOOD_LEVELS with a little hysteresis so it doesn't flicker.
    parts = pd.DataFrame({
        "trend": _past_rank(df["mkt_ret20"]),
        "breadth": _past_rank(df["breadth"]),
        "risers": _past_rank(df["adv_dec5"]),
        "week": _past_rank(df["mkt_ret5"]),
        "volume": _past_rank(df["turnover_trend"] * np.sign(df["mkt_ret20"])),
    })
    for k in parts:
        df["mood_" + k] = parts[k] * 100
    blend = sum(parts[k] * w for k, w in MOOD_WEIGHTS.items())
    df["mood"] = (_past_rank(blend) * 100).ewm(span=3).mean()
    df["mood_label"] = mood_labels(df["mood"])
    df["mood_chg5"] = df["mood"] - df["mood"].shift(5)
    return df


def junk_score(W, stat):
    """0..1 cross-sectional rank blend of pump-and-dump traits."""
    parts = [
        W["spikes250"].rank(axis=1, pct=True),
        W["uc_hits250"].rank(axis=1, pct=True),
        W["pump250"].rank(axis=1, pct=True),
        W["vol60"].rank(axis=1, pct=True),
        (-W["log_paidup"]).rank(axis=1, pct=True),
    ]
    score = sum(parts) / len(parts)
    score = score + 0.15 * W["cat_Z"] + 0.05 * W["cat_B"] - 0.10 * W["cat_A"]
    return score.clip(0, 1)


def behaviour_type(W, junk):
    t = pd.DataFrame("mixed", index=junk.index, columns=junk.columns)
    cycler = (W["n_legs"] >= 4) & (W["regularity"] >= 0.35)
    trender = W["trend_eff"] >= 0.30
    dead = (W["med_trades"] < 15) | (W["zero_days"] > 0.25) | (np.expm1(W["liq_value"]) < 0.3)
    t = t.mask(cycler, "cycler").mask(trender, "trender").mask(junk >= 0.62, "junk").mask(dead, "dead")
    return t.where(W["liq_value"].notna(), "new")


def junk_stage(W, c, v, med_v120):
    vr5 = v.rolling(5, min_periods=3).mean() / med_v120
    vr10 = v.rolling(10, min_periods=5).mean() / med_v120
    vr20 = v.rolling(20, min_periods=10).mean() / med_v120
    max20, min20 = c.rolling(20, min_periods=10).max(), c.rolling(20, min_periods=10).min()
    max40, min40 = c.rolling(40, min_periods=20).max(), c.rolling(40, min_periods=20).min()
    s = pd.DataFrame("quiet", index=c.index, columns=c.columns)
    accum = (max20 / min20 - 1 < 0.12) & (vr20 > 1.1) & (vr20 < 3) & (W["trade_size"] > 0.1)
    markup = (W["ret10"] > 0.15) & (vr10 > 2)
    distrib = (max20 / min40 - 1 > 0.25) & (c / max20 > 0.85) & (W["ret5"] >= -0.06) & (W["ret5"] <= 0.04) & (vr5 > 1.5)
    dump = (c / max40 < 0.80) & (W["ret5"] < -0.05)
    return s.mask(accum, "accumulation").mask(markup, "markup").mask(distrib, "distribution").mask(dump, "dump")


ANALOG_KEYS = ["band_all", "band60", "leg_dir", "leg_progress", "ret5", "ret20", "vol_ratio5", "updown_vol", "rsi"]
ANALOG_SCALE = {"ret5": 10, "ret20": 5, "rsi": 1 / 25, "leg_progress": 0.5}


def analog_features(W, fwd, horizon):
    """For each stock and day: outcome of the K most similar earlier days of the same stock."""
    idx, cols = fwd.index, fwd.columns
    a_ret = pd.DataFrame(np.nan, index=idx, columns=cols)
    a_win = pd.DataFrame(np.nan, index=idx, columns=cols)
    latest = {}
    for s in cols:
        X = np.column_stack([
            (W[k][s].values - (50 if k == "rsi" else 0)) * ANALOG_SCALE.get(k, 1) for k in ANALOG_KEYS])
        f = fwd[s].values
        ok = ~np.isnan(X).any(axis=1)
        T = len(idx)
        D = np.sqrt(((X[:, None, :] - X[None, :, :]) ** 2).sum(-1))
        tt, ss = np.meshgrid(np.arange(T), np.arange(T), indexing="ij")
        valid = (ss <= tt - horizon) & ok[None, :] & ok[:, None] & ~np.isnan(f)[None, :]
        D = np.where(valid, D, np.inf)
        r_arr, w_arr = np.full(T, np.nan), np.full(T, np.nan)
        for t in range(T):
            if valid[t].sum() < 20:
                continue
            nn = np.argpartition(D[t], ANALOG_K)[:ANALOG_K]
            r_arr[t] = f[nn].mean()
            w_arr[t] = (f[nn] > 0).mean()
            if t == T - 1:
                nn = nn[np.argsort(D[t][nn])]
                latest[s] = [(str(idx[i]), float(f[i])) for i in nn]
        a_ret[s], a_win[s] = r_arr, w_arr
    return a_ret.clip(-0.6, 0.6), a_win, latest


# ------------------------------------------------------------ feature list
ANGLES = {
    "Cycle position": ["dev2y", "band_all", "band60", "reward_risk", "leg_dir", "leg_progress", "leg_done",
                       "up_leg_young", "down_leg_old", "cyc_x_band"],
    "Trend & momentum": ["ret5", "ret10", "ret20", "ret60", "dist_ma20", "dist_ma50", "ma20_slope",
                         "rsi", "higher_low"],
    "Money flow": ["vol_ratio5", "vol_ratio20", "updown_vol", "trade_size", "close_loc", "pv_diverge"],
    "Breakout & resistance": ["brk_dist20", "brk_valx", "vol_breakout", "vol_breakout5", "res_dist", "res_width", "res_touches", "res_near"],
    "Liquidity": ["liq_value", "zero_days"],
    "Risk": ["vol20", "vol60", "reach20", "reach5_hits20", "uc_hits20", "lc_hits20", "drawdown120", "gap_down20", "stop_dist", "stop_sig",
             "target_dist", "target_stop"],
    "Relative strength": ["rel_mkt5", "rel_mkt20", "rel_sec5", "rel_sec20", "sec_ret20"],
    "Market mood": ["mkt_ret5", "mkt_ret20", "breadth", "adv_dec5", "turnover_trend", "mood"],
    "Fundamentals": ["cat_A", "cat_B", "cat_Z", "is_fund", "is_bond", "log_mcap", "sponsor_pct",
                     "institute_pct", "foreign_pct", "reserve_neg", "px_face"],
    "Junk pattern": ["junk_score", "spikes250", "pump250", "stage_accumulation", "stage_markup",
                     "stage_distribution", "stage_dump", "type_junk", "type_dead", "type_cycler",
                     "type_trender", "junk_x_markup", "junk_x_dist"],
    "Similar setups": ["analog_ret_short", "analog_win_short"],
}
FEATURES = [f for fs in ANGLES.values() for f in fs]
# Market mood is the same for every share and, with only ~2 years (one or two market
# regimes), a model that uses it learns "what the market did then" instead of which
# shares beat others. Backtests improved without it, so it drives the warning banner only.
MODEL_ANGLES = {a: cols for a, cols in ANGLES.items() if a != "Market mood"}
MODEL_FEATURES = [f for fs in MODEL_ANGLES.values() for f in fs]
INFO_COLS = ["spring", "sm_state", "sm_flow", "sm_cmf", "sm_box", "sm_move", "sm_days", "rt_state", "rt_peak_dist", "rt_low_dist", "brk_level_dist", "brk_last_days", "brk_last_dist", "res_top_dist", "sup_dist", "sup_bot_dist", "sup_touches", "ma5_vs_ma10", "off_low10", "dd20", "up20", "fair_shift", "stop_basis", "target_basis", "up_room", "down_risk", "leg_days", "leg_move", "up_len", "dn_len", "up_pct", "dn_pct",
             "n_legs", "regularity", "exit_days", "med_trades", "trend_eff", "uc_hits250", "history_days", "chasing"]
