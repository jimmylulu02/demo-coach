"""Prototype from P3-0 (reference for P3-2b, not shipped). Replay data for the round player in design/mockup.html (Fracture match only). Labels only, no account IDs.

Output replay.json:
  map: {callouts: [[u, v, region_en, region_zh, super]], mask: data-URI PNG (walkable area from player positions)}
  rounds: [{n, t0, t1, buy, step, pos: {label: "<5 chars per sample>"}, util: [...], kills: [...], shots: [...], spike: {...}}]
Positions are minimap uv * 1000 (map_minimap.csv); angles are screen angles in degrees (0 = +u, clockwise).
"""
import base64, csv, json, math, os, re, struct, zlib
from pathlib import Path
import duckdb, numpy as np

R = Path(__file__).resolve().parents[2]  # vrf-coach/
H = Path(os.environ["VRF_COACH_HOME"]) / "research"
SCR = Path(__file__).parent
RID, CODE = "e79d7399", "Canyon"
STEP = 200  # ms per sample (5 Hz); the player interpolates

mm = next(r for r in csv.DictReader(open(R / "pipeline/ref/map_minimap.csv")) if r["map_codename"] == CODE)
XM, YM, XA, YA = (float(mm[k]) for k in ("x_multiplier", "y_multiplier", "x_scalar_add", "y_scalar_add"))
uv = lambda x, y: (y * XM + XA, x * YM + YA)  # x and y swap (DATA_NOTES)

def screen_angle(yaw_deg):
    a = math.radians(yaw_deg)
    du, dv = math.sin(a) * XM, math.cos(a) * YM
    return math.degrees(math.atan2(dv, du)) % 360

db = duckdb.connect(str(H / f"{RID}.duckdb"), read_only=True)
players = {ps: f"{team} {agent}" for ps, team, agent in db.sql("select player_state, team, agent_en from players").fetchall()}
rounds = db.sql("select round_number, buy_end_ms, end_ms, result, winning_team, attacker_team, plant_ms, defuse_ms, explode_ms from rounds order by 1").fetchall()
spans = {}
for ps, a, b in db.sql("select player_state, alive_from, alive_until from player_alive_spans").fetchall():
    spans.setdefault(ps, []).append((a, b))
alive = lambda ps, t: any(a <= t <= b for a, b in spans.get(ps, []))
plants = {r: (x, y, s) for r, s, x, y in duckdb.sql(
    f"select round_number, plant_site, plant_x, plant_y from '{H}/tactics/rounds.parquet' where replay like '{RID}%' and plant_x is not null").fetchall()}

B64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_"
def enc(u, v, ang):
    qu, qv = max(0, min(1023, round(u * 1023))), max(0, min(1023, round(v * 1023)))
    qa = round(ang / 360 * 64) % 64
    n = (qu << 16) | (qv << 6) | qa
    return "".join(B64[(n >> s) & 63] for s in (24, 18, 12, 6, 0))

def pos_at(times):
    """asof join: last movement row at or before each time, per player"""
    db.execute("create or replace temp table q as select unnest(?) t", [times])
    rows = db.sql("""select q.t, m.player_state, m.pos_x, m.pos_y, m.yaw
        from q asof join (select * from player_movement where pos_x > -40000) m on m.time_ms <= q.t
        order by 1""").fetchall()
    return rows

def pos_each(t):
    return {ps: (x, y, yaw) for ps, x, y, yaw in db.sql(f"""select player_state, arg_max(pos_x, time_ms), arg_max(pos_y, time_ms), arg_max(yaw, time_ms)
        from player_movement where time_ms <= {t} and time_ms > {t} - 3000 and pos_x > -40000 group by 1""").fetchall()}

def r2(x): return round(x, 4)

out_rounds = []
for rn, buy, end, result, win_team, att_team, plant_ms, defuse_ms, explode_ms in rounds:
    t0, t1 = buy, end + 3000
    times = list(range(t0, t1 + 1, STEP))
    tracks = {}
    # per-player asof sampling
    rows = db.sql(f"""with q as (select unnest(range({t0}, {t1 + 1}, {STEP})) t),
        ps as (select distinct player_state from players)
        select ps.player_state, q.t, m.pos_x, m.pos_y, m.yaw from q cross join ps
        asof left join (select * from player_movement where pos_x > -40000) m
          on m.player_state = ps.player_state and m.time_ms <= q.t
        order by 1, 2""").fetchall()
    for ps, t, x, y, yaw in rows:
        s = tracks.setdefault(players[ps], [])
        if x is None or not alive(ps, t):
            s.append("~~~~~")
        else:
            u, v = uv(x, y)
            s.append(enc(u, v, screen_angle(yaw)))
    tracks = {k: "".join(v) for k, v in tracks.items()}

    util = []
    for guid, t, cls, kind, ult, x, y, ps, reg_en, reg_zh, lane in db.sql(f"""select actor_net_guid, time_ms, class_name, kind, ult, x, y, player_state, region_en, region_zh, lane
            from tactic_utility where round_number = {rn} order by time_ms""").fetchall():
        close = db.sql(f"select min(time_ms) from actors where actor_net_guid = {guid} and event = 'close' and time_ms >= {t}").fetchone()[0]
        u, v = uv(x, y)
        e = {"t": t, "end": min(close or t1, t1), "kind": kind, "cls": re.sub(r"^(GameObject|Projectile|Patch|Pawn|Zone|Intention)_|_C$", "", cls),
             "who": players[ps], "u": r2(u), "v": r2(v), "ult": bool(ult), "reg": reg_en, "lane": lane}
        if "Wall_Fortifying" in cls:  # Sage wall: the segments spawned in the same tick give its extent
            seg = db.sql(f"""select spawn_x, spawn_y from actors where event = 'open' and time_ms = {t}
                and class_path ilike '%Thorne_E_Wall_Segment%'""").fetchall()
            if seg:
                pts = [uv(sx, sy) for sx, sy in seg]
                (a, b) = max(((p, q) for p in pts for q in pts), key=lambda pq: (pq[0][0] - pq[1][0]) ** 2 + (pq[0][1] - pq[1][1]) ** 2)
                e["line"] = [r2(a[0]), r2(a[1]), r2(b[0]), r2(b[1])]
        elif "SmokeScreenManager" in cls or "FlameWallManager" in cls:  # Viper / Phoenix wall: from spawn along spawn_yaw
            yaw = db.sql(f"select spawn_yaw from actors where actor_net_guid = {guid} and event = 'open'").fetchone()[0] or 0
            L = 5000 if "SmokeScreen" in cls else 2000  # cm, design approximation of the wall length
            x2, y2 = x + L * math.cos(math.radians(yaw)), y + L * math.sin(math.radians(yaw))
            b = uv(x2, y2)
            e["line"] = [r2(u), r2(v), r2(b[0]), r2(b[1])]
        util.append(e)

    kills = []
    for t, kps, vps in db.sql(f"""select time_ms, killer_player_state, victim_player_state from kills
            where round_number = {rn} and not is_suicide order by time_ms""").fetchall():
        p = pos_each(t)
        k = {"t": t, "killer": players[kps], "victim": players[vps]}
        if vps in p: k["vu"], k["vv"] = map(r2, uv(*p[vps][:2]))
        if kps in p: k["ku"], k["kv"] = map(r2, uv(*p[kps][:2]))
        kills.append(k)

    shots = [[players[ps], t] for t, ps in db.sql(f"""select time_ms, player_state from shots
            where round_number = {rn} and player_state is not null and time_ms between {t0} and {t1} order by time_ms""").fetchall()]

    spike = {}
    if rn in plants and plant_ms:
        x, y, site = plants[rn]
        u, v = uv(x, y)
        spike = {"plant": plant_ms, "site": site, "u": r2(u), "v": r2(v), "defuse": defuse_ms, "explode": explode_ms}
    out_rounds.append({"n": rn + 1, "t0": t0, "t1": t1, "buy": buy, "end": end, "step": STEP, "win": win_team,
                       "att": att_team, "result": result, "pos": tracks, "util": util, "kills": kills, "shots": shots, "spike": spike})

# walkable-area mask from every position sample of the match (the app would use the real minimap)
N = 512
cells = []
for other in ("e79d7399", "1c6279a5", "1a35fead"):  # the three Fracture test replays
    o = duckdb.connect(str(H / f"{other}.duckdb"), read_only=True)
    cells += o.sql(f"""select distinct floor(({XM} * pos_y + {XA}) * {N})::int u, floor(({YM} * pos_x + {YA}) * {N})::int v
        from player_movement where pos_x > -40000""").fetchall()
g = np.zeros((N, N), bool)
for cu, cv in cells:
    if 0 <= cu < N and 0 <= cv < N: g[cv, cu] = True
def dilate(m, r):
    o = m.copy()
    for dy in range(-r, r + 1):
        for dx in range(-r, r + 1):
            if dx * dx + dy * dy <= r * r:
                o |= np.roll(np.roll(m, dy, 0), dx, 1)
    return o
core = dilate(g, 4)
erode = ~dilate(~core, 3)  # close small holes
mask = (erode.astype(np.uint8) * 255)
def png_gray_alpha(a):
    h, w = a.shape
    raw = b"".join(b"\x00" + bytes(np.stack([np.full(w, 255, np.uint8), row], 1).ravel()) for row in a)
    chunk = lambda t, d: struct.pack(">I", len(d)) + t + d + struct.pack(">I", zlib.crc32(t + d) & 0xffffffff)
    return b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", struct.pack(">IIBBBBB", w, h, 8, 4, 0, 0, 0)) + chunk(b"IDAT", zlib.compress(raw, 9)) + chunk(b"IEND", b"")
png = png_gray_alpha(mask)
(SCR / "canyon-mask.png").write_bytes(png)

callouts = []
for r in csv.DictReader(open(R / "pipeline/ref/map_callouts.csv", encoding="utf-8")):
    if r["map_codename"] == CODE:
        u, v = uv(float(r["x"]), float(r["y"]))
        callouts.append([r2(u), r2(v), r["region_en"], r["region_zh"], r["super_region"]])

data = {"match": "m13", "map": {"upm": round(abs(XM) * 100 * 1000, 3), "callouts": callouts, "mask": "data:image/png;base64," + base64.b64encode(png).decode()}, "rounds": out_rounds}
s = json.dumps(data, ensure_ascii=False, separators=(",", ":"))
assert not re.search(r"[0-9a-f]{8}-[0-9a-f]{4}", s)
assert RID not in s
(SCR / "replay.json").write_text(s, encoding="utf-8")
print(len(s), len(png), len(out_rounds), sum(len(r["util"]) for r in out_rounds), sum(len(r["kills"]) for r in out_rounds))
