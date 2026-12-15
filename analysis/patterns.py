"""Classic chart patterns and market-structure (Smart Money Concepts) signals on each share's latest prices.

Display only: no tag rule or model input uses them. Every detector works on log prices, so a percentage is a
difference and the bearish twin of a pattern is the same detector run on the mirrored chart (highs <-> -lows).
Swing points are only used once they are confirmed (k sessions later), so nothing looks into the future.
"""

import math

import numpy as np
import pandas as pd

LOOK = 160      # sessions scanned
RECENT = 10     # a confirmed break keeps showing for this many sessions
FORM = 40       # a pattern still waiting for its break shows for this many sessions after its last swing

# key: (name, bearish twin's name, signal of the normal form, what it tells you, what confirms it)
INFO = {
    "hs": ("Head & Shoulders", "bear",
           "Uptrend ending: buyers failed to make a new high after the head.", "a close below the neckline"),
    "ihs": ("Inverse Head & Shoulders", "bull",
            "Downtrend ending: sellers failed to make a new low after the head.", "a close above the neckline"),
    "dtop": ("Double Top (M)", "bear", "Rejected twice at the same ceiling.", "a close below the low between the peaks"),
    "dbot": ("Double Bottom (W)", "bull", "Held twice at the same floor.", "a close above the high between the lows"),
    "ttop": ("Triple Top", "bear", "Three rejections: a strong ceiling.", "a close below the support line"),
    "tbot": ("Triple Bottom", "bull", "Three bounces: a strong floor.", "a close above the resistance line"),
    "cup": ("Cup & Handle", "bull", "Slow accumulation, then a last shakeout (the handle).", "a close above the rim, ideally on volume"),
    "icup": ("Inverted Cup & Handle", "bear", "Slow distribution at the top.", "a close below the base"),
    "asc": ("Ascending Triangle", "bull", "Buyers keep stepping in higher under a flat ceiling.", "a close above the flat top"),
    "desc": ("Descending Triangle", "bear", "Sellers keep selling lower over a flat floor.", "a close below the flat bottom"),
    "sym": ("Symmetrical Triangle", "neutral", "Indecision; it usually breaks the way the trend was going.", "follow the breakout direction"),
    "rwedge": ("Rising Wedge", "bear", "Price rising but momentum fading.", "a close below the lower line"),
    "fwedge": ("Falling Wedge", "bull", "Price falling but selling drying up.", "a close above the upper line"),
    "bflag": ("Bull Flag / Pennant", "bull", "A short pause after a sharp rise; the uptrend may continue.", "a close above the flag"),
    "sflag": ("Bear Flag / Pennant", "bear", "A short pause after a sharp fall; the downtrend may continue.", "a close below the flag"),
    "bos_up": ("Bullish BOS", "bull", "Break of structure: a new higher high, the uptrend is intact.", "a close above the prior swing high"),
    "bos_dn": ("Bearish BOS", "bear", "Break of structure: a new lower low, the downtrend is intact.", "a close below the prior swing low"),
    "choch_up": ("Bullish ChoCh", "bull", "Change of character: the downtrend may be flipping up (early sign).", "a bullish BOS after it"),
    "choch_dn": ("Bearish ChoCh", "bear", "Change of character: the uptrend may be flipping down (early sign; consider taking profit).", "a bearish BOS after it"),
    "sweep_lo": ("Liquidity sweep of lows", "bull", "Price spiked under a swing low and closed back above: sellers trapped, stops taken.", "a bullish ChoCh after the sweep"),
    "sweep_hi": ("Liquidity sweep of highs", "bear", "Price spiked over a swing high and closed back below: buyers trapped.", "a bearish ChoCh after the sweep"),
}
# what the share did when the event fired (events that are the break themselves)
DID = {"bos_up": "closed above the prior swing high", "bos_dn": "closed below the prior swing low",
       "choch_up": "closed above the last lower high", "choch_dn": "closed below the last higher low",
       "sweep_lo": "dipped under the swing low and closed back above it", "sweep_hi": "spiked over the swing high and closed back below it"}
NEAR = 0.06     # a forming pattern only shows while the close is within 6% of its trigger
STRUCT_RECENT = 5
TWIN = {"hs": "ihs", "dtop": "dbot", "ttop": "tbot", "cup": "icup", "asc": "desc", "rwedge": "fwedge",
        "bflag": "sflag", "bos_up": "bos_dn", "choch_up": "choch_dn", "sweep_lo": "sweep_hi", "sym": "sym"}


def pivots(x, k, high=True):
    """Indices of swing highs (or lows) confirmed k sessions later."""
    n, out = len(x), []
    for i in range(k, n - k):
        w = x[i - k:i + k + 1]
        if (x[i] >= w.max() if high else x[i] <= w.min()) and (i == 0 or x[i] != x[i - 1]):
            out.append(i)
    return out


class Chart:
    """One share's last LOOK sessions in log prices; mirrored=True flips it upside down."""

    def __init__(self, h, l, c, v, mirrored=False):
        H, L, C = np.log(h), np.log(l), np.log(c)
        self.m = mirrored
        self.H, self.L, self.C = (-L, -H, -C) if mirrored else (H, L, C)
        self.v, self.n = v, len(c)
        self._p = {}

    def peaks(self, k):
        if ("p", k) not in self._p:
            self._p[("p", k)] = pivots(self.H, k, True)
        return self._p[("p", k)]

    def troughs(self, k):
        if ("t", k) not in self._p:
            self._p[("t", k)] = pivots(self.L, k, False)
        return self._p[("t", k)]

    def price(self, x):
        return math.exp(-x if self.m else x)

    def volx(self, j):
        prior = self.v[max(0, j - 20):j]
        prior = prior[prior > 0]
        return float(self.v[j] / prior.mean()) if len(prior) and prior.mean() > 0 else None


def _break(ch, start, level, down=True, tol=0.0):
    """First session after start whose close is beyond level(j) (below if down). None if none yet."""
    for j in range(start + 1, ch.n):
        lv = level(j)
        if (ch.C[j] < lv - tol) if down else (ch.C[j] > lv + tol):
            return j
    return None


def _status(ch, start, level, down, invalid=None):
    """('confirmed', j) for a break in the last RECENT sessions that still holds, ('forming', None) while it waits."""
    if invalid is not None and any(ch.H[start + 1:] > invalid):
        return None
    j = _break(ch, start, level, down)
    if j is None:
        near = abs(ch.C[-1] - level(ch.n - 1)) <= NEAR
        return ("forming", None) if ch.n - 1 - start <= FORM and near else None
    lv = level(ch.n - 1)
    holds = ch.C[-1] < lv + 0.02 if down else ch.C[-1] > lv - 0.02
    return ("confirmed", j) if ch.n - 1 - j <= RECENT and holds else None


# ----------------------------------------------------------------- classic reversals (written as tops)
def head_shoulders(ch):
    P = ch.peaks(5)
    if len(P) < 3:
        return None
    p1, p2, p3 = P[-3:]
    a, b, c = ch.H[p1], ch.H[p2], ch.H[p3]
    if not (b - a >= 0.03 and b - c >= 0.03 and abs(a - c) <= 0.06 and 15 <= p3 - p1 <= 120):
        return None
    t1, t2 = p1 + int(np.argmin(ch.L[p1:p2 + 1])), p2 + int(np.argmin(ch.L[p2:p3 + 1]))
    if p1 >= 20 and ch.C[p1 - 20] > ch.L[t1]:
        return None                                  # needs a rise into it
    slope = (ch.L[t2] - ch.L[t1]) / max(1, t2 - t1)
    neck = lambda j: ch.L[t1] + slope * (j - t1)
    st = _status(ch, p3, neck, True, invalid=b)
    return st and ("hs", st, neck(st[1] if st[1] is not None else ch.n - 1))


def multi_top(ch):
    P = [p for p in ch.peaks(5) if ch.n - 1 - p <= 100]
    for cnt, key in ((3, "ttop"), (2, "dtop")):
        if len(P) < cnt:
            continue
        pk = P[-cnt:]
        hs = ch.H[pk]
        if hs.max() - hs.min() > 0.03 or min(np.diff(pk)) < 8:
            continue
        trough = float(ch.L[pk[0]:pk[-1] + 1].min())
        if hs.mean() - trough < 0.05:
            continue
        if pk[0] >= 20 and ch.C[pk[0] - 20] > trough:
            continue                                 # needs a rise into it
        st = _status(ch, pk[-1], lambda j: trough, True, invalid=hs.max() + 0.01)
        if st:
            return key, st, trough
    return None


def cup_handle(ch):
    P = ch.peaks(5)
    rights = [p for p in P if 3 <= ch.n - 1 - p <= 30]
    if not rights:
        return None
    r = rights[-1]
    for lft in reversed([p for p in P if 30 <= r - p <= 150]):
        if abs(ch.H[lft] - ch.H[r]) > 0.05 or ch.H[lft:r + 1].max() > max(ch.H[lft], ch.H[r]) + 0.01:
            continue
        b = lft + int(np.argmin(ch.L[lft:r + 1]))
        rim = max(ch.H[lft], ch.H[r])
        depth = min(ch.H[lft], ch.H[r]) - ch.L[b]
        if not (0.12 <= depth <= 0.5 and 0.25 <= (b - lft) / (r - lft) <= 0.75):
            continue
        j = _break(ch, r, lambda _: rim, down=False)
        end = j if j is not None else ch.n
        if end - r - 1 < 3:
            continue                                 # no handle yet
        dip = rim - ch.L[r + 1:end].min()
        if not (0.02 <= dip <= 0.5 * depth):
            continue
        if j is None:
            return ("cup", ("forming", None), rim) if ch.n - 1 - r <= FORM and rim - ch.C[-1] <= NEAR else None
        if ch.n - 1 - j <= RECENT and ch.C[-1] > rim - 0.02:
            return "cup", ("confirmed", j), rim
        return None
    return None


# ----------------------------------------------------------------- triangles and wedges
def _fit(idx, y):
    s, i = np.polyfit(idx, y, 1)
    return s, i, float(np.abs(np.polyval([s, i], idx) - y).max())


def converging(ch):
    """Triangles and wedges from the last 2-4 swing highs and lows of the last 60 sessions."""
    lo = ch.n - 60
    P = [p for p in ch.peaks(3) if p >= lo][-4:]
    T = [t for t in ch.troughs(3) if t >= lo][-4:]
    if len(P) < 2 or len(T) < 2:
        return None
    su, iu, eu = _fit(P, ch.H[P])
    sl, il, el = _fit(T, ch.L[T])
    if max(eu, el) > 0.03:
        return None
    start, last = min(P[0], T[0]), max(P[-1], T[-1])
    up = lambda j: su * j + iu
    dn = lambda j: sl * j + il
    w0, w1 = up(start) - dn(start), up(ch.n - 1) - dn(ch.n - 1)
    if not (0 < w1 < 0.75 * w0 and w0 <= 0.35):
        return None
    flat = 0.0008
    if abs(su) <= flat and sl > flat:
        key = "asc"
    elif su < -flat and abs(sl) <= flat:
        key = "desc"
    elif su < -flat and sl > flat:
        key = "sym"
    elif su > flat and sl > su:
        key = "rwedge"
    elif sl < -flat and su < sl:
        key = "fwedge"
    else:
        return None
    ju = _break(ch, last, up, down=False, tol=0.01)
    jd = _break(ch, last, dn, down=True, tol=0.01)
    j = min(x for x in (ju, jd) if x is not None) if (ju or jd) else None
    if j is None:
        return (key, ("forming", None), (up(ch.n - 1), dn(ch.n - 1))) if ch.n - 1 - last <= FORM else None
    if ch.n - 1 - j > RECENT:
        return None
    way = "up" if j == ju else "down"
    return key, ("confirmed", j), (up(j), dn(j)), way


# ----------------------------------------------------------------- flags (written as bull)
def flag(ch):
    best = None
    for e in range(max(10, ch.n - 25), ch.n - 3):
        s = e - 10 + int(np.argmin(ch.L[e - 10:e]))
        pole = ch.H[e] - ch.L[s]
        if pole >= 0.12 and ch.H[e] >= ch.H[s:e + 1].max() and (best is None or pole > best[2]):
            best = (s, e, pole)
    if not best:
        return None
    s, e, pole = best
    top = ch.H[e]
    j = _break(ch, e, lambda _: top, down=False)
    end = j if j is not None else ch.n
    if end - e - 1 < 3 or end - e - 1 > 15:
        return None
    retrace = top - ch.L[e + 1:end].min()
    if not (0 < retrace <= 0.5 * pole):
        return None
    if j is None:
        return ("bflag", ("forming", None), top) if top - ch.C[-1] <= NEAR else None
    return ("bflag", ("confirmed", j), top) if ch.n - 1 - j <= RECENT and ch.C[-1] > top - 0.02 else None


# ----------------------------------------------------------------- market structure (both directions in one pass)
def structure(ch):
    """Break of structure / change of character from 3-session swing points; the last event if recent."""
    P, T = ch.peaks(3), ch.troughs(3)
    trend, hi, lo, hi_b, lo_b, events = 0, None, None, True, True, []
    pi = ti = 0
    for j in range(ch.n):
        while pi < len(P) and P[pi] + 3 <= j:
            hi, hi_b, pi = (P[pi], ch.H[P[pi]]), False, pi + 1
        while ti < len(T) and T[ti] + 3 <= j:
            lo, lo_b, ti = (T[ti], ch.L[T[ti]]), False, ti + 1
        if hi and not hi_b and ch.C[j] > hi[1]:
            if trend:
                events.append(("choch_up" if trend == -1 else "bos_up", j, hi[1]))
            trend, hi_b = 1, True
        if lo and not lo_b and ch.C[j] < lo[1]:
            if trend:
                events.append(("choch_dn" if trend == 1 else "bos_dn", j, lo[1]))
            trend, lo_b = -1, True
    if not events or ch.n - 1 - events[-1][1] > STRUCT_RECENT:
        return None
    key, j, lvl = events[-1]
    prior = next((e for e in reversed(events[:-1]) if e[0].startswith("choch") and j - e[1] <= 30), None)
    return key, j, lvl, prior


def sweep(ch):
    """Low swept in the last 3 sessions: wick under a recent swing low, close back above it (written as bull)."""
    T = ch.troughs(3)
    for j in range(ch.n - 1, ch.n - 4, -1):
        lows = [t for t in T if j - 40 <= t <= j - 4]
        if not lows:
            continue
        t = min(lows, key=lambda i: ch.L[i])
        lvl = ch.L[t]
        if ch.C[t + 1:j].min(initial=np.inf) < lvl:
            continue                                 # already broken before
        if ch.L[j] < lvl - 0.002 and ch.C[j] > lvl:
            return "sweep_lo", j, lvl
    return None


# ----------------------------------------------------------------- assemble
def _item(ch, key, status, j, levels, extra=""):
    if ch.m:
        key = TWIN.get(key, key)
    name, sig, meaning, confirm = INFO[key]
    n = ch.n
    tk = lambda x: f"Tk {ch.price(x):,.2f}" if ch.price(x) < 100 else f"Tk {ch.price(x):,.1f}"
    lv = " / ".join(tk(x) for x in (levels if isinstance(levels, tuple) else (levels,)))
    if status == "confirmed":
        ago = n - 1 - j
        did = DID.get(key) or confirm.replace("a close", "closed", 1)
        vx = ch.volx(j)
        vol = "" if vx is None else (f" on heavy volume ({vx:.1f}× normal)" if vx >= 1.5 else
                                     f" on normal volume ({vx:.1f}×)" if vx >= 1.0 else
                                     f" on light volume ({vx:.1f}× normal), so less reliable")
        when = "today" if ago == 0 else f"{ago} session{'s' if ago > 1 else ''} ago"
        state = f"Confirmed {when}: {did} at {lv}{vol}."
        if key in DID and not key.startswith("bos"):
            state += f" Next: wait for {confirm}."
    else:
        ago, state = None, f"Forming: watch {lv}; {confirm} confirms it."
    return {"k": key, "name": name, "sig": sig, "status": status, "ago": ago,
            "level": round(ch.price(levels if not isinstance(levels, tuple) else levels[0]), 2),
            "text": f"{meaning} {state}{extra}"}


def detect(h, l, c, v):
    """Patterns on one share's adjusted high/low/close/volume (oldest first). Newest and confirmed first."""
    out = []
    for mir in (False, True):
        ch = Chart(h, l, c, v, mir)
        hs = head_shoulders(ch)
        if hs:
            out.append(_item(ch, hs[0], hs[1][0], hs[1][1], hs[2]))
        else:
            mt = multi_top(ch)
            if mt:
                out.append(_item(ch, mt[0], mt[1][0], mt[1][1], mt[2]))
        for fn, key0 in ((cup_handle, "cup"), (flag, "bflag")):
            r = fn(ch)
            if r:
                out.append(_item(ch, r[0], r[1][0], r[1][1], r[2]))
        r = sweep(ch)
        if r:
            out.append(_item(ch, r[0], "confirmed", r[1], r[2]))
    ch = Chart(h, l, c, v)
    r = converging(ch)
    if r:
        key, (status, j), lv = r[:3]
        it = _item(ch, key, status, j, lv if status == "forming" else (lv[0] if r[3] == "up" else lv[1]))
        if status == "confirmed":
            way = r[3]
            it["sig"] = "bull" if way == "up" else "bear"
            it["name"] += f" · broke {way}"
            expected = {"asc": "up", "desc": "down", "rwedge": "down", "fwedge": "up"}.get(key)
            it["text"] = it["text"].replace("Confirmed", f"Broke {way}" + (" (against the usual way: trust the break)" if expected and expected != way else ""), 1)
            it["text"] = it["text"].replace(INFO[key][3].replace("a close", "closed", 1), "closed outside the lines", 1)
        out.append(it)
    r = structure(ch)
    if r:
        key, j, lvl, prior = r
        extra = ""
        if prior and key.startswith("bos") and prior[0][-2:] == key[-2:]:
            extra = f" It confirms the {INFO[prior[0]][0]} {j - prior[1]} sessions before it."
        out.append(_item(ch, key, "confirmed", j, lvl, extra))
    order = lambda x: (x["status"] != "confirmed", x["ago"] if x["ago"] is not None else 99)
    return sorted(out, key=order)


def build(m, syms):
    """{sym: [pattern, ...]} for the latest session. Thin or new shares get an empty list."""
    H, L, C, V, T = (df.iloc[-LOOK:] for df in (m.high, m.low, m.close, m.volume, m.traded))
    out = {}
    for sym in syms:
        c = C[sym].to_numpy(float)
        ok = ~np.isnan(c)
        if ok.sum() < 80 or T[sym].iloc[-60:].mean() < 0.6:
            out[sym] = []
            continue
        h, l, v = H[sym].to_numpy(float)[ok], L[sym].to_numpy(float)[ok], V[sym].to_numpy(float)[ok]
        c = c[ok]
        if (np.minimum(h, l) <= 0).any():
            out[sym] = []
            continue
        try:
            out[sym] = detect(h, l, c, v)
        except Exception:                            # a display aid must never stop the site build
            out[sym] = []
    return out


# ----------------------------------------------------------------- entry timing label (backtested, display only)
CHASE_JUMP, CHASE_VOL, CHASE_VOL_JUMP = 0.08, 2.0, 0.02
QUIET_UP, QUIET_DOWN, QUIET_VOL = 0.02, -0.03, 1.5


def entry_labels(m, syms, pats):
    """Chasing: up 8%+ today, or 2x+ normal volume on a 2%+ up day: wait for a calmer entry.
    Quiet entry: a bullish pattern forming or confirmed in the last 2 sessions, today between -3% and +2% on under
    1.5x normal volume. Backtest (Feb 2025-Dec 2026, next-open entry, +5%/-5% race vs the average share that day):
    chasing -0.65% (t -5.0), quiet +0.38% (t +7.8), both halves the same sign."""
    c = m.close.iloc[-2:]
    chg = c.iloc[-1] / c.iloc[-2] - 1
    v = m.volume.iloc[-21:]
    norm = v.iloc[:-1].where(v.iloc[:-1] > 0).mean()
    vx = v.iloc[-1] / norm
    out = {}
    for sym in syms:
        g, x = chg.get(sym), vx.get(sym)
        if g is None or pd.isna(g):
            out[sym] = None
            continue
        xv = None if x is None or pd.isna(x) else float(x)
        vol = f" on {xv:.1f}× normal volume" if xv is not None else ""
        if g >= CHASE_JUMP or (xv is not None and xv >= CHASE_VOL and g >= CHASE_VOL_JUMP):
            out[sym] = {"lab": "chasing", "chg": round(float(g), 4), "volx": xv and round(xv, 2),
                        "text": f"Up {g:.1%} today{vol}: buying right after a loud jump did worse than the average share "
                                f"(-0.65% over the month, 38% stops among Top-20 Buys vs 26%). Wait 2-3 sessions for a calmer entry or a dip."}
            continue
        bull = [p for p in pats.get(sym, []) if p["sig"] == "bull" and (p["status"] == "forming" or (p["ago"] is not None and p["ago"] <= 2))]
        if bull and QUIET_DOWN < g < QUIET_UP and xv is not None and xv < QUIET_VOL:
            out[sym] = {"lab": "quiet", "chg": round(float(g), 4), "volx": round(xv, 2),
                        "text": f"{bull[0]['name']} with a calm day ({g:+.1%}{vol}): quiet setups like this beat the average share "
                                f"(+0.38% over the month; Top-20 Buys +0.8% vs other Buys that day). A good day to enter if the tag is Buy."}
        else:
            out[sym] = None
    return out
