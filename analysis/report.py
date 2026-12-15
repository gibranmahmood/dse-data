"""Turn scores into the JSON files the website reads."""

import json
import math
import os

import numpy as np
import pandas as pd

from . import model as M, patterns, sectorflow
from .features import HORIZONS, MODEL_ANGLES

TYPE_LABEL = {"cycler": "Steady cycler", "trender": "Trender", "junk": "Operator / junk",
              "dead": "Dead / illiquid", "mixed": "Mixed", "new": "New listing"}
STAGE_LABEL = {"quiet": "Quiet", "accumulation": "Accumulation", "markup": "Markup",
               "distribution": "Distribution", "dump": "Dump"}


SPIKE_DAYS = 7      # volume spike: compare with the previous 7 sessions
SPIKE_X = 2.0       # 2x the usual turnover counts as a spike

def _r(x, n=4):
    try:
        x = float(x)
    except (TypeError, ValueError):
        return None
    return None if (math.isnan(x) or math.isinf(x)) else round(x, n)


def _dump(obj, path):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, "w") as f:
        json.dump(obj, f, separators=(",", ":"), allow_nan=False)


def tk(x):
    return "–" if x is None or pd.isna(x) else f"Tk {x:,.2f}" if x < 100 else f"Tk {x:,.1f}"


def pct(x, d=0):
    return f"{x * 100:.{d}f}%"


# ------------------------------------------------------------ market mood
def mood(market):
    """Market mood banner: 7 levels from a 0-100 score ranked against the last ~2 years, plus its direction."""
    from .features import MOOD_CUTS, MOOD_LEVELS
    market = market.dropna(subset=["mood"])
    last = market.iloc[-1]
    score, label, chg = round(float(last["mood"])), last["mood_label"], round(float(last["mood_chg5"]))
    trend = "improving" if chg >= 5 else "slipping" if chg <= -5 else "steady"
    r20, ad, tt = last["mkt_ret20"], last["adv_dec5"], last["turnover_trend"]
    reasons = [
        f"Mood score {score:.0f} of 100: better than {score:.0f}% of the last two years' sessions "
        f"({chg:+.0f} over the last 5 sessions, so {trend}).",
        f"The market index is {'up' if r20 >= 0 else 'down'} {abs(r20):.1%} over the last 4 weeks.",
        f"{last['breadth']:.0%} of shares are trading above their 20-day average (market breadth).",
        f"Over the last 5 days there were {'more risers than fallers' if ad > 0 else 'more fallers than risers'} "
        f"(net {ad:+.0%}).",
        f"Daily turnover is {abs(math.exp(tt) - 1):.0%} {'above' if tt > 0 else 'below'} its 6-month norm.",
        f"{last['near_low']:.0%} of shares sit in the bottom fifth of their 3-month range; "
        f"{last['near_high']:.0%} sit in the top fifth.",
    ]
    warning = None
    if label in ("Hostile", "Weak"):
        warning = ("The overall market is weak. Buy signals fail more often in a falling "
                   "market, so consider smaller positions or waiting for the mood to improve.")
    elif label == "Hot":
        warning = ("The market is running hot, near its best readings of the last two years. "
                   "Rallies this stretched often pause, so avoid chasing.")
    parts = [{"name": n, "score": _r(last["mood_" + k], 0)} for k, n in
             [("trend", "4-week trend"), ("breadth", "Breadth"), ("risers", "Risers vs fallers"),
              ("week", "This week"), ("volume", "Volume")]]
    hist = market.tail(250)
    return {"label": label, "score": score, "change5": chg, "trend": trend,
            "level": MOOD_LEVELS.index(label), "levels": MOOD_LEVELS, "cuts": MOOD_CUTS,
            "parts": parts, "reasons": reasons, "warning": warning,
            "history": {"dates": [str(d) for d in hist.index], "mood": [_r(v, 1) for v in hist["mood"]],
                        "label": list(hist["mood_label"])}}


# ------------------------------------------------------------ reasons in full sentences
def tone(angle, p, key):
    """+1 if the fact itself reads as good for a buyer, -1 if bad, 0 if neutral."""
    sgn = lambda x, band: 0 if pd.isna(x) or abs(x) < band else (1 if x > 0 else -1)
    if angle == "Cycle position":
        b = p["band_all"]
        return 0 if pd.isna(b) else 1 if b < 0.25 else -1 if b > 0.75 else 0
    if angle == "Trend & momentum":
        return 1 if p["rsi"] < 30 else -1 if p["rsi"] > 70 else sgn(p["ret20"], 0.02)
    if angle == "Money flow":
        return sgn(p["updown_vol"], 0.1)
    if angle == "Breakout & resistance":
        if p["vol_breakout5"] > 0:
            return 1
        return -1 if p["res_near"] > 0 else 0
    if angle == "Liquidity":
        return 1 if not pd.isna(p["liq_value"]) and math.expm1(p["liq_value"]) >= 1 else -1
    if angle == "Risk":
        if p["vol20"] > 0.035 or p["uc_hits20"] > 0 or p["drawdown120"] < -0.2:
            return -1
        return 1 if p["vol20"] < 0.015 else 0
    if angle == "Relative strength":
        return sgn(p["rel_mkt20"], 0.01)
    if angle == "Fundamentals":
        return -1 if (p["cat_Z"] or p["reserve_neg"]) else 1 if p["cat_A"] else 0
    if angle == "Junk pattern":
        if p["junk_score"] >= 0.62 or p["stage_dump"] or p["stage_distribution"] or p["stage_markup"]:
            return -1
        return 1 if (p["junk_score"] < 0.4 or p["stage_accumulation"]) else 0
    if angle == "Similar setups":
        return sgn(p[f"analog_ret_{key}"], 0.01)
    return 0


def sentence(angle, p, ctx, key):
    """One or two plain-English sentences, with the numbers, for one angle."""
    hz = HORIZONS[key]
    if angle == "Cycle position":
        b = p["band_all"]
        s = (f"At {tk(ctx['price'])}, the share sits {pct(b)} of the way up its regular 2-year range "
             f"({tk(ctx['lo'])}–{tk(ctx['hi'])}, the 10th–90th percentile)")
        if pd.isna(b):
            s = "There isn't enough history yet to place it in a 2-year range"
        elif b < 0:
            s += " — below its usual floor, a zone where it has tended to bounce."
        elif b < 0.25:
            s += " — near the bottom, where it has often bounced before."
        elif b > 1:
            s += " — above its usual ceiling, where rallies have tended to stall."
        elif b > 0.75:
            s += " — near the top, where it has often stalled."
        else:
            s += "."
        if p["leg_dir"] and not pd.isna(p["leg_days"]):
            up = p["leg_dir"] == 1
            typ = p["up_len"] if up else p["dn_len"]
            s += f" In the current swing it has been {'rising' if up else 'falling'} for {int(p['leg_days'])} trading days"
            if not pd.isna(typ):
                s += (f", longer than its usual {int(typ)}-day {'rise' if up else 'fall'}." if p["leg_days"] > 1.5 * typ
                      else f"; a typical {'rise' if up else 'fall'} lasts about {int(typ)} days.")
            else:
                s += "."
        return s
    if angle == "Trend & momentum":
        rsi = p["rsi"]
        zone = "oversold" if rsi < 30 else "overbought" if rsi > 70 else "neutral"
        return (f"It is {'up' if p['ret5'] >= 0 else 'down'} {abs(p['ret5']):.1%} this week and "
                f"{'up' if p['ret20'] >= 0 else 'down'} {abs(p['ret20']):.1%} over 4 weeks, trading {abs(p['dist_ma20']):.1%} {'above' if p['dist_ma20'] >= 0 else 'below'} "
                f"its 20-day average; RSI(14) is {rsi:.0f} ({zone}).")
    if angle == "Money flow":
        vr = math.exp(p["vol_ratio5"]) if not pd.isna(p["vol_ratio5"]) else 1
        ud = math.exp(p["updown_vol"]) if not pd.isna(p["updown_vol"]) else 1
        side = ("buyers are in control (accumulation)" if ud > 1.1 else
                "sellers are in control (distribution)" if ud < 0.9 else "buyers and sellers are evenly matched")
        return (f"This week's volume is {vr:.1f}× its normal level, and over 4 weeks {ud:.1f}× as many shares "
                f"traded on up days as on down days — {side}.")
    if angle == "Breakout & resistance":
        return breakout_text(p, ctx["price"]) + " " + zone_text(p, ctx["price"])
    if angle == "Liquidity":
        liq = math.expm1(p["liq_value"]) if not pd.isna(p["liq_value"]) else 0
        ease = ("buying and selling is easy" if liq >= 5 else "it is reasonably tradable" if liq >= 1
                else "it can be hard to get in and out without moving the price")
        return f"It trades about Tk {liq:.1f} million a day (about {p['med_trades']:.0f} trades), so {ease}."
    if angle == "Risk":
        v = p["vol20"]
        s = f"Its price moves about {v:.1%} a day on average"
        s += ", which is calm" if v < 0.015 else ", which is volatile" if v > 0.035 else ""
        if p["uc_hits20"] > 0:
            s += f"; it hit the upper circuit limit {int(p['uc_hits20'])} time(s) in the last 4 weeks"
        if p["drawdown120"] < -0.15:
            s += f"; it is {abs(p['drawdown120']):.0%} below its 6-month high"
        return s + "."
    if angle == "Relative strength":
        rm, rs = p["rel_mkt20"], p["rel_sec20"]
        return (f"Over the last 4 weeks it has {'beaten' if rm >= 0 else 'lagged'} the market by {abs(rm):.1%} and "
                f"{'beaten' if rs >= 0 else 'lagged'} its own sector by {abs(rs):.1%} (relative strength).")
    if angle == "Fundamentals":
        cat = "A" if p["cat_A"] else "B" if p["cat_B"] else "Z" if p["cat_Z"] else "N"
        s = f"It is a Category {cat} company; sponsors and directors hold {p['sponsor_pct']:.0%}"
        if p["institute_pct"] > 0.05:
            s += f" and institutions {p['institute_pct']:.0%}"
        s += "; its reserves are negative, a sign of weak finances." if p["reserve_neg"] else "."
        if not pd.isna(p["px_face"]) and p["px_face"] < 0:
            s += " It trades below its face value."
        return s
    if angle == "Junk pattern":
        j = p["junk_score"]
        s = (f"Its junk-pattern score is {j:.0%} — "
             + ("it trades like a normal share." if j < 0.4 else
                "it behaves like an operator-driven share (spikes, circuit runs, small float)." if j >= 0.62
                else "it shows some operator-style traits."))
        stage = next((k for k in ["markup", "distribution", "dump"] if p[f"stage_{k}"]), None)   # accumulation: see the smart-money read
        s += {
            "markup": " It looks to be in a markup phase: a sharp rise on heavy volume that can reverse quickly.",
            "distribution": " It looks to be in a distribution phase: heavy volume while the price stalls, often insiders selling.",
            "dump": " It looks to be in a dump phase: falling hard after a pump.",
        }.get(stage, "")
        return s
    if angle == "Similar setups":
        ar, aw = p[f"analog_ret_{key}"], p[f"analog_win_{key}"]
        if pd.isna(ar):
            return "There aren't enough similar past setups in this share yet to compare."
        return (f"The 7 most similar past setups in this share went on to {'gain' if ar >= 0 else 'lose'} "
                f"{abs(ar):.1%} on average over the following {hz['after']}, and {aw:.0%} of them rose.")
    return angle


def breakout_text(p, price):
    """Volume-backed breakout: today, or in the last 5 sessions and still holding above the level it cleared."""
    vx = math.exp(p["brk_valx"]) if not pd.isna(p["brk_valx"]) else None
    turn = f"{vx:.1f}× its average turnover of the last 20 sessions" if vx else "unknown turnover"
    if p["vol_breakout"] > 0:
        return (f"Volume-backed breakout today: it closed {p['brk_dist20']:+.1%} above its highest close of the previous 20 sessions "
                f"on {turn}, in the upper half of the day's range — buyers paid up and held it.")
    if p["vol_breakout5"] > 0:
        lvl = price * (1 + p["brk_level_dist"]) if not pd.isna(p["brk_level_dist"]) else None
        return ("It broke out on heavy volume in the last 5 sessions and is still holding above the level it cleared"
                + (f" (Tk {lvl:,.2f}, {-p['brk_level_dist']:.1%} below)." if lvl else "."))
    if not pd.isna(p["brk_dist20"]) and p["brk_dist20"] > 0:
        return f"It closed above its 20-session high, but without the volume to back it (only {turn}): an unconfirmed breakout."
    return (f"No breakout: it is {-p['brk_dist20']:.1%} below its highest close of the previous 20 sessions ({turn} today)."
            if not pd.isna(p["brk_dist20"]) else "No breakout reading yet.")


def zone_text(p, price, td=None):
    """The nearest resistance zone above the price (swing highs of the last year)."""
    from .features import RES_NONE
    d = p["res_dist"]
    if pd.isna(d) or d >= RES_NONE:
        return "No resistance zone sits above the price within the last year's swing highs (clear air up to +30%)."
    lo, hi, n = price * (1 + d), price * (1 + p["res_top_dist"]), int(p["res_touches"])
    s = (f"Nearest resistance zone Tk {lo:,.2f}–{hi:,.2f} ({d:+.1%} away), where it turned down {n} time{'s' if n != 1 else ''} in the last year"
         + (" — a strong ceiling" if n >= 3 else ""))
    if d < 0.03:
        s += "; the price is right under it, so it needs to break through (ideally on volume) before it can run"
    if td is not None and d < td - 0.005:
        s += f"; the zone sits before the take-profit (+{td:.1%}), so sellers there may cap the move"
    return s + "."


def room_text(r, check):
    """When a resistance zone sits before the take-profit: say so, and for Buys how such Buys did on unseen days."""
    rm = r.get("room")
    if rm not in ("tight", "capped"):
        return ""
    s = (" The take-profit needs the price to get through that zone"
         + (", which is under half as far as the floor below." if rm == "tight" else "."))
    c, a = check.get(rm), check.get("clear")
    if r.get("verdict") == "Buy" and c and a and c["n"] >= 100:
        s += (f" On unseen days, Buys like this (resistance {'much closer than the floor' if rm == 'tight' else 'before the take-profit'}) "
              f"reached the take-profit first {c['target']:.0%} of the time and the stop {c['stop']:.0%} (avg {c['gross']:+.1%}), "
              f"vs {a['target']:.0%} / {a['stop']:.0%} ({a['gross']:+.1%}) for Buys with no zone in the way: the model already weighs the zone, "
              "so the odds above include it.")
    return s


def mood_text(breadth, mkt20):
    """The market right now, in a few words."""
    from .expected import GLOOMY, HOT
    if pd.isna(breadth):
        return "the market mood is unknown"
    feel = "gloomy" if breadth < GLOOMY else "overheated" if breadth > HOT else "calm"
    return f"the market is {feel} ({breadth:.0%} of shares above their 20-day average; index {mkt20:+.1%} over the month)"


def journey(p, ph):
    """What the share is doing now (last month and this week), and against the market."""
    from .expected import PHASE_TEXT
    mv = float(np.clip((p["vol20"] if not pd.isna(p["vol20"]) else 0.02) * np.sqrt(20), 0.04, 0.15))
    s = (f"{ph}: {PHASE_TEXT.get(ph, '')}. Over the last month it moved {p['ret20']:+.1%} (it usually moves about ±{mv:.0%} in a month) "
         f"and {p['ret5']:+.1%} this week; it is " + ("at its 20-day high" if p["dd20"] > -0.005 else f"{-p['dd20']:.1%} below its 20-day high")
         + (" and at its 20-day low." if p["up20"] < 0.005 else f" and {p['up20']:.1%} above its 20-day low."))
    if not pd.isna(p["mkt_ret20"]):
        diff = p["ret20"] - p["mkt_ret20"]
        s += (f" It is doing {'better' if diff > 0 else 'worse'} than the market ({diff * 100:+.1f} points over the month), and "
              + mood_text(p["breadth"], p["mkt_ret20"]) + ".")
    return s


STOP_TEXT = {
    0: "just under its lowest close of the last 20 sessions (Tk {lvl:,.2f}), less half a normal day's move as a buffer",
    1: "just under its lowest close of the last 3 months (Tk {lvl:,.2f}), less half a normal day's move as a buffer",
    2: "its usual 2-week swing, because there is no support 3–12% below today's price that a stop could sit under",
}


TARGET_TEXT = {
    0: "the minimum goal of +5%: no resistance sits between +5% and what it usually moves in a month",
    1: "just under its 3-month high (Tk {lvl:,.2f}), where sellers stepped in last time",
    2: "just under its usual price level (Tk {lvl:,.2f}), where shares below it tend to drift back to",
    3: "just under the top of its 2-year regular range (Tk {lvl:,.2f})",
    4: "just under the bottom of its nearest resistance zone (Tk {lvl:,.2f}), where it turned down before in the last year",
}


def fair_name(shift):
    return "1-year average (it moved to a new price range in the last year)" if shift else "2-year average"


def dev_text(dv, avg, shift=False):
    return (f"{dv:+.1%} vs its usual price level, the {fair_name(shift)} (Tk {avg:,.2f}): "
            + ("well above its usual level, so more room to fall back." if dv > 0.20 else
               "above its usual level." if dv > 0.03 else
               "close to its usual level." if dv >= -0.03 else
               "below its usual level, cheap by its own history." if dv >= -0.15 else
               "well below its usual level, cheap by its own history (but it may be cheap for a reason)."))


def tag_reason(r, price, sell_by, basis, tbasis):
    """Rule checks behind the tag, a one-line verdict and the plan's rationale."""
    from .expected import BUY_LEAD, DRASTIC_RET5, DRASTIC_RSI, GLOOMY, HOT, JUNK_LEAD, NO_BUY_PHASES, SELL_DEV
    pt, ps, sd, td = float(r["hit"]), float(r["stop_p"]), float(r["stop_dist"]), float(r["target_dist"])
    dv = float(r["dev2y"]) if not pd.isna(r["dev2y"]) else 0.0
    up, dn = price * (1 + td), price * (1 - sd)
    lead, junk, ph = pt - ps, bool(r["junk"]), r["phase"]
    need = JUNK_LEAD if junk else BUY_LEAD
    drastic, falling, signs = bool(r["drastic"]), bool(r["falling"]), str(r["turn_signs"] or "")
    br, m20, r20 = float(r["breadth"]), float(r["mkt_ret20"]), float(r["ret20"])
    mkt_ok, extreme = bool(r["mkt_ok"]), not pd.isna(br) and (br < GLOOMY or br > HOT)
    hard = [s for s, on in [(f"{float(r['ret5']):+.0%} this week", float(r["ret5"]) < DRASTIC_RET5),
                            (f"{int(r['lc_hits20'])} limit-down day(s) in 4 weeks", r["lc_hits20"] > 0),
                            (f"RSI {float(r['rsi']):.0f}", float(r["rsi"]) < DRASTIC_RSI)] if on]
    buy = [{"ok": bool(lead >= need),
            "text": f"Take-profit first (Tk {up:,.2f}, +{td:.1%}) {pt:.0%} vs stop first (Tk {dn:,.2f}, −{sd:.1%}) {ps:.0%}: "
                    f"lead {lead * 100:+.0f} points (needs {need * 100:+.0f}" + (", higher for operator / junk shares" if junk else "") + ")"},
           {"ok": bool(dv < 0), "text": f"Price is below its usual level ({dv:+.1%})"},
           {"ok": bool(ph not in NO_BUY_PHASES), "text": f"Journey is not Turning down (it is {ph})"},
           {"ok": not drastic, "text": "Not in a drastic fall (10%+ down in a week, a limit-down day in 4 weeks, or RSI below 35)"
                                       + (f": {', '.join(hard)}" if hard else "")},
           {"ok": bool(not falling or signs), "text": "If falling, it shows a turn: a higher 10-day low, 5-day average above 10-day, or 3%+ off its 10-day low"
                                                      + (f" (seen: {signs})" if falling and signs else " (none yet)" if falling else " (not falling)")},
           {"ok": mkt_ok, "text": "If the market is gloomy or overheated (under 30% or over 70% of shares above their 20-day average), "
                                  f"the share is doing better than the market: now {mood_text(br, m20)}"
                                  + (f"; the share moved {r20:+.1%} over the month" if extreme else "")}]
    sell = [{"ok": bool(ps > pt and dv >= 0),
             "text": f"Stop first is more likely than take-profit first ({ps:.0%} vs {pt:.0%}) while the price is at or above its usual level ({dv:+.1%})"},
            {"ok": bool(dv > SELL_DEV and lead < BUY_LEAD),
             "text": f"Price is more than {SELL_DEV:.0%} above its usual level ({dv:+.1%}) without a {BUY_LEAD * 100:+.0f} lead ({lead * 100:+.0f})"}]
    if r["verdict"] == "Sell":
        why = ("Sell: " + (f"it is more likely to fall to its stop (Tk {dn:,.2f}, −{sd:.1%}) than reach its take-profit (Tk {up:,.2f}) first "
                           f"by {sell_by} ({ps:.0%} vs {pt:.0%}), and at {dv:+.1%} vs its usual price level it isn't cheap enough to wait for a bounce."
                           if ps > pt and dv >= 0 else
                           f"it is {dv:+.0%} above its usual price level and the odds don't support more upside (lead {lead * 100:+.0f}); "
                           "shares this stretched have tended to fall back."))
    elif r["verdict"] == "Buy":
        why = (f"Buy: {pt:.0%} chance of reaching its take-profit Tk {up:,.2f} (+{td:.1%}) before {sell_by} against {ps:.0%} of first falling to "
               f"its stop Tk {dn:,.2f} (−{sd:.1%}), a lead of {lead * 100:.0f} points; it is {-dv:.1%} below its usual price level, and the journey "
               f"({ph}) allows a Buy" + (f"; it has been falling but shows a turn ({signs})." if falling else "."))
    else:
        miss = []
        if lead < need:
            miss.append(f"its lead of {lead * 100:+.0f} points is below {need * 100:+.0f}")
        if dv >= 0:
            miss.append(f"it is {dv:+.1%} vs its usual price level, so not cheap")
        if ph in NO_BUY_PHASES:
            miss.append("it is turning down: it has given back much of its recent rise, wait for it to settle")
        if drastic:
            miss.append(f"it is falling hard ({', '.join(hard)}): wait for the selling to calm down")
        elif falling and not signs:
            miss.append("it is still falling with no sign of a turn yet: wait for a higher low or a bounce off the bottom")
        if not mkt_ok:
            miss.append(f"{mood_text(br, m20)}, and this share ({r20:+.1%} over the month) is not doing better than the market")
        why = "Neutral: " + ("; ".join(miss) + "." if miss else "no clear edge.")
    rr = td / sd
    be = sd / (td + sd)
    rat = [f"Odds by {sell_by}: take-profit first {pt:.0%}, stop first {ps:.0%}, neither {max(0.0, 1 - pt - ps):.0%}.",
           f"Take-profit Tk {up:,.2f} (+{td:.1%}): " + tbasis + ".",
           f"Stop-loss Tk {dn:,.2f} (−{sd:.1%}): " + basis + ".",
           f"Reward : risk is {rr:.1f} : 1; you break even if the take-profit comes first in more than {be:.0%} "
           f"of the decided trades, and this share's odds give {pt / max(pt + ps, 1e-9):.0%}."]
    return buy, sell, why, rat


def change_text(r, y):
    """What changed in the plan since the previous session."""
    if y is None:
        return ["New in the analysis today."]
    out = []
    if y["verdict"] != r["verdict"]:
        out.append(f"Tag changed {y['verdict']} → {r['verdict']}.")
    if abs(r["hit"] - y["hit"]) >= 0.02 or abs(r["stop_p"] - y["stop_p"]) >= 0.02:
        out.append(f"Take-profit-first chance {y['hit']:.0%} → {r['hit']:.0%}, stop-first {y['stop_p']:.0%} → {r['stop_p']:.0%}.")
    if abs(r["target_dist"] - y["target_dist"]) >= 0.005:
        out.append(f"Take-profit {y['target_dist']:+.1%} → {r['target_dist']:+.1%}.")
    if abs(r["stop_dist"] - y["stop_dist"]) >= 0.005:
        out.append(f"Stop distance {y['stop_dist']:.1%} → {r['stop_dist']:.1%}.")
    return out or ["No meaningful change since the previous session."]


def trade_plan(p, price, r, liq, days, sell_by, basis, tbasis):
    """1-month plan: buy zone, the share's own take-profit and stop, sell-by date."""
    sd = float(np.clip(p["vol20"] if not pd.isna(p["vol20"]) else 0.02, 0.005, 0.08))
    dist, td = float(r["stop_dist"]), float(r["target_dist"])
    stop, tp = price * (1 - dist), price * (1 + td)
    entry_hi = price * (1 + min(0.5 * sd, 0.01))
    entry_lo = max(stop * 1.03, price * (1 - sd))
    rr = td / max(dist, 1e-9)
    return {"entry_lo": _r(entry_lo, 2), "entry_hi": _r(entry_hi, 2), "stop": _r(stop, 2), "stop_basis": basis,
            "take_profit": _r(tp, 2), "tp_basis": tbasis, "rr": _r(rr, 2), "risk_pct": _r(dist, 4),
            "reward_pct": _r(td, 4), "liq": _r(liq, 2), "sell_by": sell_by,
            "rr_label": "Good" if rr >= 1.2 else "Fair" if rr >= 0.7 else "Wide stop", "hold_days": days}


def reasons(p, contrib_row, ctx, key, n=3):
    """
    Reasons to buy: angles that lift the score AND whose facts read as good news.
    Cautions: angles that lower it AND read as bad news. The model weighs angles in
    combination, so a fact can nudge the score the "wrong" way; those are left out
    rather than shown as a contradictory reason.
    """
    t = {a: tone(a, p, key) for a in contrib_row.index}
    pos = [a for a in contrib_row[contrib_row > 0.3].sort_values(ascending=False).index if t[a] >= 0]
    neg = [a for a in contrib_row[contrib_row < -0.3].sort_values().index if t[a] <= 0]
    pos = sorted(pos, key=lambda a: -t[a])[:n]          # clear good news first
    neg = sorted(neg, key=lambda a: t[a])[:n]
    return [sentence(a, p, ctx, key) for a in pos], [sentence(a, p, ctx, key) for a in neg]


def brk_info(p, price, dates=None):
    """Breakout state for the site: today / recent (holding) / none, turnover multiple, the level cleared,
    and the latest volume-backed breakout of the last year (sessions ago, its date, the level it cleared)."""
    state = "today" if p["vol_breakout"] > 0 else "recent" if p["vol_breakout5"] > 0 else "none"
    lvl = price * (1 + p["brk_level_dist"]) if state != "none" and not pd.isna(p["brk_level_dist"]) else None
    ld = None if pd.isna(p["brk_last_days"]) else int(p["brk_last_days"])
    last = None
    if ld is not None:
        last = {"days": ld, "level": _r(price * (1 + p["brk_last_dist"]), 2) if not pd.isna(p["brk_last_dist"]) else None,
                "date": pd.Timestamp(dates[-1 - ld]).strftime("%d %b %Y").lstrip("0") if dates is not None and ld < len(dates) else None}
    return {"state": state, "valx": _r(math.exp(p["brk_valx"]), 2) if not pd.isna(p["brk_valx"]) else None,
            "dist20": _r(p["brk_dist20"], 4), "level": _r(lvl, 2), "last": last}


SM_LABEL = {2: "Strong accumulation", 1: "Accumulation", -1: "Distribution", 0: None}


def sm_info(p):
    """Smart-money read of the last 20 sessions (features.smart_money): state, readings and a plain sentence."""
    if pd.isna(p["sm_flow"]):
        return None
    st = 0 if pd.isna(p["sm_state"]) else int(p["sm_state"])
    vr = math.exp(p["vol_ratio20"]) if not pd.isna(p["vol_ratio20"]) else None
    tsz = math.exp(p["trade_size"]) if not pd.isna(p["trade_size"]) else None
    return {"state": st, "label": SM_LABEL[st], "days": int(p["sm_days"]) if st and not pd.isna(p["sm_days"]) else 0,
            "flow": _r(p["sm_flow"], 3), "cmf": _r(p["sm_cmf"], 3), "box": _r(p["sm_box"], 4), "move": _r(p["sm_move"], 4),
            "volx": _r(vr, 2), "sizex": _r(tsz, 2), "text": smart_text(p, st, vr, tsz)}


def smart_text(p, st, vr, tsz):
    fl, bx, mv = p["sm_flow"], p["sm_box"], p["sm_move"]
    side = f"{abs(fl):.0%} more of the last 20 sessions' turnover came on {'up' if fl >= 0 else 'down'} days than on {'down' if fl >= 0 else 'up'} days"
    box = f"the price stayed in a {bx:.0%} box ({mv:+.1%} over 20 sessions)" if not pd.isna(bx) else ""
    vol = f"turnover is {vr:.1f}× its 6-month norm" if vr else ""
    size = f"trades are {tsz:.1f}× their usual size" if tsz else ""
    if st >= 1:
        lead = ("Strong accumulation: someone is buying steadily without chasing the price. " if st == 2 else
                "Accumulation: steady buying without chasing the price. ")
        return lead + f"{side}, {box}, {vol}" + (f", and {size}" if st == 2 else "") + "."
    if st == -1:
        return f"Distribution: steady selling into a flat price. {side}, {box}, {vol}."
    n = 0 if pd.isna(p["sm_days"]) else int(p["sm_days"])
    wait = (f" The pattern has held {n} session{'s' if n > 1 else ''} so far; it is flagged after 3 in a row with the money flow agreeing."
            if n else "")
    return f"No clear smart-money footprint: {side}; {box}; {vol}.{wait}"


def spring_info(p, price, dates=None):
    """Volume breakout after smart-money accumulation (features.spring): 2 today, 1 in the last 5 sessions and holding."""
    st = 0 if pd.isna(p["spring"]) else int(p["spring"])
    if not st:
        return None
    ld = None if pd.isna(p["brk_last_days"]) else int(p["brk_last_days"])
    lvl = price * (1 + p["brk_last_dist"]) if not pd.isna(p["brk_last_dist"]) else None
    date = pd.Timestamp(dates[-1 - ld]).strftime("%d %b %Y").lstrip("0") if dates is not None and ld is not None and ld < len(dates) else None
    when = "today" if st == 2 else f"on {date} ({ld} session{'s' if ld != 1 else ''} ago)" if date else "in the last 5 sessions"
    return {"state": st, "level": _r(lvl, 2), "days": ld, "date": date,
            "text": (f"Breakout after accumulation: smart money was buying in the weeks before, and {when} the price broke out on heavy volume"
                     + (f" above Tk {lvl:,.2f}" if lvl else "") + (" and is still holding above it." if st == 1 else ".")
                     + " This is the textbook end of an accumulation phase; on DSE data it has done a little better than the average share on the breakout day, but not reliably.")}


def rt_info(p, price, dates=None):
    """Retest of the latest volume-backed breakout (features.retest)."""
    st = 0 if pd.isna(p["rt_state"]) else int(p["rt_state"])
    ld = None if pd.isna(p["brk_last_days"]) else int(p["brk_last_days"])
    if ld is None or pd.isna(p["brk_last_dist"]):
        return {"state": 0} if st == 0 else None
    lvl = price * (1 + p["brk_last_dist"])
    out = {"state": st, "level": _r(lvl, 2), "days": ld, "dist": _r(-p["brk_last_dist"] / (1 + p["brk_last_dist"]), 4),
           "date": pd.Timestamp(dates[-1 - ld]).strftime("%d %b %Y").lstrip("0") if dates is not None and ld < len(dates) else None,
           "peak": _r(price * (1 + p["rt_peak_dist"]), 2) if not pd.isna(p["rt_peak_dist"]) else None}
    when = f"the volume breakout of {out['date']} ({ld} sessions ago)" if out["date"] else f"its volume breakout {ld} sessions ago"
    if st == 1:
        low = lvl * (1 + p["rt_low_dist"]) if not pd.isna(p["rt_low_dist"]) else None
        back = f"today's low (Tk {low:,.2f}) came back to it" if low else "it has come back to that level"
        out["text"] = (f"Retest holding: {when[0].upper() + when[1:]} cleared Tk {lvl:,.2f}; the price then ran to Tk {out['peak']:,.2f}, {back}, "
                       f"and it closed {abs(out['dist']):.1%} {'above' if out['dist'] >= 0 else 'under'} it, so the old ceiling is acting as a floor. "
                       f"A close 3%+ under Tk {lvl:,.2f} would mean the retest failed.")
    elif st == -1:
        out["text"] = (f"Retest failed: the price came back from {when} and closed {abs(out['dist']):.1%} under the Tk {lvl:,.2f} level it had cleared, "
                       f"so the old resistance did not turn into support.")
    else:
        out["text"] = None
    return out


def res_info(p, price):
    """Nearest resistance zone above the price, in traded prices (None when there is none within +30%)."""
    from .features import RES_NONE
    d = p["res_dist"]
    if pd.isna(d) or d >= RES_NONE:
        return None
    return {"lo": _r(price * (1 + d), 2), "hi": _r(price * (1 + p["res_top_dist"]), 2), "dist": _r(d, 4),
            "touches": int(p["res_touches"]), "near": bool(p["res_near"] > 0)}


def sup_info(p, price):
    """Nearest support zone below the price, in traded prices (None when there is none within -30%)."""
    d = p["sup_dist"]
    if pd.isna(d) or d <= -0.30:
        return None
    return {"hi": _r(price * (1 + d), 2), "lo": _r(price * (1 + p["sup_bot_dist"]), 2), "dist": _r(d, 4),
            "touches": int(p["sup_touches"])}


# ------------------------------------------------------------ main builder
def build(m, panel, ex, H, market_mood, out_dir, run_kind):
    """H: {key: {"score_days": rows -> {date: table}, "contrib": panel day -> DataFrame,
                 "wk", "calib", "summary", "extra"}}."""
    dates = m.dates
    today = dates[-1]
    recent = dates[-60:]
    info, btype, stage, W = m.info, ex["btype"], ex["stage"], ex["wide"]
    bands = ex["bands"]
    pt = panel.xs(today, level="date")
    rows = panel.loc[panel.index.get_level_values("date") >= dates[-62]]   # 2 extra days warm the 3-day smoothing
    close_raw, prev_raw = m.raw_close.iloc[-1], m.raw_close.iloc[-2]

    per = {}
    for key, h in H.items():
        tables = h["score_days"](rows)
        tops = {d: M.top_list(tables[d])[0] for d in recent}
        per[key] = {"tables": tables, "tops": tops, "t": tables[today], "contrib": h["contrib"](pt)}

    for key in per:
        per[key]["srank"] = per[key]["t"]["sell_score"].rank(ascending=False, method="first").astype(int)

    def days_in_top(key, sym):
        n = 0
        for d in reversed(recent):
            if sym in per[key]["tops"][d]:
                n += 1
            else:
                break
        return n

    def ctx(sym):
        return {"price": close_raw[sym], "lo": bands["p10_all"][sym].iloc[-1], "hi": bands["p90_all"][sym].iloc[-1]}

    h_extra = next(iter(H.values()))["extra"]
    dev2 = pt["dev2y"]                    # price vs its usual level (bonus-adjusted)
    shares = info.index[info["is_equity"] & ~info["is_fund"]]

    def horizon_row(key, sym):
        t, yday = per[key]["t"], per[key]["tables"][recent[-2]]
        r = t.loc[sym]
        why, caution = reasons(pt.loc[sym], per[key]["contrib"].loc[sym], ctx(sym), key)
        goal, sell_by = h_extra["goal"], pd.Timestamp(h_extra["sell_by"]).strftime("%d %b %Y").lstrip("0")
        price = float(close_raw[sym])
        code = int(pt.at[sym, "stop_basis"]) if not pd.isna(pt.at[sym, "stop_basis"]) else 2
        vd = float(np.clip(pt.at[sym, "vol20"] if not pd.isna(pt.at[sym, "vol20"]) else 0.02, 0.005, 0.08))
        basis = STOP_TEXT[code].format(lvl=price * (1 - float(r["stop_dist"])) / (1 - 0.5 * vd))
        tcode = int(pt.at[sym, "target_basis"]) if not pd.isna(pt.at[sym, "target_basis"]) else 0
        tbasis = TARGET_TEXT[tcode].format(lvl=price * (1 + float(r["target_dist"])) / 0.99)
        rule_buy, rule_sell, tag_why, rationale = tag_reason(r, price, sell_by, basis, tbasis)
        rationale.append(journey(pt.loc[sym], r["phase"]))
        rationale.append(breakout_text(pt.loc[sym], price) + " " + zone_text(pt.loc[sym], price, float(r["target_dist"]))
                         + room_text(r, h_extra.get("room_check", {})))
        smi, rti = sm_info(pt.loc[sym]), rt_info(pt.loc[sym], price, dates)
        if smi and smi["state"]:
            rationale.append(smi["text"])
        if rti and rti.get("text"):
            rationale.append(rti["text"] + (" Because of that it is ranked lower among Buys." if r.get("retest_failed") else ""))
        spi = spring_info(pt.loc[sym], price, dates)
        if spi:
            rationale.append(spi["text"])
        dv = float(dev2[sym]) if not pd.isna(dev2[sym]) else None
        if dv is not None:
            rationale.append("Price " + dev_text(dv, price / (1 + dv), bool(pt.at[sym, "fair_shift"] == 1)))
        changes = change_text(r, yday.loc[sym] if sym in yday.index else None)
        since, n_days = today, 0
        for d in reversed(recent):
            tb = per[key]["tables"][d]
            if sym in tb.index and tb.at[sym, "verdict"] == r["verdict"]:
                since, n_days = d, n_days + 1
            else:
                break
        liq = math.expm1(pt.at[sym, "liq_value"]) if not pd.isna(pt.at[sym, "liq_value"]) else 0.0
        plan = trade_plan(pt.loc[sym], price, r, liq, HORIZONS[key]["days"], sell_by, basis, tbasis)
        rationale.append(f"It trades about Tk {liq:,.1f} mn a day, so " + ("getting in and out is easy." if liq >= 5 else
                         "keep the position modest: exits can be slow." if liq >= 0.5 else
                         "it is thinly traded: a stop-loss may fill well below its level."))
        return {"buy": _r(r["buy"], 3), "sell": _r(r["sell"], 3), "move": _r(r["move"], 3),
                "dir": _r(r["direction"], 3), "exp": _r(r["exp"], 4) if "exp" in t else None,
                "hit": _r(r["hit"], 3), "stop_p": _r(r["stop_p"], 3), "lead": _r(r["lead"], 3),
                "stop_dist": _r(r["stop_dist"], 4), "target_dist": _r(r["target_dist"], 4), "room": r.get("room"), "rationale": rationale, "changes": changes,
                "phase": r["phase"], "journey": journey(pt.loc[sym], r["phase"]),
                "target": _r(close_raw[sym] * (1 + r["exp"]), 2),
                "path_lo": _r(close_raw[sym] * (1 + r["path_lo"]), 2) if "path_lo" in t else None,
                "path_hi": _r(close_raw[sym] * (1 + r["path_hi"]), 2) if "path_hi" in t else None,
                "conf": int(r["conf"]), "verdict": r["verdict"],
                "score": _r(r["rank_score"], 5), "sscore": _r(r["sell_score"], 5),
                "rank": int(r["rank"]), "srank": int(per[key]["srank"][sym]),
                "rank_prev": int(yday.at[sym, "rank"]) if sym in yday.index else None,
                "days_top": days_in_top(key, sym), "why": why, "caution": caution,
                "tag_why": tag_why, "rule_buy": rule_buy, "rule_sell": rule_sell,
                "tag_since": str(since), "tag_days": n_days, "plan": plan, "retest_down": bool(r.get("retest_failed", False))}

    # Sudden volume: a day's turnover against its average over the previous 7 sessions,
    # leaving out days with no trades (e.g. record dates, when the share doesn't trade).
    # A short window, so a spike that started a few days ago drops out fast; "first day" means
    # today is a spike (2x+) and yesterday wasn't.
    def spike(i):
        today = m.value.iloc[i].where(m.traded.iloc[i])
        prior = m.value.iloc[i - SPIKE_DAYS:i]
        avg = prior.where(m.traded.iloc[i - SPIKE_DAYS:i] & (prior > 0)).mean()
        return today, avg, (today / avg).where(avg > 0)
    val_today, val_avg20, vspike = spike(-1)
    _, _, vspike_prev = spike(-2)
    vfirst = (vspike >= SPIKE_X) & ~(vspike_prev.fillna(0) >= SPIKE_X)

    pats = patterns.build(m, per["short"]["t"].index)    # chart patterns & market structure, display only
    entries = patterns.entry_labels(m, per["short"]["t"].index)   # Chasing label (ranks Buys lower: analyze.CHASE_PENALTY)
    stocks = []
    for sym in per["short"]["t"].index:
        p = pt.loc[sym]
        typ = p["up_len"] if p["leg_dir"] == 1 else p["dn_len"]
        stocks.append({
            "sym": sym, "sector": info.at[sym, "sector"], "cat": info.at[sym, "market_category"],
            "paidup": info.at[sym, "paidup_band"] if isinstance(info.at[sym, "paidup_band"], str) else None,
            "paidup_cr": _r(info.at[sym, "paidup_cr"], 1), "float_cr": _r(info.at[sym, "float_cr"], 1),
            "float_pct": _r(info.at[sym, "public_pct"], 1),
            "type": TYPE_LABEL.get(btype.at[today, sym], "Mixed"), "stage": STAGE_LABEL.get(stage.at[today, sym], "Quiet"),
            "close": _r(close_raw[sym], 2), "chg": _r(close_raw[sym] / prev_raw[sym] - 1, 4),
            "dev2y": _r(dev2[sym], 4), "fair_basis": "1-year" if pt.at[sym, "fair_shift"] == 1 else "2-year", "avg2y": _r(close_raw[sym] / (1 + dev2[sym]), 2) if not pd.isna(dev2[sym]) else None,
            "band": _r(p["band_all"], 3), "swing": _r(p["band60"], 3),
            "up_room": _r(p["up_room"], 3), "down_risk": _r(p["down_risk"], 3),
            "leg": int(p["leg_dir"]) if not pd.isna(p["leg_dir"]) else 0,
            "leg_days": _r(p["leg_days"], 0), "leg_typ": _r(typ, 0),
            "liq": _r(math.expm1(p["liq_value"]), 2) if not pd.isna(p["liq_value"]) else None,
            "junk": _r(p["junk_score"], 2),
            "val": _r(val_today.get(sym), 2), "val20": _r(val_avg20.get(sym), 2), "vspike": _r(vspike.get(sym), 2),
            "vspike_prev": _r(vspike_prev.get(sym), 2), "vfirst": bool(vfirst.get(sym, False)),
            "vol": _r(m.volume[sym].iloc[-1], 0),
            "sm": sm_info(p), "rt": rt_info(p, close_raw[sym], dates), "spring": spring_info(p, close_raw[sym], dates),
            "pat": pats.get(sym, []), "entry": entries.get(sym), "brk": brk_info(p, close_raw[sym], dates), "res": res_info(p, close_raw[sym]), "sup": sup_info(p, close_raw[sym]),
            "spark": [_r(v, 2) for v in m.close[sym].iloc[-40:].values],
            "s": horizon_row("short", sym),
        })
    by_sym = {r["sym"]: r for r in stocks}

    horizons = {}
    for key, h in H.items():
        hz, t = HORIZONS[key], per[key]["t"]
        top, also = M.top_list(t)
        prev_top = per[key]["tops"][recent[-2]]
        sectors = {}
        for sec, g in t.groupby("sector"):
            sectors[sec] = {"count": int(len(g)),
                            "buy": list(g.sort_values("rank_score", ascending=False).index[:5]),
                            "sell": list(g.sort_values("sell_score", ascending=False).index[:5]),
                            "avg_dir": _r(g["direction"].mean(), 3),
                            "avg_exp": _r(g["lead"].mean(), 3),
                            "ret20": _r(W["sec_ret20"].iloc[-1][g.index].mean(), 4)}
        horizons[key] = {
            "label": hz["label"], "long_label": hz["long_label"], "days": hz["days"], "thr": hz["thr"],
            "top": top, "also": also, "sell_top": M.top_list(t, cap=len(t), score="sell_score")[0],
            "new_entries": [s for s in top if s not in prev_top], "dropped": [s for s in prev_top if s not in top],
            "sectors": sectors, "verdicts": {k: int(v) for k, v in t["verdict"].value_counts().items()},
            "phases": {k: int(v) for k, v in t["phase"].value_counts().items()},
            **h["extra"],
        }
    _dump({
        "asof": str(today), "run": run_kind,
        "generated": pd.Timestamp.now(tz="Asia/Dhaka").strftime("%Y-%m-%d %H:%M"),
        "mood": market_mood, "flow": sectorflow.build(m), "horizons": horizons, "stocks": stocks,
        "types": {TYPE_LABEL[k]: int(v) for k, v in btype.loc[today].value_counts().items() if k in TYPE_LABEL},
        "universe": len(stocks),
    }, f"{out_dir}/summary.json")

    # track record
    track = {}
    for key, h in H.items():
        wk = h["wk"]
        curve = {c: [_r(v, 2) for v in wk[f"{c}_curve"]] for c in ["top20", "market", "all_stocks", "sell20"]} \
            if h["summary"]["compounding"] else None
        track[key] = {
            "summary": {k: (_r(v, 4) if isinstance(v, float) else v) for k, v in h["summary"].items()},
            "periods": [{"date": str(d), "top20": _r(r["top20"]), "market": _r(r["market"]), "all": _r(r["all_stocks"]),
                         "sell20": _r(r["sell20"]), "hit": _r(r["hit_rate"], 3), "target": _r(r["target_rate"], 3),
                         "picks": r["picks"].split(",")} for d, r in wk.iterrows()],
            "curve": curve,
            "calibration": [{k: (v if k == "bucket" else _r(v, 4)) for k, v in rec.items()}
                            for rec in h["calib"].to_dict("records")],
            "extra": h["extra"],
        }
    _dump(track, f"{out_dir}/track.json")

    # per-stock pages
    for sym in per["short"]["t"].index:
        s_close = m.close[sym]
        valid = s_close.notna()
        idx = s_close.index[valid]
        ser = lambda df: [_r(v, 3) for v in df[sym][valid]]
        hist = {}
        for key in H:
            tb = per[key]["tables"]
            ds = [d for d in recent if sym in tb[d].index]
            hist[key] = {"dates": [str(d) for d in ds], "dir": [_r(tb[d].at[sym, "direction"], 3) for d in ds],
                         "move": [_r(tb[d].at[sym, "move"], 3) for d in ds],
                         "exp": [_r(tb[d].at[sym, "lead"], 3) for d in ds],
                         "verdict": [tb[d].at[sym, "verdict"] for d in ds],
                         "phase": [tb[d].at[sym, "phase"] for d in ds]}
        detail = {
            **by_sym[sym],
            "info": {k: (info.at[sym, k] if isinstance(info.at[sym, k], str) else _r(info.at[sym, k], 3))
                     for k in ["sector", "market_category", "paid_up_capital_mn", "market_cap_mn", "face_value",
                               "reserve_mn", "sponsor_pct", "govt_pct", "institute_pct", "foreign_pct", "public_pct"]},
            "contrib": {key: {a: _r(per[key]["contrib"].at[sym, a], 2) for a in MODEL_ANGLES} for key in H},
            "levels": {k: _r(bands[k][sym].iloc[-1], 3) for k in bands},
            "metrics": {k: _r(pt.at[sym, k], 4) for k in
                        ["brk_dist20", "brk_valx", "res_dist", "res_touches", "band_all", "band60", "reward_risk", "up_room", "down_risk", "leg_progress", "ret5", "ret20",
                         "rsi", "vol_ratio5", "vol_ratio20", "updown_vol", "trade_size", "vol20", "reach20", "reach5_hits20", "uc_hits20", "rel_mkt20",
                         "rel_sec20", "junk_score", "analog_ret_short", "analog_win_short", "regularity", "n_legs", "up_len", "dn_len", "up_pct", "dn_pct",
                         "med_trades", "history_days"]},
            "series": {"dates": [str(d) for d in idx], "close": ser(m.close), "volume": [_r(v, 0) for v in m.volume[sym][valid]],
                       **{k: ser(bands[k]) for k in bands}},
            "pivots": [{"date": str(dates[i]), "price": _r(pr, 3), "kind": k} for i, pr, k in ex["pivots"][sym]],
            "history": hist,
            "analogs": {key: [{"date": d, "ret": _r(r)} for d, r in ex["analogs"][key].get(sym, [])] for key in H},
            "actions": [{"date": str(a.date), "pct": _r(a.est_pct, 1)} for a in m.actions[m.actions.symbol == sym].itertuples()],
        }
        _dump(detail, f"{out_dir}/stocks/{sym}.json")
    return {key: per[key]["t"] for key in H}
