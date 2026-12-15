"""AI2-9 correct-play schematics prototype (fix round; docs/TEAM_ASSESSMENT.md part 3).

Three kinds, drawn from the replay tables of the local exports:
  trade   entry_trade_spacing   trade spot on the victim's own path (only if the nearest teammate was farther)
  retake  retake_together       each retaker's waiting spot strictly before their own arrival, go together,
                                with a labelled time budget (straight-line transit estimate, 7 s full defuse)
  exec    exec_smoke_and_flash  smoke reference ring only on a verified relevant enemy kill (D4); flash star
                                and a timeline band mark timing only

Every element is checked on its own before it is drawn (part 3.3); a failed check drops the element or the
whole picture. Positions that come from a replay frame also need a raw movement row the frame was not copied
from (movement_witness). The mode label is written from what is actually drawn. Layout (part 3.7): the map crop
holds every required element with a margin; labels are placed after the crop with leader lines or a numbered
key; the header wraps; the timeline has its own lane. Optional context (callout names, trails) gives way.

The app computes the same scenes in the engine (engine/src/schematics.rs). This file is the reference the engine
is compared with (research/ai2/team_schematics.py).

Usage (env loaded, request cache from team_assessment.py --build):
    python research/ai2/schematics.py --survey        # every not_done unit of the three principles, both teams;
                                                      # renders zh/en at desktop and mobile width and audits the
                                                      # layout in headless Chrome (layout_audit.py)
    python research/ai2/schematics.py --checkpoint    # the five checkpoint pictures, zh/en x dark/light, PNG
    python research/ai2/schematics.py --kind trade --replay <id> --team Red --round 6

Images go to $VRF_COACH_HOME/qa/AI2-9/ (outside OneDrive). The script holds no coordinates; it reads them
from the local export at run time and writes only alias-level summaries.
"""
import argparse
import base64
import collections
import csv
import json
import math
import os
import statistics
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
ROOT = HERE.parent.parent
sys.path.insert(0, str(HERE))
import coach_example as ce  # noqa: E402
import team_assessment as TA  # noqa: E402

HOME = Path(os.environ.get('VRF_COACH_HOME', Path.home() / '.vrf-coach'))
QA = HOME / 'qa' / 'AI2-9'
OUT = QA / 'schematics'
SURVEY = QA / 'survey'
MAPS = HOME / 'assets' / 'maps'

# ---- parameters (经验值 unless a catalog threshold or game rule says otherwise) ------------------------
TRADE_WINDOW_MS = 3000        # catalog trade_window_s (VLR definition)
GHOST_BEHIND_MS = 1500        # trade spot = the victim's own position 1.5 s before dying
MOVE_MIN_M = 2.0              # the victim must have moved this much in those 1.5 s
SPACING_MARGIN_M = 2.0        # draw the spot only if the nearest teammate was this much farther than the spot
FRESH_MS = 200                # a position sample older than one replay step is not used
FRAME_TOL_M = 2.7             # two players can drift 2 x 6.75 m/s x 0.2 s apart between 200 ms frames
SPIKE_S, DEFUSE_S = 45.0, 7.0  # catalog retake thresholds (game rules)
RUN_M_S = 5.4                 # rifle run speed, only for the straight-line transit estimate
DOORSTEP_MS = 1000            # waiting spot: own position one engine sample (1 s) before arrival
DOORSTEP_MAX_BACK_MS = 2000   # step back at most this much further if that sample is already on site
MIN_SPARE_S = 3.0             # waiting must leave at least this estimated spare time
WITNESS_MS = 200              # a movement witness lies within one replay step of the frame ...
WITNESS_TOL_M = 0.5           # ... and this close to the drawn position
EXEC_KILL_WINDOW_MS = 5000    # a relevant enemy kill is at or after the entry and within 5 s
UTIL_WINDOW_MS = (-8000, 10000)  # exec.kinds window around the execute (TEAM_FACTS)
UTIL_KINDS = {'smoke', 'flash', 'stun', 'molly', 'recon', 'wall'}
RETAKE_UTIL_KINDS = UTIL_KINDS | {'trap'}   # retake.util_before counts traps as well (TEAM_FACTS)
PRINCIPLE = {'trade': 'entry_trade_spacing', 'retake': 'retake_together', 'exec': 'exec_smoke_and_flash'}
WIDTHS = {'desktop': 720, 'mobile': 343}

THEMES = {
    'dark': {'bg': '#14171c', 'text': '#eef2f6', 'sub': '#c9d1d9', 'muted': '#8b96a1', 'us': '#2bb5a5',
             'them': '#ef6b63', 'fix': '#f2b134', 'path': '#7fd6cb', 'util': '#a7b1bb', 'outline': '#14171c',
             'map_opacity': 0.8, 'map_filter': '', 'panel': '#1c2027', 'grid': '#3a424c'},
    'light': {'bg': '#f6f7f9', 'text': '#1b1f24', 'sub': '#3d4651', 'muted': '#66717d', 'us': '#0e7a6d',
              'them': '#c0392b', 'fix': '#9a5800', 'path': '#2f8f84', 'util': '#5c6670', 'outline': '#f6f7f9',
              'map_opacity': 0.55, 'map_filter': 'grayscale(1)', 'panel': '#e9ecf0', 'grid': '#c3cad2'},
}

# ---- strings (prototype only; production text is written by Gemini 4 Neon in i18n, TA-3) ----------------
S = {
    'zh-CN': {
        'name': {'trade': '补枪距离', 'retake': '一起回防', 'exec': '进点带烟带闪'},
        'title': '{name} · {mid} {team} 第 {r} 回合（示意）',
        'p_actual': '实际：', 'p_fix': '改法：', 'p_budget': '时间账（估计）：', 'p_limit': '示意：', 'p_mode': '',
        'kind': {'smoke': '烟', 'flash': '闪光', 'stun': '控制', 'molly': '火', 'recon': '侦查', 'wall': '墙', 'trap': '陷阱'},
        'sep': '、', 'm': '{m} 米', 's': '{s} 秒',
        'legend_us': '我方', 'legend_them': '对方', 'legend_dead': '倒下', 'legend_fix': '改正（虚线）',
        'legend_trail': '最近几秒的路线', 'legend_star': '闪光时机（不是落点）', 'legend_util': '已交的技能',
        # trade
        't_entry': '（第一个进点）',
        't_actual': '{victim}{entry}{clock} 倒在 {place}，最近的队友{near}在 {m} 米外；3 秒内没人打死{killer}。这回合我方倒下 {us} 人，补回 {traded} 人。',
        't_fix_ghost': '如果第二个人跟得更近：站到虚线圈（{victim} {gs} 秒前自己走过的位置，离倒地点约 {g} 米），{victim}一倒就对同一个角度补枪。',
        't_fix_still': '{victim}倒下前 {gs} 秒基本没动，图上没有可借的位置。最近的队友要站在能接上这个角度的地方，听到交火就补。',
        't_fix_nosample': '{victim}倒下前 {gs} 秒没有可用的位置采样，图上不画补枪位。',
        't_fix_close': '图上找不到比{near}当时的位置明显更好（近 2 米以上）的补枪位，所以不画补枪位。',
        't_lim_ghost': '虚线圈取自{victim}自己走过的路，一定走得到；没有墙体数据，不代表从那里一定看得到{killer}，也不代表队友该走哪条路过去。',
        't_lim_actual': '只画实际站位；没有墙体数据，看不出谁能看到谁。',
        't_l_ghost': '补枪位', 't_l_victim': '{victim} 倒下', 't_l_killer': '击杀者 {killer}', 't_l_near': '{near} · {m} 米',
        't_mode_ghost': '图上的改正：补枪位（倒下的人自己走过的点）', 't_mode_actual': '图上没有改正位置',
        # retake
        'r_actual': '{site} 点 {clock} 下包，我方 {alive} 人活着{anchors}。回防：{arrivals} 先后到点，前后隔 {gaps} 秒；第一个人到点前{util}交技能。结果：{result}。',
        'r_anchors': '，下包时 {site} 区已有 {n} 人（{who}）',
        'r_anchor_dead': '{agent} +{t} 秒倒下', 'r_util_yes': '有人', 'r_util_no': '没人',
        'r_fix': '各自停在虚线圈（自己到点前 1 秒、还没进点的位置），等最后一个人到位（+{go} 秒）再一起进{anchor}。进点前先往包点交技能。',
        'r_fix_anchor': '；已在区内的人先藏好拖时间，别单独打',
        'r_budget': '+{go} 秒集合，到包约 {transit} 秒（直线、无人阻拦的估计，实际只会更久），全拆 7 秒：45 秒里约剩 {spare} 秒。这只是时间账，不代表一定拆得下。',
        'r_fix_late': '等最后一个人到位要到 +{go} 秒，按估计已经来不及拆包：这回合不能等齐，图上不画等的位置。',
        'r_fix_short': '等最后一个人到位要到 +{go} 秒，按估计只剩约 {spare} 秒，不到安全拆包需要的 3 秒余量，图上不画等的位置。',
        'r_fix_nosample': '等待位置没有采样：{who}到点前 1–3 秒没有可用的自己的位置（活着、在点外），图上不画等的位置，也不算时间账。',
        'r_anchor_more': '{who}，另 {k} 人当时没有可核对的位置',
        'r_lim': '等的位置取每人自己走过的点；路程是直线估计；不知道当时谁身上还有什么技能，也没有视线数据。',
        'r_l_spike': '包', 'r_l_arr': '{agent} +{t}', 'r_l_wait': '{agent} 等', 'r_l_anchor': '{agent}（已在 {site} 区）', 'r_l_dead': '{agent} {t} 倒下',
        'r_mode_fix': '图上的改正：每人的等待位置（自己走过的点）和一起进的时刻', 'r_mode_actual': '图上没有改正位置',
        'r_t_go': '一起进 +{go}', 'r_t_transit': '路程（估计）', 'r_t_defuse': '拆包 7 秒', 'r_t_end': '45 秒',
        'result': {'detonate': '爆包', 'defuse': '拆包成功', 'elim_won': '我方全歼对面', 'elim_lost': '我方被全歼',
                   'time': '时间到'},
        # exec
        'e_actual': '{clock} 打 {site} 点，{kinds}；{entrant} {eclock} 第一个进点{died}。',
        'e_kinds': '交了{have}，没有{missing}', 'e_none': '没有交技能',
        'e_miss': {'smoke': '烟', 'flash': '闪光或控制', 'both': '烟，也没有闪光或控制'},
        'e_died': '，{d} 秒后倒下',
        'e_fix_smoke_ring': '进点前 3 秒内让队里的烟位先交烟；虚线圈标出危险来自哪里。',
        'e_fix_smoke_plain': '进点前 3 秒内让队里的烟位先交烟；这回合没有可核实的击杀位置，图上不画烟的位置。',
        'e_fix_no_smoke': '队里没有能交烟的英雄：先补阵容。',
        'e_fix_flash': '一突露头的那一刻给闪光或控制（黄色星号只表示时机，不是落点）。',
        'e_lim_ring': '虚线圈是这回合打死我们的人当时站的位置（事后看到的），不代表烟一定该落在这里、也不代表能挡住哪条线；圈的大小是示意半径。',
        'e_lim_timing': '图上只改时机，不改位置；没有视线数据。',
        'e_l_entrant': '{agent} 进点', 'e_l_dead': '{agent} 倒下', 'e_l_killer': '击杀者 {agent}', 'e_l_ring': '击杀位置（事后看到）', 'e_l_star': '闪光时机',
        'e_mode': '图上的改正：{items}', 'e_mode_ring': '烟的参考位置（事后看到的击杀位置）', 'e_mode_star': '闪光时机',
        'e_mode_band': '技能时间窗', 'e_t_band': '烟和闪应在这 3 秒内', 'e_t_entry': '进点',
        'tl_dead': '{agent} 倒下', 'tl_in': '{agent} 到点',
    },
    'en': {
        'name': {'trade': 'Trade spacing', 'retake': 'Retake together', 'exec': 'Smoke and flash on the hit'},
        'title': '{name} · {mid} {team} R{r} (illustrative)',
        'p_actual': 'What happened: ', 'p_fix': 'Fix: ', 'p_budget': 'Time budget (estimate): ', 'p_limit': 'Illustrative: ',
        'p_mode': '',
        'kind': {'smoke': 'smoke', 'flash': 'flash', 'stun': 'stun', 'molly': 'molly', 'recon': 'recon', 'wall': 'wall', 'trap': 'trap'},
        'sep': ', ', 'm': '{m} m', 's': '{s} s',
        'legend_us': 'Us', 'legend_them': 'Them', 'legend_dead': 'Died', 'legend_fix': 'Correction (dashed)',
        'legend_trail': 'Last few seconds of movement', 'legend_star': 'Flash timing (not a landing spot)',
        'legend_util': 'Utility used',
        't_entry': ' (first in)',
        't_actual': '{victim}{entry} died at {place} at {clock}. The nearest teammate, {near}, was {m} m away, and nobody killed {killer} within 3 s. We lost {us} players this round and traded {traded}.',
        't_fix_ghost': 'If the second player had been closer: stand on the dashed ring ({victim}\'s own spot {gs} s earlier, about {g} m from the death) and swing the same angle the moment {victim} drops.',
        't_fix_still': '{victim} barely moved in the last {gs} s, so there is no own spot to borrow. The nearest teammate should hold a spot that reaches this angle and swing on the first shot.',
        't_fix_nosample': '{victim} has no usable position sample {gs} s before dying, so no trade spot is drawn.',
        't_fix_close': 'The map shows no spot clearly better (at least 2 m closer) than where {near} stood, so no trade spot is drawn.',
        't_lim_ghost': 'the ring is on {victim}\'s own path, so it is reachable. There is no wall data: it does not prove a line to {killer} or the route a teammate should take.',
        't_lim_actual': 'actual positions only. There is no wall data, so the picture cannot show who could see whom.',
        't_l_ghost': 'Trade spot', 't_l_victim': '{victim} died', 't_l_killer': 'Killer {killer}', 't_l_near': '{near} · {m} m',
        't_mode_ghost': 'Drawn correction: trade spot on the victim\'s own path', 't_mode_actual': 'No correction drawn',
        'r_actual': 'Spike down on {site} at {clock}, {alive} of us alive{anchors}. Retake: {arrivals} arrived one by one, {gaps} s apart; {util} utility before the first arrival. Result: {result}.',
        'r_anchors': '; {n} already in the {site} area at the plant ({who})',
        'r_anchor_dead': '{agent} died at +{t} s', 'r_util_yes': 'some', 'r_util_no': 'no',
        'r_fix': 'Each retaker stops on their dashed ring (their own spot 1 s before arriving, still outside the site) and waits until the last one is in place (+{go} s), then all go together{anchor}. Use utility on the spike before going in.',
        'r_fix_anchor': '; players already in the area hide and play for time instead of fighting alone',
        'r_budget': 'group at +{go} s, about {transit} s to the spike (straight line, uncontested: real paths take longer), 7 s full defuse: about {spare} s of 45 left. This is only a time budget; it does not mean the defuse would have worked.',
        'r_fix_late': 'Waiting for the last retaker would take until +{go} s, which by the estimate leaves no time to defuse, so no waiting spots are drawn.',
        'r_fix_short': 'Waiting for the last retaker would take until +{go} s, leaving about {spare} s spare by the estimate, below the 3 s needed for a safe defuse, so no waiting spots are drawn.',
        'r_fix_nosample': 'Waiting position not sampled: {who} has no usable own position 1-3 s before arriving (alive, outside the site), so no waiting spots are drawn and no time budget is given.',
        'r_anchor_more': '{who}, and {k} more without a position we can check',
        'r_lim': 'each waiting spot is on that player\'s own path; travel time is a straight-line estimate. We don\'t know who still had which utility, and there is no line-of-sight data.',
        'r_l_spike': 'Spike', 'r_l_arr': '{agent} +{t}', 'r_l_wait': '{agent} waits', 'r_l_anchor': '{agent} (already in {site})', 'r_l_dead': '{agent} died {t}',
        'r_mode_fix': 'Drawn correction: each retaker\'s waiting spot (own path) and the moment to go together',
        'r_mode_actual': 'No correction drawn',
        'r_t_go': 'Go together +{go}', 'r_t_transit': 'travel (est.)', 'r_t_defuse': '7 s defuse', 'r_t_end': '45 s',
        'result': {'detonate': 'spike detonated', 'defuse': 'defused', 'elim_won': 'we eliminated them',
                   'elim_lost': 'we were eliminated', 'time': 'time ran out'},
        'e_actual': '{site} hit at {clock} {kinds}; {entrant} went in first at {eclock}{died}.',
        'e_kinds': 'with {have} but no {missing}', 'e_none': 'with no utility',
        'e_miss': {'smoke': 'smoke', 'flash': 'flash or stun', 'both': 'smoke and no flash or stun'},
        'e_died': ' and died {d} s later',
        'e_fix_smoke_ring': 'Your smoker smokes within 3 s before the entry; the dashed ring marks where the danger came from.',
        'e_fix_smoke_plain': 'Your smoker smokes within 3 s before the entry. There is no verified kill position this round, so no smoke spot is drawn.',
        'e_fix_no_smoke': 'Nobody on this roster has a smoke: fix the composition first.',
        'e_fix_flash': 'Flash or stun the moment the entry steps out (the yellow star marks timing, not a landing spot).',
        'e_lim_ring': 'the dashed ring is where the player who killed us stood (seen afterwards). It does not mean the smoke must land there or that it would block a particular line; the ring size is a drawing radius.',
        'e_lim_timing': 'only the timing is corrected, not positions. There is no line-of-sight data.',
        'e_l_entrant': '{agent} enters', 'e_l_dead': '{agent} died', 'e_l_killer': 'Killer {agent}', 'e_l_ring': 'Kill spot (seen afterwards)',
        'e_l_star': 'Flash timing',
        'e_mode': 'Drawn correction: {items}', 'e_mode_ring': 'smoke reference spot (kill position seen afterwards)',
        'e_mode_star': 'flash timing', 'e_mode_band': 'utility window', 'e_t_band': 'Smoke and flash in these 3 s',
        'e_t_entry': 'Entry',
        'tl_dead': '{agent} died', 'tl_in': '{agent} in',
    },
}


# ---- data access -----------------------------------------------------------------------------------
def clock(ms, buy_end):
    """Round countdown m:ss, ceil(100 - delta/1000) clamped at 0 (LLM_DESIGN 7.2), in integers."""
    x = 100_000 - (ms - buy_end)
    secs = max(0, -(-x // 1000))
    return f'{secs // 60}:{secs % 60:02d}'


def tenths(ms):
    """'N.N' seconds, half away from zero, from integer ms."""
    t = (abs(ms) + 50) // 100
    return f"{'-' if ms < 0 else ''}{t // 10}.{t % 10}"


def pos(a, b):
    """The one position rule (TA-2a fix round 2, F1b): a row has a position only when both coordinates are there.
    The tables write them together, so a row with one of them is damaged and counts as having none. Every position
    read from a table goes through here (frames, kill rows, movement, effects, records, plants), never through a
    test of one coordinate. Returns the pair or None."""
    return (a, b) if a is not None and b is not None else None


def ref_rows(name):
    """Rows of a reference table the app ships (pipeline/ref)."""
    with open(ROOT / 'pipeline/ref' / name, encoding='utf-8', newline='') as f:
        return list(csv.DictReader(f))


def supported_map(con):
    """Whether the map of an import is supported (TA-2a fix round 2, F2b; the engine's `supported` and the app's
    `dto::supported`). Only what the app ships decides it: a row in map_minimap.csv, callouts in map_callouts.csv and
    a catalog principle that applies to the map. False: no scenes, reason unsupported_map. For a supported map the
    import's own tables must agree (exactly one tactic_meta row with supported = true, exactly one complete
    replay_transform row, exactly one replay_meta row with supported = true, each naming the match's map); anything
    else, and a match without a map (missing or blank), is a broken import and raises ValueError."""
    def table(name):
        try:
            cur = con.execute(f'SELECT * FROM {name}')
        except Exception as e:  # a missing table is a broken import like a missing row
            raise ValueError(f'{name}: {e}') from None
        cols = [c[0] for c in cur.description]
        return [dict(zip(cols, row)) for row in cur.fetchall()]
    maps = table('match')
    if (len(maps) != 1 or not isinstance(maps[0].get('map_codename'), str)
            or not maps[0]['map_codename'].strip()):
        raise ValueError('match.map_codename')
    m = maps[0]['map_codename']
    catalog = json.loads((ROOT / 'llm' / 'tactics.json').read_text(encoding='utf-8'))
    if not (any(r['map_codename'] == m for r in ref_rows('map_minimap.csv'))
            and any(r['map_codename'] == m for r in ref_rows('map_callouts.csv'))
            and any(p['applies']['maps'] == 'all' or m in p['applies']['maps'] for p in catalog['principles'])):
        return False
    tf = ('x_multiplier', 'y_multiplier', 'x_scalar_add', 'y_scalar_add')
    # each row names the match's own map (re-check 2, F2b): a row of another map, or none, is broken
    for name, ok in (('tactic_meta', lambda r: r.get('supported') is True and r.get('map_codename') == m),
                     ('replay_transform', lambda r: all(r.get(c) is not None for c in tf)
                                                    and r.get('map_codename') == m),
                     ('replay_meta', lambda r: r.get('supported') is True and r.get('map') == m)):
        rows = table(name)
        if len(rows) != 1 or not ok(rows[0]):
            raise ValueError(name)
    return True


_CON = {}  # one pipeline run per replay, shared by both teams and all kinds (the last replay only)


def connect(mid):
    if mid not in _CON:
        _CON.clear()
        _CON[mid] = ce.run.run_sql(HOME / 'exports' / mid)
    return _CON[mid]


class Replay:
    def __init__(self, mid, team):
        self.mid, self.team = mid, team
        self.con = connect(mid)
        q = self.con.execute
        self.map = q('SELECT map_codename FROM match').fetchone()[0]
        tf = {r['map_codename']: r for r in ref_rows('map_minimap.csv')}[self.map]
        self.xm, self.ym = float(tf['x_multiplier']), float(tf['y_multiplier'])
        self.xa, self.ya = float(tf['x_scalar_add']), float(tf['y_scalar_add'])
        zones = {cid: (lane, zone) for cid, lane, zone in q('SELECT callout_id, lane, zone FROM callout_zones').fetchall()}
        self.callouts = []
        for cid, sup, reg_en, reg_zh, sup_en, sup_zh, x, y in q(
                'SELECT callout_id, super_region, region_en, region_zh, super_en, super_zh, x, y FROM map_callouts '
                'ORDER BY callout_id').fetchall():
            u, v = self.to_uv(x, y)
            lane, zone = zones.get(cid, (None, None))
            self.callouts.append({'id': cid, 'x': x, 'y': y, 'u': u, 'v': v, 'lane': lane, 'zone': zone,
                                  'zh': reg_zh if sup_zh in reg_zh else sup_zh + reg_zh,
                                  'en': reg_en if reg_en.startswith(sup_en) else f'{sup_en} {reg_en}'})
        self.players = {}
        # a fixed order, the same in the engine: element order and tie-breaks follow it
        for ps, pteam, agent, role in q('SELECT player_state, team, agent_en, agent_role FROM players '
                                        'ORDER BY player_state').fetchall():
            self.players[ps] = {'team': pteam, 'agent': agent, 'role': role,
                                'label': f"{'us' if pteam == team else 'them'}:{agent}", 'eng': f'{pteam} {agent}'}
        self.by_label = {p['label']: ps for ps, p in self.players.items()}
        self.by_eng = {p['eng']: ps for ps, p in self.players.items()}
        self.dto, self.names = {}, {}
        for lang in TA.LANGS:
            req = json.loads((TA.CACHE / f'{mid}.{team}.{lang}.json').read_text(encoding='utf-8'))
            self.dto[lang] = req['matches'][0]
            self.names[lang] = {p['player']: p['name'] for p in req['matches'][0]['players']}
        self.catalog = {p['id']: p for p in req['catalog']}
        self.png = MAPS / f'{self.map}.png'
        cols = [c[0] for c in q('SELECT * FROM replay_rounds LIMIT 0').description]
        self.rounds = {row[0] + 1: dict(zip(cols, row)) for row in q('SELECT * FROM replay_rounds').fetchall()}
        self.plant = {rn + 1: ms for rn, ms in q('SELECT round_number, plant_ms FROM round_tactics '
                                                 'WHERE plant_ms IS NOT NULL ORDER BY round_number, side').fetchall()}
        smoke_classes = {r['class_name'] for r in ref_rows('utility_classes.csv')
                         if r['kind'] == 'smoke' and r['ult'] == 'false'}
        self.smoke_agents = sorted({r['agent_en'] for r in ref_rows('utility_classes.csv')
                                    if r['class_name'] in smoke_classes})
        self.shape_r = {r['class_name']: float(r['radius_m']) for r in ref_rows('utility_shapes.csv')
                        if r['radius_m']}
        self.smoke_class_r = {r['agent_en']: self.shape_r.get(r['class_name']) for r in ref_rows('utility_classes.csv')
                              if r['class_name'] in smoke_classes}

    # coordinates
    def to_uv(self, x, y):
        return y * self.xm + self.xa, x * self.ym + self.ya

    def to_xy(self, u, v):
        return (v - self.ya) / self.ym, (u - self.xa) / self.xm

    def meters(self, a, b):
        (ax, ay), (bx, by) = self.to_xy(*a), self.to_xy(*b)
        return math.hypot(ax - bx, ay - by) / 100

    def m_to_u(self, m):
        return m * 100 * abs(self.xm)

    def callout_at(self, uv):
        """The engine's own region test: nearest callout point in world x, y (75_tactics_1_base nearest_callout)."""
        x, y = self.to_xy(*uv)
        return min(self.callouts, key=lambda c: (c['x'] - x) ** 2 + (c['y'] - y) ** 2)

    def ours(self, ps):
        return self.players[ps]['team'] == self.team

    def name(self, ps_or_label, lang):
        label = ps_or_label if isinstance(ps_or_label, str) else self.players[ps_or_label]['label']
        return self.names[lang].get(label, label.split(':', 1)[1])

    # rounds
    def dto_round(self, r, lang='zh-CN'):
        return next(x for x in self.dto[lang]['rounds'] if x['r'] == r)

    def frame(self, r, ps, t, after=False):
        """(t, u, v, alive) of the latest frame at or before t (or the first at or after), else None."""
        op, order = ('>=', 'ASC') if after else ('<=', 'DESC')
        row = self.con.execute(f'SELECT t, u, v, alive FROM replay_frames WHERE round_number = ? AND player_state = ? '
                               f'AND t {op} ? ORDER BY t {order} LIMIT 1', [r - 1, ps, t]).fetchone()
        return row if row and pos(row[1], row[2]) else None

    def fresh(self, r, ps, t):
        """Position at t only if the sample is alive and at most one replay step old."""
        f = self.frame(r, ps, t)
        return f if f and f[3] and t - f[0] <= FRESH_MS else None

    def track(self, r, ps, t0, t1):
        rows = self.con.execute('SELECT u, v FROM replay_frames WHERE round_number = ? AND player_state = ? '
                                'AND t BETWEEN ? AND ? ORDER BY t', [r - 1, ps, t0, t1]).fetchall()
        return [p for p in (pos(u, v) for u, v in rows) if p]

    def replay_kills(self, r):
        return self.con.execute('SELECT t, killer, victim, killer_u, killer_v, victim_u, victim_v FROM replay_kills '
                                'WHERE round_number = ? ORDER BY t, victim', [r - 1]).fetchall()

    def kill_events(self, r):
        cols = ['kill_id', 'time_ms', 'killer', 'killer_team', 'victim', 'victim_team', 'traded', 'post_round']
        return [dict(zip(cols, row)) for row in self.con.execute(
            f"SELECT {', '.join(cols)} FROM kill_events WHERE round_number = ? ORDER BY time_ms, kill_id", [r - 1]).fetchall()]

    def utility(self, r, t0, t1):
        cols = ['t', 'player_state', 'kind', 'u', 'v', 'radius_m', 'lane', 'util_seq']
        return [dict(zip(cols, row)) for row in self.con.execute(
            f"SELECT {', '.join(cols)} FROM replay_utility WHERE round_number = ? AND t BETWEEN ? AND ? ORDER BY t, util_seq",
            [r - 1, t0, t1]).fetchall()]

    def fact_row(self, table, r):
        cols = [c[0] for c in self.con.execute(f'SELECT * FROM {table} LIMIT 0').description]
        row = self.con.execute(f'SELECT * FROM {table} WHERE round_number = ? AND team = ?', [r - 1, self.team]).fetchone()
        return dict(zip(cols, row)) if row else None

    def dto_time(self, r, ms):
        """The DTO form of an event time: post-plant '+N.N' at or after the plant, else the round clock."""
        p = self.plant.get(r)
        if p is not None and ms >= p:
            return '+' + tenths(ms - p)
        return clock(ms, self.rounds[r]['buy_end_ms'])

    # ---- R4 (round 3): every drawn element re-checked against the engine sample it came from -------------
    def zone_of(self, uv):
        c = self.callout_at(uv)
        return c['lane'], c['zone']

    def engine_pos(self, x, y):
        return self.to_uv(x, y)

    def movement_witness(self, ps, t, uv):
        """(ok, detail): a raw movement row the frame of player `ps` at `t` was NOT copied from lies at `uv`.
        replay_frames copies the latest player_movement row at or before t (80_replay.sql), so that row says nothing
        new. The witnesses are exactly two rows, picked from all raw rows whether or not they have a position (the
        ASOF join copies from all of them): the first row after t and the last row before the copied one, each within
        one step of t. The nearer one with a position must lie within 0.5 m. A designated row without a position
        cannot witness, and no farther row ever takes its place: no witness means the check fails (TA-2a ruling 5,
        fix round 2 F4b)."""
        q = self.con.execute
        copied = q('SELECT max(time_ms) FROM player_movement WHERE player_state = ? AND time_ms <= ?', [ps, t]).fetchone()[0]
        rows = q('SELECT pos_x, pos_y FROM player_movement WHERE player_state = ? AND time_ms > ? AND time_ms <= ? '
                 'ORDER BY time_ms LIMIT 1', [ps, t, t + WITNESS_MS]).fetchall()
        if copied is not None:
            rows += q('SELECT pos_x, pos_y FROM player_movement WHERE player_state = ? AND time_ms < ? AND time_ms >= ? '
                      'ORDER BY time_ms DESC LIMIT 1', [ps, copied, t - WITNESS_MS]).fetchall()
        if not rows:
            return False, 'no movement row within 200 ms to compare with'
        d = [self.meters(self.to_uv(*p), uv) for p in (pos(x, y) for x, y in rows) if p]
        if not d:
            return False, f'{len(rows)} designated movement rows, none with a position'
        return min(d) <= WITNESS_TOL_M, f'movement {min(d):.2f} m'

    def check_src(self, r, e):
        """(ok, detail) for one drawn element. The element's map position is looked up again in the table it
        came from (exact equality), then compared with an independent engine sample and the condition that
        makes it relevant (fresh at the moment, on or off site, before arrival, in the execute lane). A position
        from a replay frame or a kill row also needs its movement witness."""
        ok, detail = self.check_src_rows(r, e)
        s = e['src']
        if ok and s['kind'] in ('frame', 'kill'):
            # a kill position: replay_kills and kill_events copy the same movement row, so their comparison is a
            # consistency check; the witness is the independent part (TA-2a fix round F4)
            ok, seen = self.movement_witness(s['ps'] if s['kind'] == 'frame' else s[s['who']], s['t'], e['uv'])
            detail = f'{detail}, {seen}' if detail else seen
        return ok, detail

    def check_src_rows(self, r, e):
        s, uv, q = e['src'], e['uv'], self.con.execute
        kind = s['kind']
        if kind == 'frame':
            row = q('SELECT u, v, alive FROM replay_frames WHERE round_number = ? AND player_state = ? AND t = ?',
                    [r - 1, s['ps'], s['t']]).fetchall()
            if len(row) != 1 or not row[0][2] or pos(row[0][0], row[0][1]) != tuple(uv):
                return False, f"replay_frames row {len(row)} {'alive' if row and row[0][2] else 'not alive'}"
            bits = []
            if 'at' in s:  # latest sample at or before the moment, at most one replay step old
                if not 0 <= s['at'] - s['t'] <= FRESH_MS:
                    return False, f"sample {s['at'] - s['t']} ms before the moment"
                bits.append(f"{s['at'] - s['t']} ms before")
            if 'after' in s:  # first sample at or after the moment
                if not 0 <= s['t'] - s['after'] <= FRESH_MS:
                    return False, f"sample {s['t'] - s['after']} ms after the moment"
                bits.append(f"{s['t'] - s['after']} ms after")
            if 'before' in s and not s['t'] < s['before']:
                return False, 'sample not strictly before the arrival'
            lane, zone = self.zone_of(uv)
            if 'lane' in s and lane != s['lane']:
                return False, f'region lane {lane} != {s["lane"]}'
            if 'zone' in s and zone != s['zone']:
                return False, f'region zone {zone} != {s["zone"]}'
            if 'off_site' in s and lane == s['off_site'] and zone == 'defense':
                return False, 'waiting spot is on site'
            if s.get('engine') == 'anchor':  # the engine's anchor sample: tactic_pos at or before the plant
                tp = q('SELECT t_ms, lane FROM tactic_pos WHERE round_number = ? AND player_state = ? AND t_ms <= ? '
                       'ORDER BY t_ms DESC LIMIT 1', [r - 1, s['ps'], s['plant_ms']]).fetchone()
                if not tp or s['plant_ms'] - tp[0] > 1000 or tp[1] != s['lane']:
                    return False, f'engine anchor sample {tp}'
                bits.append(f'engine sample {s["plant_ms"] - tp[0]} ms before the plant in {tp[1]}')
            if s.get('engine') == 'arrival':  # the engine's arrival sample: tactic_pos at the arrival time
                tp = q('SELECT x, y, lane, zone FROM tactic_pos WHERE round_number = ? AND player_state = ? AND t_ms = ?',
                       [r - 1, s['ps'], s['after']]).fetchone()
                if not tp or tp[2] != s['lane'] or tp[3] != 'defense' or not pos(tp[0], tp[1]):
                    return False, f'engine arrival sample {tp and tp[2:]}'
                dm = self.meters(self.engine_pos(tp[0], tp[1]), uv)
                if dm > FRAME_TOL_M:
                    return False, f'engine arrival sample {dm:.1f} m away'
                bits.append(f'engine arrival sample {dm:.1f} m')
            if s.get('engine') == 'entry':  # the engine's entry sample: movement (or 1 s sample) at entry_ms.
                # The drawn frame is the latest replay frame at or before the entry, so it may sit just outside the
                # zone boundary; the lane and zone test applies to the engine sample, the drawn frame must be near it.
                # a movement row without a position is no sample: the 1 s sample is used instead, as when there is no row
                mv = q('SELECT pos_x, pos_y FROM player_movement WHERE player_state = ? AND time_ms = ? LIMIT 1',
                       [s['ps'], s['entry_ms']]).fetchone()
                mv = mv and pos(*mv)
                if mv is None:
                    mv = q('SELECT x, y FROM tactic_pos WHERE round_number = ? AND player_state = ? AND t_ms = ?',
                           [r - 1, s['ps'], s['entry_ms']]).fetchone()
                    mv = mv and pos(*mv)
                if mv is None:
                    return False, 'no engine sample at the entry time'
                ep = self.engine_pos(mv[0], mv[1])
                el, ez = self.zone_of(ep)
                dm = self.meters(ep, uv)
                if el != s['entry_lane'] or ez != 'defense' or dm > FRAME_TOL_M:
                    return False, f'engine entry sample {el}/{ez} {dm:.1f} m'
                bits.append(f'engine entry sample {dm:.1f} m')
            return True, ', '.join(bits)
        if kind == 'kill':
            row = q('SELECT killer_u, killer_v, victim_u, victim_v FROM replay_kills WHERE round_number = ? AND t = ? '
                    'AND killer = ? AND victim = ?', [r - 1, s['t'], s['killer'], s['victim']]).fetchall()
            if len(row) != 1:
                return False, f'replay_kills rows {len(row)}'
            got = row[0][0:2] if s['who'] == 'killer' else row[0][2:4]
            if pos(*got) != tuple(uv):
                return False, 'position differs from replay_kills'
            ke = q('SELECT time_ms, killer, victim, killer_x, killer_y, victim_x, victim_y FROM kill_events '
                   'WHERE kill_id = ?', [s['kill_id']]).fetchone()
            if not ke or ke[0] != s['t'] or ke[1] != s['killer'] or ke[2] != s['victim']:
                return False, 'kill_events row differs'
            ex, ey = (ke[3], ke[4]) if s['who'] == 'killer' else (ke[5], ke[6])
            if not pos(ex, ey):
                return False, 'kill_events has no position'
            d_ev = self.meters(self.engine_pos(ex, ey), uv)
            ps = s['killer'] if s['who'] == 'killer' else s['victim']
            f = self.frame(r, ps, s['t'])
            d_fr = self.meters(f[1:3], uv) if f else None
            if d_ev > FRAME_TOL_M or f is None or s['t'] - f[0] > FRESH_MS or d_fr > FRAME_TOL_M:
                return False, f"kill_events {d_ev:.1f} m, own frame {None if f is None else s['t'] - f[0]} ms {d_fr if d_fr is None else round(d_fr, 1)} m"
            return True, f'kill_events {d_ev:.1f} m, own frame {d_fr:.1f} m'
        if kind == 'spike':
            rr = self.rounds[r]
            if pos(rr['plant_u'], rr['plant_v']) != tuple(uv):
                return False, 'position differs from replay_rounds'
            rp_ = q('SELECT plant_ms, plant_site, x, y FROM round_plants WHERE round_number = ?', [r - 1]).fetchall()
            ev = q("SELECT count(*) FROM spike_events WHERE kind = 'spikePlanted' AND t = ?", [rr['plant_ms']]).fetchone()[0]
            if len(rp_) != 1 or abs(rp_[0][0] - rr['plant_ms']) > 50 or rp_[0][1] != s['site'] or ev != 1 \
                    or not pos(rp_[0][2], rp_[0][3]):
                return False, f'round_plants {rp_} spike_events {ev}'
            d = self.meters(self.engine_pos(rp_[0][2], rp_[0][3]), uv)
            lane, _ = self.zone_of(uv)
            if d > 0.05 or lane != s['site']:
                return False, f'round_plants {d:.2f} m, region lane {lane}'
            return True, f'round_plants {d:.2f} m, spike event, lane {lane}'
        if kind == 'util':
            row = q('SELECT t, player_state, kind, u, v, lane FROM replay_utility WHERE round_number = ? AND util_seq = ?',
                    [r - 1, s['seq']]).fetchall()
            if len(row) != 1 or pos(row[0][3], row[0][4]) != tuple(uv):
                return False, f'replay_utility rows {len(row)}'
            t, ps, k, _, _, lane = row[0]
            if not self.ours(ps) or k not in s['kinds'] or lane != s['site'] or not s['t0'] <= t <= s['t1'] or t >= s['end_ms']:
                return False, f'event {k} lane {lane} t {t} outside the counted execute utility'
            # one cast can place several effects at the same moment (e.g. two smokes), so the event is identified
            # by actor, time, kind, lane and position together: exactly one engine event must match all five
            ev = q('SELECT player_state, time_ms, kind, lane, x, y FROM tactic_utility WHERE round_number = ? AND player_state = ? '
                   'AND time_ms = ? AND kind = ? AND lane = ?', [r - 1, ps, t, k, lane]).fetchall()
            ok, n_ev, hit = tactic_util_witness(ev, ps, t, k, lane, uv, self.engine_pos, self.meters)
            if not ok:
                return False, f'tactic_utility events {n_ev}, {len(hit)} at this position'
            return True, f'{k} by {self.players[ps]["agent"]}, tactic_utility {hit[0]:.2f} m ({n_ev} at that moment)'
        raise ValueError(kind)


UTIL_POS_TOL_M = 0.05   # S8: a replay effect and its tactical record are the same event within 5 cm


def tactic_util_witness(rows, ps, t, kind, lane, uv, engine_pos, meters):
    """The S8 independent witness for one utility effect, shared by the scene verifier and the round-replay S17
    (AI2-9b round 8, C2). `rows` are tactical records (player_state, time_ms, kind, lane, x, y) from
    `tactic_utility`; exactly one must match the effect's actor, time, kind and lane AND lie within 5 cm of its
    replay position `uv`. Returns (ok, records matching the first four keys, distances of those within 5 cm)."""
    ev = [x for x in rows if x[0] == ps and x[1] == t and x[2] == kind and x[3] == lane]
    hit = [d for d in (meters(engine_pos(x[4], x[5]), uv) for x in ev if pos(x[4], x[5])) if d <= UTIL_POS_TOL_M]
    return len(hit) == 1, len(ev), hit


# ---- checks and scenes ------------------------------------------------------------------------------
STATIC_CLASS = {  # 3.3: what kind of statement each static check makes
    **{c: 'PP' for c in ('T1', 'T2', 'R1', 'R2', 'R3', 'R5', 'E1', 'E2', 'E3', 'E4')},
    **{c: 'SV' for c in ('T3', 'T4', 'T5', 'T6', 'R4', 'E6', 'S1', 'S2', 'S3', 'S4', 'S5', 'S6', 'S7', 'S8', 'S9')},
    **{c: 'INV' for c in ('T7', 'T8', 'R6', 'R7', 'E5', 'ROLL')},
}


def source_code(e):
    """The per-element source check (S1-S9) of one drawn element."""
    s = e['src']
    if s['kind'] == 'frame':
        if e['type'] == 'star':
            return 'S7'
        if e['type'] == 'ghost':
            return 'S5'
        return {'arrival': 'S3', 'anchor': 'S4', 'entry': 'S7'}.get(s.get('engine'), 'S1')
    if s['kind'] == 'kill':
        return 'S9' if e['type'] == 'ring' else 'S2'
    return {'spike': 'S6', 'util': 'S8'}[s['kind']]


class Check:
    """Hard checks drop the picture; soft checks (hard=False) only decide whether one corrective element is drawn.
    `meta` holds the stored part of each row: its code, its target and its class (3.3, 3.6)."""

    def __init__(self):
        self.rows = []
        self.meta = []

    def __call__(self, what, ok, detail='', hard=True, code=None, target=None, cls=None):
        self.rows.append((what, bool(ok), detail, hard))
        self.meta.append((code, target, cls or STATIC_CLASS.get(code)))
        return bool(ok)

    def stored(self):
        """team_schematics.checks: [code, target, class, result, hard] per row; no text, no positions."""
        return [[code, target, cls, 'unavailable' if cls == 'AV' else 'pass' if ok else 'fail', hard]
                for (_, ok, _, hard), (code, target, cls) in zip(self.rows, self.meta)]

    @property
    def ok(self):
        return all(ok for _, ok, _, hard in self.rows if hard)

    def first_fail(self):
        return next((w for w, ok, _, hard in self.rows if hard and not ok), None)


class Scene:
    """Everything one schematic needs: the stored row (team-keyed, own anchor) plus per-language text."""

    def __init__(self, rp, kind, r):
        self.rp, self.kind, self.r = rp, kind, r
        self.principle = PRINCIPLE[kind]
        self.anchor_ms = None      # the schematic's own moment (stored); "view in replay" jumps here
        self.replay_fact = None    # the 7.7 fact whose anchor the ordinary replay button keeps
        self.subject = None        # stable key of the event the picture is about (kill_id, arrival set, exec row)
        self.elements = []         # see el()
        self.coverage = {}         # per corrective element: drawn or not
        self.text = {}             # lang -> [(role, text)]
        self.timeline = None       # lang -> spec, or None
        self.chk = Check()
        self.named = set()         # R6: actor labels the header names (any language)
        self.src_stats = collections.Counter()  # R4: (element type, required, ok)

    def el(self, typ, layer, role, uv=None, pts=None, r_m=None, label=None, req=True, label_req=None, key=None,
           src=None, actor=None):
        """One drawn element. `src` says which engine sample the position came from (R4, checked by verify());
        `actor` is the player label the element stands for (R6: a named player must have one)."""
        self.elements.append({'type': typ, 'layer': layer, 'role': role, 'uv': uv, 'pts': pts, 'r_m': r_m,
                              'label': label, 'req': req, 'label_req': req if label_req is None else label_req,
                              'key': key, 'src': src, 'actor': actor})

    def verify(self):
        """R4: re-check every drawn marker and overlay against its source. A required element that fails drops the
        picture (hard); an optional one is not drawn (soft). Returns False when the picture is dropped."""
        kept = []
        for e in self.elements:
            if e['type'] == 'trail':
                kept.append(e)
                continue
            ok, detail = self.rp.check_src(self.r, e)
            tag = e['label'][0] if e['label'] else e['type']
            # the target is the stored element's index; an optional element that failed is not stored
            self.chk(f"source: {e['layer']} {e['type']} {tag} ({e['src']['kind']})", ok, detail, hard=e['req'],
                     code=source_code(e), target=len(kept) if ok or e['req'] else None)
            self.src_stats[(e['type'], e['req'], ok)] += 1
            if ok or e['req']:
                kept.append(e)
        self.elements = kept
        return self.chk.ok

    def nm(self, who, lang):
        """A player's display name for the header; records that the header names them (R6)."""
        label = who if isinstance(who, str) else self.rp.players[who]['label']
        self.named.add(label)
        return self.rp.name(label, lang)

    def check_named(self):
        """R6 content gate: every player the header names is drawn as a required element with a verified source."""
        drawn = {e['actor'] for e in self.elements if e['actor'] and e['req'] and e['type'] in ('marker', 'death')}
        missing = sorted(self.named - drawn)
        return self.chk('named actors are drawn with a verified position (R6)', not missing,
                        f"named {sorted(self.named)} missing {missing}", code='ROLL')

    def needs(self, state):
        """The required content of one rendering state (R6, audited before the bounds check)."""
        actors = sorted({e['actor'] for e in self.elements if e['actor'] and e['req']} | self.named)
        overlays = []
        if state == 'fix':
            overlays = sorted(k for k, v in self.coverage.items() if v)
        return actors, overlays

    @property
    def mode(self):
        drawn = [k for k, v in self.coverage.items() if v]
        if any(k in ('ghost', 'wait', 'ring') for k in drawn):
            return 'position'
        return 'timing' if drawn else 'actual'

    def row(self):
        """The team_schematics row (part 3.6), alias-level summary: no coordinates here."""
        return {'replay': self.rp.mid, 'team': self.rp.team, 'round': self.r, 'principle': self.principle,
                'kind': self.kind, 'mode': self.mode, 'coverage': self.coverage, 'subject': self.subject,
                'replay_fact': self.replay_fact, 'anchor': 'stored',
                'checks': [(w, ok, hard) for w, ok, _, hard in self.chk.rows]}


def L(lang):
    return S[lang]


# ---- trade --------------------------------------------------------------------------------------------
def trade(rp, r):
    sc = Scene(rp, 'trade', r)
    chk = sc.chk
    d = rp.dto_round(r)
    sc.replay_fact = 'round.deaths_traded'
    kev = [k for k in rp.kill_events(r) if k['victim_team'] == rp.team and not k['post_round'] and not k['traded']
           and k['killer'] is not None and k['killer'] != k['victim']]
    if not chk('attack round with an untraded death of ours (7.7 anchor of round.deaths_traded)',
               d['side'] == 'attack' and kev, f"side={d['side']} untraded={len(kev)}", code='T1'):
        return sc
    k = kev[0]
    sc.subject = {'kill_id': k['kill_id']}
    t_d, victim, killer = k['time_ms'], k['victim'], k['killer']
    vl, kl = rp.players[victim]['label'], rp.players[killer]['label']
    dk = [x for x in d['kills'] if x['victim'] == vl and x['killer'] == kl and x['traded_3s'] is False
          and x['t'] == rp.dto_time(r, t_d)]
    chk('DTO kill list has the same kill (victim, killer, exact time form)', len(dk) == 1, f'{rp.dto_time(r, t_d)}', code='T2')
    rk = [x for x in rp.replay_kills(r) if x[0] == t_d and x[1] == killer and x[2] == victim]
    if not chk('replay_kills has the same kill with both positions', len(rk) == 1 and pos(*rk[0][3:5]) and pos(*rk[0][5:7]),
               f'{len(rk)} rows', code='T3'):
        return sc
    vpos, kpos = rk[0][5:7], rk[0][3:5]
    trades = [x for x in rp.replay_kills(r) if x[2] == killer and t_d < x[0] <= t_d + TRADE_WINDOW_MS and rp.ours(x[1])]
    chk('killer not killed by us within 3 s (replay_kills)', not trades, f'{len(trades)} trade kills', code='T4')
    last = rp.frame(r, victim, t_d)
    chk('victim death position agrees with the last frame', last is not None and t_d - last[0] <= FRESH_MS
        and rp.meters(last[1:3], vpos) <= FRAME_TOL_M, f'{None if not last else round(rp.meters(last[1:3], vpos), 1)} m',
        code='T5')
    mates = {ps: f for ps in rp.players if rp.ours(ps) and ps != victim and (f := rp.fresh(r, ps, t_d))}
    near = min(mates, key=lambda ps: rp.meters(mates[ps][1:3], vpos)) if mates else None
    near_m = rp.meters(mates[near][1:3], vpos) if near else None
    fact_m = rp.con.execute('SELECT nearest_teammate_m FROM death_context WHERE kill_id = ?', [k['kill_id']]).fetchone()
    fact_m = fact_m[0] if fact_m else None
    dto_m = dk[0]['mate_m'] if dk else None
    if not chk('nearest teammate distance agrees with death_context and the DTO (frame tolerance)',
               near_m is not None and fact_m is not None and abs(near_m - fact_m) <= FRAME_TOL_M
               and dto_m == int(math.floor(fact_m + 0.5)),
               f'frames {None if near_m is None else round(near_m, 1)} m, engine {fact_m}, DTO {dto_m}', code='T6'):
        return sc
    # corrective element: the trade spot, checked on its own
    g = rp.fresh(r, victim, t_d - GHOST_BEHIND_MS)
    seg = rp.track(r, victim, t_d - GHOST_BEHIND_MS, t_d)
    walk = sum(rp.meters(a, b) for a, b in zip(seg, seg[1:]))
    ghost_m = rp.meters(g[1:3], vpos) if g else None
    ghost_ok = chk('trade spot: victim alive and sampled 1.5 s earlier, moved >= 2 m', g is not None and walk >= MOVE_MIN_M,
                   f"sample={'yes' if g else 'no'} walk={walk:.1f} m", hard=False, code='T7')
    spacing_ok = chk('trade spot: nearest teammate was farther than the spot (+2 m)',
                     ghost_ok and near_m > ghost_m + SPACING_MARGIN_M,
                     f"near {near_m:.1f} m vs spot {ghost_m if ghost_m is None else round(ghost_m, 1)} m", hard=False,
                     code='T8')
    sc.coverage = {'ghost': spacing_ok}
    sc.anchor_ms = t_d
    ex = d.get('exec') or {}
    is_entry = (ex.get('entry') or {}).get('who') == vl and ex.get('team') == 'us'
    path = rp.track(r, victim, t_d - 5000, t_d)
    for ps in rp.players:
        if rp.ours(ps) and ps not in (victim, near) and ps in mates:
            sc.el('trail', 'actual', 'path', pts=rp.track(r, ps, t_d - 3000, t_d), req=False)
    sc.el('trail', 'actual', 'us', pts=path, req=False)
    kill_src = {'kind': 'kill', 'kill_id': k['kill_id'], 't': t_d, 'killer': killer, 'victim': victim}
    for ps, f in mates.items():
        if ps != near:
            sc.el('marker', 'actual', 'us', uv=f[1:3], label=('agent', ps), req=False,
                  src={'kind': 'frame', 'ps': ps, 't': f[0], 'at': t_d})
    sc.el('marker', 'actual', 'us', uv=mates[near][1:3], label=('near', near), req=True, actor=rp.players[near]['label'],
          src={'kind': 'frame', 'ps': near, 't': mates[near][0], 'at': t_d})
    sc.el('death', 'actual', 'us', uv=vpos, label=('victim', victim), req=True, actor=vl, src=dict(kill_src, who='victim'))
    sc.el('marker', 'actual', 'them', uv=kpos, label=('killer', killer), req=True, actor=kl, src=dict(kill_src, who='killer'))
    if spacing_ok:
        sc.el('ghost', 'fix', 'fix', uv=g[1:3], label=('ghost', None), req=True,
              src={'kind': 'frame', 'ps': victim, 't': g[0], 'at': t_d - GHOST_BEHIND_MS})
    if not sc.verify():
        return sc
    sc.callout_near = [vpos, kpos, mates[near][1:3]]
    for lang in TA.LANGS:
        T = L(lang)
        dl = rp.dto_round(r, lang)
        dkl = next(x for x in dl['kills'] if x['victim'] == vl and x['killer'] == kl and x['t'] == rp.dto_time(r, t_d))
        v, kk, nn = sc.nm(victim, lang), sc.nm(killer, lang), sc.nm(near, lang)
        place = dkl['place'] or ('?' if lang == 'en' else '')
        entry = T['t_entry'] if is_entry else ('' if lang == 'en' else ' ')
        lines = [('actual', T['t_actual'].format(victim=v, entry=entry, clock=dkl['t'],
                                                 place=place, near=nn, m=dto_m, killer=kk, us=dl['deaths']['us'],
                                                 traded=dl['deaths']['us_traded_3s']))]
        gs = f'{GHOST_BEHIND_MS / 1000:g}'
        if spacing_ok:
            lines.append(('fix', T['t_fix_ghost'].format(victim=v, gs=gs, g=round(ghost_m))))
            lines.append(('limit', T['t_lim_ghost'].format(victim=v, killer=kk)))
            lines.append(('mode', T['t_mode_ghost']))
        else:
            # R2: a failed spacing comparison says only that no clearly better spot is on the map; a missing
            # sample and a victim who did not move get their own lines
            fix = (T['t_fix_close'].format(near=nn) if ghost_ok else
                   T['t_fix_nosample'].format(victim=v, gs=gs) if g is None else T['t_fix_still'].format(victim=v, gs=gs))
            lines.append(('fix', fix))
            lines.append(('limit', T['t_lim_actual']))
            lines.append(('mode', T['t_mode_actual']))
        sc.text[lang] = lines
    sc.check_named()
    sc.labels = {'victim': lambda lang, ps: L(lang)['t_l_victim'].format(victim=rp.name(ps, lang)),
                 'killer': lambda lang, ps: L(lang)['t_l_killer'].format(killer=rp.name(ps, lang)),
                 'near': lambda lang, ps: L(lang)['t_l_near'].format(near=rp.name(ps, lang), m=dto_m),
                 'ghost': lambda lang, ps: L(lang)['t_l_ghost'],
                 'agent': lambda lang, ps: rp.name(ps, lang)}
    return sc


# ---- retake ------------------------------------------------------------------------------------------
def retake(rp, r):
    sc = Scene(rp, 'retake', r)
    chk = sc.chk
    d = rp.dto_round(r)
    rt = d.get('retake') or {}
    arr = rt.get('arrivals') or []
    sc.replay_fact = 'retake.arrivals'
    if not chk('our retake with 2+ arrivals (a group to draw)', rt.get('team') == 'us' and len(arr) >= 2,
               f'arrivals={len(arr)}', code='R1'):
        return sc
    fact = rp.fact_row('team_retake_facts', r)
    plant_ms = rp.plant.get(r)
    rr = rp.rounds[r]
    spike = pos(rr['plant_u'], rr['plant_v'])
    if fact is None or plant_ms is None or (d.get('plant') or {}).get('site') is None or spike is None:
        # the request has a retake, the import tables have no plant for it, or the plant has no position (F1b)
        chk('engine plant time agrees with plant.clock and the request plant moment', False, 'no plant', code='R2')
        return sc
    chk('engine plant time agrees with plant.clock and the request plant moment',
        fact['plant_ms'] == plant_ms and clock(plant_ms, rp.rounds[r]['buy_end_ms']) == d['plant']['clock'], d['plant']['clock'],
        code='R2')
    eng = rp.con.execute('SELECT player, arrival_ms FROM team_retake_arrivals WHERE round_number = ? AND team = ? '
                         'ORDER BY arrival_order', [r - 1, rp.team]).fetchall()
    rows = []
    for a, (who_eng, t_eng) in zip(arr, eng):
        ps = rp.by_eng.get(who_eng)
        rows.append({'ps': ps, 'who': a['who'], 'eng_label': rp.players[ps]['label'] if ps else None,
                     't_ms': t_eng, 't': '+' + tenths(t_eng - plant_ms), 'fact_t': a['t']})
    chk('engine arrivals agree with retake.arrivals: same players, order and +N.N',
        len(eng) == len(arr) and all(x['eng_label'] == x['who'] and x['t'] == x['fact_t'] for x in rows),
        ', '.join(f"{x['who']}={x['eng_label']} {x['t']}/{x['fact_t']}" for x in rows), code='R3')
    site = d['plant']['site']
    for x in rows:
        f = rp.frame(r, x['ps'], x['t_ms'], after=True)
        x['at'] = f
        c = rp.callout_at(f[1:3]) if f else None
        x['zone_ok'] = bool(f and f[3] and f[0] - x['t_ms'] <= FRESH_MS and c['lane'] == site and c['zone'] == 'defense')
    chk('arrival frame lies in the plant lane defense zone (engine callout zones)', all(x['zone_ok'] for x in rows),
        '; '.join(f"{x['who']}:{rp.callout_at(x['at'][1:3])['lane']}/{rp.callout_at(x['at'][1:3])['zone']}" if x['at'] else x['who'] for x in rows),
        code='R4')
    anchors = [rp.by_eng.get(a) for a in (fact['anchor_players'] or [])]
    chk('engine anchors agree with retake.anchor_players',
        sorted(rp.players[a]['label'] for a in anchors if a) == sorted(rt.get('anchor_players') or [])
        and len(anchors) == rt.get('anchors'), f"{rt.get('anchor_players')}", code='R5')
    if not chk.ok:
        return sc
    # waiting spots, each checked on its own: alive, fresh, strictly before arrival and outside the site
    for x in rows:
        x['wait'] = None
        t = x['t_ms'] - DOORSTEP_MS
        while t >= x['t_ms'] - DOORSTEP_MS - DOORSTEP_MAX_BACK_MS:
            f = rp.fresh(r, x['ps'], t)
            if f and f[0] < x['t_ms']:
                c = rp.callout_at(f[1:3])
                if not (c['lane'] == site and c['zone'] == 'defense'):
                    x['wait'] = f
                    break
            t -= 200
    waits_ok = chk('waiting spot per retaker: own frame before arrival, alive, outside the site', all(x['wait'] for x in rows),
                   ', '.join(f"{x['who']}:{'ok' if x['wait'] else 'none'}" for x in rows), hard=False, code='R6')
    go_ms = max(x['t_ms'] for x in rows) - DOORSTEP_MS
    transit = max(rp.meters(x['wait'][1:3], spike) for x in rows) / RUN_M_S if waits_ok else None
    go_s = (go_ms - plant_ms) / 1000
    spare = SPIKE_S - (go_s + transit + DEFUSE_S) if waits_ok else None
    # R3: the budget is only computed when every waiting spot was sampled; a missing sample is its own outcome
    budget_ok = chk('time budget estimate leaves >= 3 s (straight line, uncontested)', waits_ok and spare >= MIN_SPARE_S,
                    'not computed: waiting position not sampled' if not waits_ok else
                    f"go +{go_s:.1f} s, transit ~{transit:.1f} s, spare {spare:.1f} s", hard=False, code='R7')
    sc.coverage = {'wait': budget_ok}
    sc.anchor_ms = go_ms if budget_ok else rows[0]['t_ms']
    sc.subject = {'arrivals': [rp.players[x['ps']]['eng'] for x in rows], 'plant_round': r}
    deaths = [k for k in rp.replay_kills(r) if k[0] >= plant_ms and rp.ours(k[2]) and pos(*k[5:7])]
    kev = {(k['time_ms'], k['killer'], k['victim']): k['kill_id'] for k in rp.kill_events(r)}

    def kill_src(k, who):
        return {'kind': 'kill', 'kill_id': kev.get((k[0], k[1], k[2])), 't': k[0], 'killer': k[1], 'victim': k[2], 'who': who}
    anchor_info = []
    for a in anchors:
        f = rp.fresh(r, a, plant_ms)
        dk = next((k for k in deaths if k[2] == a), None)
        anchor_info.append({'ps': a, 'at': f, 'death': dk})
        if f:  # R4: the on-site anchor marker, checked against the engine's anchor sample
            sc.el('marker', 'actual', 'us', uv=f[1:3], label=('anchor', a), req=True, actor=rp.players[a]['label'],
                  src={'kind': 'frame', 'ps': a, 't': f[0], 'at': plant_ms, 'lane': site, 'engine': 'anchor',
                       'plant_ms': plant_ms})
            if dk:
                sc.el('death', 'actual', 'us', uv=dk[5:7], label=('dead', (a, dk[0])), req=True,
                      actor=rp.players[a]['label'], src=kill_src(dk, 'victim'))
    sc.el('spike', 'actual', 'them', uv=spike, label=('spike', None), req=True, src={'kind': 'spike', 'site': site})
    for x in rows:
        tr = rp.track(r, x['ps'], plant_ms, x['t_ms'] + 1000)
        sc.el('trail', 'actual', 'us', pts=tr, req=False)
        sc.el('marker', 'actual', 'us', uv=x['at'][1:3], label=('arr', x), req=True, actor=x['who'],
              src={'kind': 'frame', 'ps': x['ps'], 't': x['at'][0], 'after': x['t_ms'], 'lane': site, 'zone': 'defense',
                   'engine': 'arrival'})
        if budget_ok:
            sc.el('ghost', 'fix', 'fix', uv=x['wait'][1:3], label=('wait', x), req=True,
                  src={'kind': 'frame', 'ps': x['ps'], 't': x['wait'][0], 'before': x['t_ms'], 'off_site': site})
    placed = {a['ps'] for a in anchor_info if a['at']}
    for k in deaths:
        if k[2] not in placed and k[2] not in [x['ps'] for x in rows]:
            sc.el('death', 'actual', 'us', uv=k[5:7], req=False, src=kill_src(k, 'victim'))
    if not sc.verify():
        return sc
    sc.callout_near = [spike] + [x['at'][1:3] for x in rows]
    gaps = [(rows[i + 1]['t_ms'] - rows[i]['t_ms']) for i in range(len(rows) - 1)]
    res = d['result']
    res_key = res if res in ('detonate', 'defuse') else ('elim_won' if d['won'] else 'elim_lost') if res == 'elimination' else 'time'
    for lang in TA.LANGS:
        T = L(lang)
        dl = rp.dto_round(r, lang)
        aw, unplaced = [], 0
        for a in anchor_info:
            if not a['at']:  # R6: an anchor without a checked position is counted, not named
                unplaced += 1
                continue
            dkl = next((k for k in dl['kills'] if a['death'] and k['victim'] == rp.players[a['ps']]['label']
                        and k['t'] == rp.dto_time(r, a['death'][0])), None)
            aw.append(T['r_anchor_dead'].format(agent=sc.nm(a['ps'], lang), t=dkl['t'][1:]) if dkl and dkl['t'].startswith('+')
                      else sc.nm(a['ps'], lang))
        who = T['sep'].join(aw)
        if unplaced:
            who = T['r_anchor_more'].format(who=who, k=unplaced) if aw else (
                f'{unplaced} 人当时没有可核对的位置' if lang == 'zh-CN' else f'{unplaced} without a position we can check')
        anchors_txt = T['r_anchors'].format(site=site, n=len(anchors), who=who) if anchors else ''
        arrivals = T['sep'].join(f"{sc.nm(x['who'], lang)} {x['fact_t']}" for x in rows) + (' 秒' if lang == 'zh-CN' else ' s')
        lines = [('actual', T['r_actual'].format(site=site, clock=dl['plant']['clock'], alive=dl['retake']['alive'],
                                                 anchors=anchors_txt, arrivals=arrivals,
                                                 gaps=T['sep'].join(tenths(g) for g in gaps),
                                                 util=T['r_util_yes'] if rt['util_before'] else T['r_util_no'],
                                                 result=T['result'][res_key]))]
        if budget_ok:
            lines.append(('fix', T['r_fix'].format(go=f'{go_s:.1f}', anchor=T['r_fix_anchor'] if anchors else '')))
            lines.append(('budget', T['r_budget'].format(go=f'{go_s:.1f}', transit=f'{transit:.0f}', spare=f'{spare:.0f}')))
            lines.append(('limit', T['r_lim']))
            lines.append(('mode', T['r_mode_fix']))
        else:
            if not waits_ok:  # R3: its own message, never merged into the time verdict
                lines.append(('fix', T['r_fix_nosample'].format(
                    who=T['sep'].join(sc.nm(x['who'], lang) for x in rows if not x['wait']))))
            elif spare > 0:   # R3: below the buffer is not "no time"
                lines.append(('fix', T['r_fix_short'].format(go=f'{go_s:.1f}', spare=tenths(max(100, round(spare * 1000))))))
            else:
                lines.append(('fix', T['r_fix_late'].format(go=f'{go_s:.1f}')))
            lines.append(('limit', T['r_lim']))
            lines.append(('mode', T['r_mode_actual']))
        sc.text[lang] = lines
    sc.check_named()
    # timeline: seconds after the plant
    ev = []
    for a in anchor_info:
        if a['death']:
            ev.append({'t': (a['death'][0] - plant_ms) / 1000, 'lane': 'death', 'role': 'us', 'label': ('tl_dead', a['ps'])})
    for x in rows:
        ev.append({'t': (x['t_ms'] - plant_ms) / 1000, 'lane': 'event', 'role': 'us', 'label': ('tl_in', x['ps'])})
    for k in deaths:
        if k[2] not in anchors:
            ev.append({'t': (k[0] - plant_ms) / 1000, 'lane': 'death', 'role': 'us', 'label': ('tl_dead', k[2])})
    sc.timeline = {'t0': 0.0, 't1': SPIKE_S + 1, 'ticks': list(range(0, 46, 5)), 'tick_fmt': '+{t}',
                   'events': ev, 'zero_label': None,
                   'bars': ([{'from': go_s, 'to': go_s + transit, 'role': 'fix', 'hatch': True, 'label': 'r_t_transit'},
                             {'from': go_s + transit, 'to': go_s + transit + DEFUSE_S, 'role': 'fix', 'label': 'r_t_defuse'}]
                            if budget_ok else []),
                   'marks': ([{'t': go_s, 'role': 'fix', 'label': ('r_t_go', {'go': f'{go_s:.1f}'})}] if budget_ok else [])
                   + [{'t': SPIKE_S, 'role': 'muted', 'label': ('r_t_end', {})}],
                   'band': None}
    sc.labels = {'spike': lambda lang, x: L(lang)['r_l_spike'],
                 'arr': lambda lang, x: L(lang)['r_l_arr'].format(agent=rp.name(x['who'], lang), t=x['fact_t'][1:]),
                 'wait': lambda lang, x: L(lang)['r_l_wait'].format(agent=rp.name(x['who'], lang)),
                 'anchor': lambda lang, ps: L(lang)['r_l_anchor'].format(agent=rp.name(ps, lang), site=site),
                 'dead': lambda lang, x: L(lang)['r_l_dead'].format(agent=rp.name(x[0], lang), t=rp.dto_time(r, x[1])),
                 'agent': lambda lang, ps: rp.name(ps, lang),
                 'tl_dead': lambda lang, ps: L(lang)['tl_dead'].format(agent=rp.name(ps, lang)),
                 'tl_in': lambda lang, ps: L(lang)['tl_in'].format(agent=rp.name(ps, lang))}
    return sc


# ---- execute utility -------------------------------------------------------------------------------------
def exec_util(rp, r):
    sc = Scene(rp, 'exec', r)
    chk = sc.chk
    d = rp.dto_round(r)
    ex = d.get('exec') or {}
    e = ex.get('entry') or {}
    kinds = set(ex.get('kinds') or [])
    missing = [k for k, ok in (('smoke', 'smoke' in kinds), ('flash', bool(kinds & {'flash', 'stun'}))) if not ok]
    sc.replay_fact = 'exec.kinds'
    if not chk('our execute missing smoke or flash/stun, with an entrant', ex.get('team') == 'us' and missing and e.get('who'),
               f'kinds={sorted(kinds)} missing={missing}', code='E1'):
        return sc
    f = rp.fact_row('team_exec_facts', r)
    t_exec, t_entry = f['exec_ms'], f['entry_ms']
    buy_end = rp.rounds[r]['buy_end_ms']
    chk('engine execute time agrees with exec.clock', clock(t_exec, buy_end) == ex['clock'], ex['clock'], code='E2')
    ent = rp.by_eng.get(f['entry_first'])
    chk('engine entrant and entry time agree with exec.entry (who, clock)',
        ent is not None and rp.players[ent]['label'] == e['who'] and clock(t_entry, buy_end) == e['clock'],
        f"{f['entry_first']} {clock(t_entry, buy_end)} vs {e['who']} {e['clock']}", code='E3')
    util = [u for u in rp.utility(r, t_exec + UTIL_WINDOW_MS[0], t_exec + UTIL_WINDOW_MS[1])
            if rp.ours(u['player_state']) and u['lane'] == ex['site']]
    seen = {u['kind'] for u in util if u['kind'] in UTIL_KINDS}
    chk('replay utility kinds in the execute lane (-8 s..+10 s) equal exec.kinds', seen == kinds,
        f'replay {sorted(seen)} vs fact {sorted(kinds)}', code='E4')
    # the entrant's frame: of the two replay frames around the entry (one step before, one step after), the one
    # nearest the engine's own entry sample; a dash or teleport between them leaves the earlier frame at the start
    ent_f, ent_key = None, 'at'
    if ent:
        mv = rp.con.execute('SELECT pos_x, pos_y FROM player_movement WHERE player_state = ? AND time_ms = ? LIMIT 1',
                            [ent, t_entry]).fetchone()
        mv = mv and pos(*mv)  # a movement row without a position is no sample
        around = [(fr, key) for fr, key in ((rp.fresh(r, ent, t_entry), 'at'), (rp.frame(r, ent, t_entry, after=True), 'after'))
                  if fr and fr[3] and abs(fr[0] - t_entry) <= FRESH_MS]
        if around:
            ent_f, ent_key = min(around, key=lambda z: rp.meters(z[0][1:3], rp.to_uv(*mv)) if mv else 0)
    if not chk('entrant alive and sampled at the entry (frame nearest the engine entry sample, one step either side)',
               ent_f is not None, '' if ent_f is None else f'{ent_key} {abs(ent_f[0] - t_entry)} ms', code='E5') or not chk.ok:
        return sc
    # R4: candidate effects; each is drawn only if verify() ties it to one checked tactic_utility event
    drawn_util = [u for u in util if u['kind'] in UTIL_KINDS and pos(u['u'], u['v'])]
    util_src = {'kind': 'util', 'site': ex['site'], 'kinds': UTIL_KINDS, 't0': t_exec + UTIL_WINDOW_MS[0],
                't1': t_exec + UTIL_WINDOW_MS[1], 'end_ms': rp.rounds[r]['end_ms']}
    # D4: the first relevant enemy kill, verified on kill_events and replay_kills independently
    end_ms = rp.rounds[r]['end_ms']
    cand = []
    for k in rp.kill_events(r):
        if not (k['victim_team'] == rp.team and k['killer'] is not None and k['killer_team'] != rp.team):
            continue
        if k['post_round'] or k['time_ms'] >= end_ms or not (t_entry <= k['time_ms'] <= t_entry + EXEC_KILL_WINDOW_MS):
            continue
        rk = [x for x in rp.replay_kills(r) if x[0] == k['time_ms'] and x[1] == k['killer'] and x[2] == k['victim']]
        if len(rk) != 1 or not (pos(*rk[0][3:5]) and pos(*rk[0][5:7])):
            continue
        lane = rp.callout_at(rk[0][5:7])['lane']
        if k['victim'] == ent or lane == ex['site']:
            cand.append((k, rk[0], lane))
    rel = cand[0] if cand else None
    chk('relevant enemy kill (enemy killer, before round end, entry..+5 s, entrant or on the lane)', rel is not None,
        'none' if rel is None else f"kill {rel[0]['kill_id']} victim={'entrant' if rel[0]['victim'] == ent else 'lane ' + str(rel[2])}",
        hard=False, code='E6')
    roster_smoke = [ps for ps in rp.players if rp.ours(ps) and rp.players[ps]['agent'] in rp.smoke_agents]
    radius = None
    if 'smoke' in missing and rel and roster_smoke:
        own = [x[0] for x in rp.con.execute("SELECT radius_m, player_state FROM replay_utility WHERE kind = 'smoke' AND radius_m IS NOT NULL").fetchall()
               if rp.ours(x[1])]
        ref_r = [rp.smoke_class_r.get(rp.players[ps]['agent']) for ps in roster_smoke]
        ref_r = [x for x in ref_r if x]
        radius = statistics.median(own) if own else (statistics.median(ref_r) if ref_r else None)
    ring = radius is not None
    sc.coverage = {'ring': ring, 'star': 'flash' in missing, 'band': True}
    sc.anchor_ms = t_entry
    sc.subject = {'exec_round': r, 'kill_id': rel[0]['kill_id'] if rel else None}
    ent_path = rp.track(r, ent, t_entry - 5000, t_entry + 1000)
    for ps in rp.players:
        fr = rp.fresh(r, ps, t_entry)
        if not fr or ps == ent:
            continue
        sc.el('marker', 'actual', 'us' if rp.ours(ps) else 'them', uv=fr[1:3],
              label=('agent', ps) if rp.ours(ps) else None, req=False,
              src={'kind': 'frame', 'ps': ps, 't': fr[0], 'at': t_entry})
    for u in drawn_util:
        sc.el('util', 'actual', 'util', uv=(u['u'], u['v']), label=('kind', u['kind']), req=False,
              src=dict(util_src, seq=u['util_seq']), key=u['util_seq'])
    sc.el('trail', 'actual', 'us', pts=ent_path, req=False)
    ent_src = {'kind': 'frame', 'ps': ent, 't': ent_f[0], ent_key: t_entry, 'engine': 'entry', 'entry_ms': t_entry,
               'entry_lane': ex['site']}
    sc.el('marker', 'actual', 'us', uv=ent_f[1:3], label=('entrant', ent), req=True, actor=e['who'], src=ent_src)
    if 'flash' in missing:  # a timing marker next to the entrant: its position is the entrant's own sample
        sc.el('star', 'fix', 'fix', uv=ent_f[1:3], label=('star', None), req=True,
              src={'kind': 'frame', 'ps': ent, 't': ent_f[0], ent_key: t_entry})
    if rel:
        ks = {'kind': 'kill', 'kill_id': rel[0]['kill_id'], 't': rel[0]['time_ms'], 'killer': rel[0]['killer'],
              'victim': rel[0]['victim']}
        sc.el('marker', 'actual', 'them', uv=rel[1][3:5], label=('killer', rel[0]['killer']), req=True,
              actor=rp.players[rel[0]['killer']]['label'], src=dict(ks, who='killer'))
        sc.el('death', 'actual', 'us', uv=rel[1][5:7], label=('dead', rel[0]['victim']), req=True,
              actor=rp.players[rel[0]['victim']]['label'], src=dict(ks, who='victim'))
    if ring:
        sc.el('ring', 'fix', 'fix', uv=rel[1][3:5], r_m=radius, label=('ring', None), req=True, src=dict(ks, who='killer'))
    if not sc.verify():
        return sc
    checked_util = {e2['key'] for e2 in sc.elements if e2['type'] == 'util'}  # R4: only effects tied to an event
    drawn_util = [u for u in drawn_util if u['util_seq'] in checked_util]
    sc.callout_near = [ent_f[1:3]] + ([rel[1][3:5]] if rel else [])
    for lang in TA.LANGS:
        T = L(lang)
        ex_l = rp.dto_round(r, lang)['exec']
        have = T['sep'].join(T['kind'][k] for k in sorted(kinds))  # kinds: named because the kind check passed
        miss = T['e_miss']['both' if len(missing) == 2 else missing[0]]
        kinds_txt = T['e_kinds'].format(have=have, missing=miss) if kinds else T['e_none']
        died = T['e_died'].format(d=e['died_s']) if e.get('died_s') is not None else ''
        lines = [('actual', T['e_actual'].format(clock=ex_l['clock'], site=ex_l['site'], kinds=kinds_txt,
                                                 entrant=sc.nm(ent, lang), eclock=ex_l['entry']['clock'], died=died))]
        fix = []
        if 'smoke' in missing:  # R6: roster-only advice is role-based, it names nobody
            fix.append(T['e_fix_smoke_ring'] if ring else T['e_fix_smoke_plain'] if roster_smoke else T['e_fix_no_smoke'])
        if 'flash' in missing:
            fix.append(T['e_fix_flash'])
        lines.append(('fix', ' '.join(fix) if lang == 'en' else ''.join(fix)))
        lines.append(('limit', T['e_lim_ring'] if ring else T['e_lim_timing']))
        items = [T['e_mode_ring']] * ring + [T['e_mode_star']] * ('flash' in missing) + [T['e_mode_band']]
        lines.append(('mode', T['e_mode'].format(items=T['sep'].join(items))))
        sc.text[lang] = lines
    sc.check_named()
    ev = [{'t': (u['t'] - t_entry) / 1000, 'lane': 'event', 'role': 'util', 'label': ('kind', u['kind'])}
          for u in drawn_util if -10 <= (u['t'] - t_entry) / 1000 <= 6]
    for k in rp.kill_events(r):
        if k['victim_team'] == rp.team and t_entry - 10000 <= k['time_ms'] <= t_entry + 6000 and not k['post_round']:
            ev.append({'t': (k['time_ms'] - t_entry) / 1000, 'lane': 'death', 'role': 'us', 'label': ('tl_dead', k['victim'])})
    sc.timeline = {'t0': -10.0, 't1': 6.0, 'ticks': list(range(-10, 7, 2)), 'tick_fmt': '{t:+d}',
                   'events': ev, 'bars': [], 'marks': [{'t': 0.0, 'role': 'us', 'label': ('e_t_entry', {})}]
                   + ([{'t': 0.0, 'role': 'fix', 'star': True, 'label': None}] if 'flash' in missing else []),
                   'band': {'from': -3.0, 'to': 0.0, 'role': 'fix', 'label': 'e_t_band'}}
    sc.labels = {'entrant': lambda lang, ps: L(lang)['e_l_entrant'].format(agent=rp.name(ps, lang)),
                 'killer': lambda lang, ps: L(lang)['e_l_killer'].format(agent=rp.name(ps, lang)),
                 'ring': lambda lang, x: L(lang)['e_l_ring'], 'star': lambda lang, x: L(lang)['e_l_star'],
                 'dead': lambda lang, ps: L(lang)['e_l_dead'].format(agent=rp.name(ps, lang)),
                 'kind': lambda lang, k: L(lang)['kind'][k], 'agent': lambda lang, ps: rp.name(ps, lang),
                 'tl_dead': lambda lang, ps: L(lang)['tl_dead'].format(agent=rp.name(ps, lang))}
    return sc


KINDS = {'trade': trade, 'retake': retake, 'exec': exec_util}


# ---- layout and SVG ----------------------------------------------------------------------------------------
FONT = "PingFang SC, 'Helvetica Neue', Helvetica, Arial, sans-serif"


def tw(s, size, bold=False):
    """Estimated advance width in px (PingFang SC / Helvetica metrics); verified in Chrome by layout_audit.py."""
    w = 0.0
    for ch in s:
        o = ord(ch)
        if o >= 0x2E80 or ch in '“”‘’…':
            w += 1.0
        elif ch in 'il.,:;|!\'`·':
            w += 0.30
        elif ch == ' ':
            w += 0.30
        elif ch in 'mwMW@':
            w += 0.88
        elif ch.isupper():
            w += 0.68
        elif ch.isdigit():
            w += 0.60
        elif ch in '+-–/()[]?':
            w += 0.42
        else:
            w += 0.56
    return w * size * (1.07 if bold else 1.0)


CLOSE = set('，。、；：！？）」』”’%,.;:!?)')
OPEN = set('（「『“‘(')


def wrap(s, width, size, bold=False):
    """Greedy wrap: CJK may break between any two characters, latin text at spaces; a closing mark never starts
    a line and an opening mark never ends one (the character before it moves down with it)."""
    lines, cur = [], []
    tokens = []
    buf = ''
    for ch in s:
        if ord(ch) >= 0x2E80:
            if buf:
                tokens.append(buf)
                buf = ''
            tokens.append(ch)
        elif ch == ' ':
            buf += ch
            tokens.append(buf)
            buf = ''
        else:
            buf += ch
    if buf:
        tokens.append(buf)
    for t in tokens:
        if cur and tw(''.join(cur) + t, size, bold) > width:
            carry = []
            if t[:1] in CLOSE:
                while len(cur) > 1 and cur[-1][:1] in CLOSE:
                    carry.insert(0, cur.pop())
                if len(cur) > 1:
                    carry.insert(0, cur.pop())
            while len(cur) > 1 and cur[-1][-1:] in OPEN:
                carry.insert(0, cur.pop())
            lines.append(''.join(cur).rstrip())
            cur = carry + [t]
            cur[0] = cur[0].lstrip()
        else:
            cur.append(t)
    if ''.join(cur).strip():
        lines.append(''.join(cur).rstrip())
    return lines


def esc(s):
    return str(s).replace('&', '&amp;').replace('<', '&lt;').replace('>', '&gt;').replace('"', '&quot;')


class Box:
    __slots__ = ('x0', 'y0', 'x1', 'y1')

    def __init__(self, x0, y0, x1, y1):
        self.x0, self.y0, self.x1, self.y1 = x0, y0, x1, y1

    def hits(self, o, pad=2.0):
        return self.x0 < o.x1 + pad and o.x0 < self.x1 + pad and self.y0 < o.y1 + pad and o.y0 < self.y1 + pad

    def inside(self, o, inset=1.0):
        return self.x0 >= o.x0 + inset and self.y0 >= o.y0 + inset and self.x1 <= o.x1 - inset and self.y1 <= o.y1 - inset


def crop_for(scene, rp, min_size=0.16, margin=0.14):
    """Square crop (map units) holding every required element in full, plus a margin on each side."""
    pts = []
    for e in scene.elements:
        if not e['req']:
            continue
        if e['uv'] is not None:
            rad = rp.m_to_u(e['r_m']) if e['r_m'] else 0.0
            pts += [(e['uv'][0] - rad, e['uv'][1] - rad), (e['uv'][0] + rad, e['uv'][1] + rad)]
        if e['pts']:
            pts += e['pts']
    us, vs = [p[0] for p in pts], [p[1] for p in pts]
    span = max(max(us) - min(us), max(vs) - min(vs), min_size)
    size = span * (1 + 2 * margin)
    cx, cy = (min(us) + max(us)) / 2, (min(vs) + max(vs)) / 2
    return cx - size / 2, cy - size / 2, cx + size / 2, cy + size / 2


def overlay_of(scene, e):
    """The coverage key (3.5) a drawn correction element stands for, or None."""
    if e['layer'] != 'fix':
        return None
    return {'ghost': 'wait' if scene.kind == 'retake' else 'ghost', 'ring': 'ring', 'star': 'star'}.get(e['type'])


def render(scene, lang, theme, width, embed=True, state='fix'):
    """SVG text plus the layout report {keyed, dropped_optional}.

    state 'fix' is the default view (actual layer + dashed correction layer, all header lines); 'actual' keeps
    only the actual layer and the header's actual line (3.7 toggle). R6: required actors carry data-actor,
    correction overlays data-overlay, and the root lists what this state must contain (data-need-actors,
    data-need-overlays) so layout_audit checks presence before bounds."""
    assert state in ('fix', 'actual')
    rp, T, C = scene.rp, L(lang), THEMES[theme]
    mobile = width < 500
    fs_title, fs_body, fs_label, fs_small = (15, 12.5, 11.5, 10.5) if mobile else (19, 14.5, 13, 12)
    pad = 12 if mobile else 16
    out_w = width
    # header
    head = []
    y = pad + fs_title
    for ln in wrap(T['title'].format(name=T['name'][scene.kind], mid=rp.mid, team=rp.team, r=scene.r),
                   out_w - 2 * pad, fs_title, True):
        head.append(f'<text data-req="1" x="{pad}" y="{y:.1f}" font-size="{fs_title}" font-weight="700" fill="{C["text"]}">{esc(ln)}</text>')
        y += fs_title * 1.45
    y += 4
    prefix = {'actual': T['p_actual'], 'fix': T['p_fix'], 'budget': T['p_budget'], 'limit': T['p_limit'], 'mode': ''}
    color = {'actual': C['sub'], 'fix': C['fix'], 'budget': C['fix'], 'limit': C['muted'], 'mode': C['fix']}
    for role, s in scene.text[lang]:
        if state == 'actual' and role != 'actual':
            continue
        for ln in wrap(prefix[role] + s, out_w - 2 * pad, fs_body, role == 'mode'):
            weight = ' font-weight="600"' if role in ('mode',) else ''
            head.append(f'<text data-req="1" x="{pad}" y="{y:.1f}" font-size="{fs_body}" fill="{color[role]}"{weight}>{esc(ln)}</text>')
            y += fs_body * 1.45
        y += 3
    head_h = y + pad / 2
    # map
    x0, y0, x1, y1 = crop_for(scene, rp)
    mw = out_w
    scale = mw / (x1 - x0)

    def P(uv):
        return ((uv[0] - x0) * scale, (uv[1] - y0) * scale)
    frame = Box(0, 0, mw, mw)
    inner = Box(2, 2, mw - 2, mw - 2)
    items, obstacles, labels, keyed, dropped = [], [], [], [], []
    r_mark = 6 if mobile else 8
    for e in scene.elements:  # trails first (optional), shortened to the part inside the frame, from the end back
        if e['type'] != 'trail' or not e['pts'] or len(e['pts']) < 2:
            continue
        pts = [P(p) for p in e['pts']]
        keep = []
        for p in reversed(pts):
            if not (inner.x0 + 1 <= p[0] <= inner.x1 - 1 and inner.y0 + 1 <= p[1] <= inner.y1 - 1):
                break
            keep.append(p)
        keep.reverse()
        if len(keep) >= 2:
            col = C['path'] if e['role'] == 'path' else C[e['role']]
            op = 0.55 if e['role'] == 'path' else 0.9
            d = ' '.join(('M' if i == 0 else 'L') + f'{x:.1f},{y:.1f}' for i, (x, y) in enumerate(keep))
            items.append(f'<path data-req="0" d="{d}" fill="none" stroke="{col}" stroke-width="{2 if e["role"] == "path" else 3}"'
                         f' opacity="{op}" stroke-linecap="round" stroke-linejoin="round"/>')
    marks = []
    for e in scene.elements:
        if e['type'] == 'trail' or (state == 'actual' and e['layer'] == 'fix'):
            continue
        x, y = P(e['uv'])
        req = '1' if e['req'] else '0'
        ov = overlay_of(scene, e)
        tag = (f' data-actor="{esc(e["actor"])}"' if e['actor'] and e['req'] else '') + (f' data-overlay="{ov}"' if ov else '')
        if not e['req'] and not (inner.x0 + r_mark + 2 <= x <= inner.x1 - r_mark - 2 and inner.y0 + r_mark + 2 <= y <= inner.y1 - r_mark - 2):
            dropped.append(e['type'])
            continue
        if e['type'] == 'ring':
            rr = rp.m_to_u(e['r_m']) * scale
            items.append(f'<circle data-req="{req}"{tag} cx="{x:.1f}" cy="{y:.1f}" r="{rr:.1f}" fill="{C["fix"]}" fill-opacity="0.16"'
                         f' stroke="{C["fix"]}" stroke-width="2.5" stroke-dasharray="6 5"/>')
            obstacles.append(Box(x - 3, y - 3, x + 3, y + 3))
            marks.append((e, x, y - rr, 4))
            continue
        if e['type'] == 'ghost':
            items.append(f'<circle data-req="{req}"{tag} cx="{x:.1f}" cy="{y:.1f}" r="{r_mark + 3}" fill="{C["fix"]}" fill-opacity="0.22"'
                         f' stroke="{C["fix"]}" stroke-width="2.5" stroke-dasharray="5 4"/>')
            rr = r_mark + 4
        elif e['type'] == 'star':
            sx, sy = x + r_mark + 8, y - r_mark - 8
            items.append(star(sx, sy, 9 if mobile else 11, C['fix'], C['outline'], req).replace('<polygon ', f'<polygon{tag} ', 1))
            obstacles.append(Box(sx - 12, sy - 12, sx + 12, sy + 12))
            marks.append((e, sx, sy, 12))
            continue
        elif e['type'] == 'spike':
            items.append(f'<rect data-req="{req}" x="{x - 6:.1f}" y="{y - 6:.1f}" width="12" height="12" transform="rotate(45 {x:.1f} {y:.1f})"'
                         f' fill="{C["them"]}" stroke="{C["outline"]}" stroke-width="2"/>')
            rr = 9
        elif e['type'] == 'util':
            items.append(f'<circle data-req="{req}" cx="{x:.1f}" cy="{y:.1f}" r="4.5" fill="{C["util"]}" stroke="{C["outline"]}" stroke-width="1.5"/>')
            rr = 5
        elif e['type'] == 'death':
            col = C[e['role']]
            items.append(f'<circle data-req="{req}"{tag} cx="{x:.1f}" cy="{y:.1f}" r="{r_mark}" fill="{col}" stroke="{C["outline"]}" stroke-width="2"/>'
                         f'<path data-req="{req}" d="M{x - 5:.1f},{y - 5:.1f}L{x + 5:.1f},{y + 5:.1f}M{x + 5:.1f},{y - 5:.1f}L{x - 5:.1f},{y + 5:.1f}"'
                         f' stroke="{C["outline"]}" stroke-width="2.5"/>')
            rr = r_mark + 1
        else:
            col = C[e['role']]
            items.append(f'<circle data-req="{req}"{tag} cx="{x:.1f}" cy="{y:.1f}" r="{r_mark}" fill="{col}" stroke="{C["outline"]}" stroke-width="2"/>')
            rr = r_mark + 1
        obstacles.append(Box(x - rr, y - rr, x + rr, y + rr))
        marks.append((e, x, y, rr))
    # labels: required first, then optional, each placed after the crop is fixed
    order = sorted([m for m in marks if m[0]['label']], key=lambda m: (not m[0]['label_req'], m[0]['type'] == 'util'))
    placed = []
    for e, x, y, rr in order:
        kind, arg = e['label']
        text = scene.labels[kind](lang, arg)
        w, h = tw(text, fs_label, True) + 4, fs_label * 1.42 + 3  # painted box incl. the 3 px outline
        others = [(mx, my) for m2, mx, my, _ in marks if m2 is not e]
        spot = place_label(x, y, rr, w, h, inner, obstacles, placed, others)
        col = C['fix'] if e['layer'] == 'fix' else (C['text'] if e['type'] != 'util' else C['sub'])
        if spot:
            bx, by, leader = spot
            b = Box(bx, by, bx + w, by + h)
            placed.append(b)
            if leader:
                lx, ly = clamp_to_box(x, y, b)
                items.append(f'<line data-req="{1 if e["label_req"] else 0}" x1="{x:.1f}" y1="{y:.1f}" x2="{lx:.1f}" y2="{ly:.1f}" stroke="{col}"'
                             f' stroke-width="1.2" opacity="0.8"/>')
            labels.append(text_el(bx + 2, by + 1.5 + fs_label * 1.06, text, fs_label, col, C['outline'], e['label_req'], 600))
        elif e['label_req']:
            n = len(keyed) + 1
            bspot = place_label(x, y, rr, 15, 15, inner, obstacles, placed, others) or (x + rr, y - rr - 15, False)
            bx, by, _ = bspot
            placed.append(Box(bx, by, bx + 15, by + 15))
            labels.append(f'<circle data-req="1" data-badge="{n}" cx="{bx + 7.5:.1f}" cy="{by + 7.5:.1f}" r="7.5" fill="{col}"/>'
                          + text_el(bx + 7.5, by + 11.5, str(n), 10.5, C['bg'], col, True, 700, anchor='middle', stroke=0)
                          .replace('<text ', f'<text data-badge="{n}" ', 1))
            keyed.append((n, text, col))
        else:
            dropped.append(text)
    # callout names: optional context, only where they fit
    near = getattr(scene, 'callout_near', [])
    for c in rp.callouts:
        if not any(abs(c['u'] - u) < (x1 - x0) * 0.45 and abs(c['v'] - v) < (x1 - x0) * 0.45 for u, v in near):
            continue
        x, y = P((c['u'], c['v']))
        text = c['zh'] if lang == 'zh-CN' else c['en']
        w, h = tw(text, fs_small) + 4, fs_small * 1.42 + 3
        b = Box(x - w / 2, y - h / 2, x + w / 2, y + h / 2)
        if b.inside(inner) and not any(b.hits(o, 3) for o in obstacles + placed):
            placed.append(b)
            labels.insert(0, text_el(x, y - h / 2 + 1.5 + fs_small * 1.06, text, fs_small, C['muted'], C['outline'], False, 400, anchor='middle'))
    # legend + key under the map
    # legend: only what this picture actually draws
    has = {(m[0]['type'], m[0]['role']) for m in marks}
    leg_items = [('dot', C['us'], T['legend_us'])]
    leg_items += [('dot', C['them'], T['legend_them'])] * any(r == 'them' for t, r in has if t == 'marker')
    leg_items += [('dead', C['us'], T['legend_dead'])] * any(t == 'death' for t, r in has)
    leg_items += [('ghost', C['fix'], T['legend_fix'])] * any(t in ('ghost', 'ring') for t, r in has)
    leg_items += [('star', C['fix'], T['legend_star'])] * any(t == 'star' for t, r in has)
    leg_items += [('util', C['util'], T['legend_util'])] * any(t == 'util' for t, r in has)
    leg_items += [('line', C['us'], T['legend_trail'])] * any('<path data-req="0"' in it for it in items)
    leg, ly = [], 10.0
    lx = pad
    row_h = fs_small * 1.7
    for kind, col, text in leg_items:
        w = 18 + tw(text, fs_small) + 14
        if lx + w > out_w - pad:
            lx, ly = pad, ly + row_h
        leg.append(legend_symbol(kind, lx + 7, ly + fs_small * 0.55, col, C['outline']))
        leg.append(text_el(lx + 18, ly + fs_small * 0.95, text, fs_small, C['sub'], C['bg'], True, 400, stroke=0))
        lx += w
    ly += row_h
    for n, text, col in keyed:
        for i, ln in enumerate(wrap(f'{n}  {text}', out_w - 2 * pad, fs_small)):
            leg.append(text_el(pad, ly + fs_small, ln, fs_small, col, C['bg'], True, 600, stroke=0))
            ly += fs_small * 1.4
    leg_h = ly + 4
    # timeline lane
    tl_svg, tl_h = timeline_svg(scene, lang, C, out_w, pad, fs_small, state) if scene.timeline else ('', 0)
    H = head_h + mw + leg_h + tl_h + pad / 2
    need_a, need_o = scene.needs(state)
    map_png = (f'data:image/png;base64,{base64.b64encode(rp.png.read_bytes()).decode()}' if embed else rp.png.as_uri())
    filt = f' style="filter:{C["map_filter"]}"' if C['map_filter'] else ''
    svg = [f'<svg xmlns="http://www.w3.org/2000/svg" width="{out_w}" height="{H:.0f}" viewBox="0 0 {out_w} {H:.0f}"'
           f' font-family="{FONT}" data-kind="{scene.kind}" data-mode="{scene.mode}" data-state="{state}"'
           f' data-need-actors="{esc(json.dumps(need_a, ensure_ascii=False))}" data-need-overlays="{esc(json.dumps(need_o))}">',
           f'<rect width="100%" height="100%" fill="{C["bg"]}"/>',
           f'<g data-sec="head" data-w="{out_w}" data-h="{head_h:.1f}">{"".join(head)}</g>',
           f'<g data-sec="map" transform="translate(0,{head_h:.1f})" data-w="{mw}" data-h="{mw}">',
           f'<svg width="{mw}" height="{mw}" overflow="hidden">',
           f'<image href="{map_png}" x="{-x0 * scale:.1f}" y="{-y0 * scale:.1f}" width="{scale:.1f}" height="{scale:.1f}"'
           f' opacity="{C["map_opacity"]}"{filt}/>', *items, *labels, '</svg>',
           f'<rect data-frame="1" x="0" y="0" width="{mw}" height="{mw}" fill="none" stroke="{C["grid"]}"/></g>',
           f'<g data-sec="legend" transform="translate(0,{head_h + mw:.1f})" data-w="{out_w}" data-h="{leg_h:.1f}">{"".join(leg)}</g>',
           f'<g data-sec="time" transform="translate(0,{head_h + mw + leg_h:.1f})" data-w="{out_w}" data-h="{tl_h:.1f}">{tl_svg}</g>'
           if tl_svg else '', '</svg>']
    return '\n'.join(svg), {'keyed': len(keyed), 'dropped_optional': len(dropped)}


def text_el(x, y, s, size, fill, outline, req, weight, anchor='start', stroke=3):
    st = f' stroke="{outline}" stroke-width="{stroke}" paint-order="stroke" stroke-linejoin="round"' if stroke else ''
    return (f'<text data-req="{1 if req else 0}" x="{x:.1f}" y="{y:.1f}" font-size="{size}" font-weight="{weight}"'
            f' text-anchor="{anchor}" fill="{fill}"{st}>{esc(s)}</text>')


def star(x, y, r, col, outline, req):
    pts = []
    for i in range(10):
        a = -math.pi / 2 + i * math.pi / 5
        rad = r if i % 2 == 0 else r * 0.45
        pts.append(f'{x + rad * math.cos(a):.1f},{y + rad * math.sin(a):.1f}')
    return f'<polygon data-req="{req}" points="{" ".join(pts)}" fill="{col}" stroke="{outline}" stroke-width="1.5"/>'


def legend_symbol(kind, x, y, col, outline):
    if kind == 'dot':
        return f'<circle cx="{x}" cy="{y:.1f}" r="5.5" fill="{col}" stroke="{outline}" stroke-width="1.5"/>'
    if kind == 'dead':
        return (f'<circle cx="{x}" cy="{y:.1f}" r="5.5" fill="{col}"/><path d="M{x - 3.5},{y - 3.5:.1f}L{x + 3.5},{y + 3.5:.1f}'
                f'M{x + 3.5},{y - 3.5:.1f}L{x - 3.5},{y + 3.5:.1f}" stroke="{outline}" stroke-width="2"/>')
    if kind == 'star':
        return star(x, y, 6.5, col, outline, '0')
    if kind == 'util':
        return f'<circle cx="{x}" cy="{y:.1f}" r="4.5" fill="{col}" stroke="{outline}" stroke-width="1.5"/>'
    if kind == 'ghost':
        return f'<circle cx="{x}" cy="{y:.1f}" r="5.5" fill="{col}" fill-opacity="0.2" stroke="{col}" stroke-width="2" stroke-dasharray="3 2"/>'
    return f'<line x1="{x - 7}" y1="{y:.1f}" x2="{x + 7}" y2="{y:.1f}" stroke="{col}" stroke-width="3"/>'


def box_dist(px, py, b):
    return math.hypot(max(b.x0 - px, 0, px - b.x1), max(b.y0 - py, 0, py - b.y1))


def place_label(x, y, rr, w, h, inner, obstacles, placed, others=()):
    """First free spot: 8 directions next to the marker, then two outer rings with a leader line. A spot is
    refused when another marker is nearer to the label than its own marker (the label would read as theirs)."""
    dirs = [(1, -1), (1, 1), (-1, -1), (-1, 1), (0, -1), (0, 1), (1, 0), (-1, 0)]
    for ring, gap in enumerate((3, 22, 44)):
        for dx, dy in dirs:
            d = rr + gap
            cx, cy = x + dx * d, y + dy * d
            bx = cx if dx > 0 else cx - w if dx < 0 else cx - w / 2
            by = cy - h if dy < 0 else cy if dy > 0 else cy - h / 2
            b = Box(bx, by, bx + w, by + h)
            if b.inside(inner) and not any(b.hits(o) for o in obstacles) and not any(b.hits(o) for o in placed):
                own = box_dist(x, y, b)
                if ring == 0 and any(box_dist(ox, oy, b) < own + 4 for ox, oy in others):
                    continue
                return bx, by, ring > 0
    return None


def clamp_to_box(x, y, b):
    return min(max(x, b.x0), b.x1), min(max(y, b.y0), b.y1)


def timeline_svg(scene, lang, C, out_w, pad, fs, state='fix'):
    T, tl = L(lang), scene.timeline
    if state == 'actual':  # the actual state keeps facts only: no band, budget bars or correction marks
        tl = dict(tl, band=None, bars=[], marks=[m for m in tl['marks'] if m['role'] != 'fix'])
    x0, x1 = pad + 4, out_w - pad - 4

    def X(t):
        return x0 + (t - tl['t0']) / (tl['t1'] - tl['t0']) * (x1 - x0)
    parts, boxes = [], []
    top = 6.0
    # row 1: band and bar labels; row 2: bars and band; row 3: events; row 4: deaths; row 5: axis; label rows below
    y_band_label = top + fs
    y_bar = y_band_label + 6
    bar_h = 14
    y_ev = y_bar + bar_h + 12
    y_death = y_ev + 18
    y_axis = y_death + 14
    if tl.get('band'):
        bd = tl['band']
        parts.append(f'<rect data-req="1" data-overlay="band" x="{X(bd["from"]):.1f}" y="{y_bar:.1f}" width="{X(bd["to"]) - X(bd["from"]):.1f}"'
                     f' height="{y_axis - y_bar:.1f}" fill="{C["fix"]}" fill-opacity="0.18"/>')
        lab = T[bd['label']]
        w = tw(lab, fs)
        bx = min(max(X((bd['from'] + bd['to']) / 2) - w / 2, x0), x1 - w)
        parts.append(text_el(bx, y_band_label, lab, fs, C['fix'], C['bg'], True, 600, stroke=0))
        boxes.append(Box(bx, y_band_label - fs, bx + w, y_band_label + 2))
    for b in tl['bars']:
        hatch = ' stroke-dasharray="4 3"' if b.get('hatch') else ''
        fill_op = 0.15 if b.get('hatch') else 0.45
        parts.append(f'<rect data-req="1" x="{X(b["from"]):.1f}" y="{y_bar:.1f}" width="{max(1.0, X(b["to"]) - X(b["from"])):.1f}"'
                     f' height="{bar_h}" fill="{C["fix"]}" fill-opacity="{fill_op}" stroke="{C["fix"]}" stroke-width="1.5"{hatch}/>')
        lab = T[b['label']]
        w = tw(lab, fs)
        bx = X((b['from'] + b['to']) / 2) - w / 2
        bx = min(max(bx, x0), x1 - w)
        bb = Box(bx, y_band_label - fs, bx + w, y_band_label + 2)
        if not any(bb.hits(o) for o in boxes):
            parts.append(text_el(bx, y_band_label, lab, fs, C['fix'], C['bg'], True, 600, stroke=0))
            boxes.append(bb)
    parts.append(f'<line x1="{x0:.1f}" y1="{y_axis:.1f}" x2="{x1:.1f}" y2="{y_axis:.1f}" stroke="{C["muted"]}"/>')
    for t in tl['ticks']:
        s = tl['tick_fmt'].format(t=t)
        parts.append(f'<line x1="{X(t):.1f}" y1="{y_axis:.1f}" x2="{X(t):.1f}" y2="{y_axis + 4:.1f}" stroke="{C["muted"]}"/>')
        parts.append(text_el(X(t), y_axis + 4 + fs, s, fs - 1, C['muted'], C['bg'], False, 400, anchor='middle', stroke=0))
    for m in tl['marks']:
        col = C[m['role']]
        if m.get('star'):
            parts.append(star(X(m['t']) + 9, y_ev, 7, col, C['bg'], '1').replace('<polygon ', '<polygon data-overlay="star" ', 1))
            continue
        parts.append(f'<line data-req="1" x1="{X(m["t"]):.1f}" y1="{y_bar - 2:.1f}" x2="{X(m["t"]):.1f}" y2="{y_axis:.1f}" stroke="{col}" stroke-width="2.5"/>')
    # event markers on their rows, labels in rows under the axis (stacked, never overlapping)
    label_rows = []
    y_lab0 = y_axis + 4 + fs + 8
    pending = []
    for ev in sorted(tl['events'], key=lambda e: e['t']):
        x = X(min(max(ev['t'], tl['t0']), tl['t1']))
        yy = y_ev if ev['lane'] == 'event' else y_death
        col = C[ev['role']]
        if ev['lane'] == 'death':
            parts.append(f'<path data-req="1" d="M{x - 4:.1f},{yy - 4:.1f}L{x + 4:.1f},{yy + 4:.1f}M{x + 4:.1f},{yy - 4:.1f}L{x - 4:.1f},{yy + 4:.1f}"'
                         f' stroke="{col}" stroke-width="2.4"/>')
        else:
            parts.append(f'<circle data-req="1" cx="{x:.1f}" cy="{yy:.1f}" r="4" fill="{col}"/>')
        kind, arg = ev['label']
        pending.append((x, scene.labels[kind](lang, arg), col))
    for m in tl['marks']:
        if m.get('label'):
            key, kw = m['label']
            pending.append((X(m['t']), T[key].format(**kw), C[m['role']]))
    for x, text, col in sorted(pending):
        w = tw(text, fs) + 4
        bx = min(max(x - w / 2, x0), x1 - w)
        row = 0
        while True:
            if row == len(label_rows):
                label_rows.append([])
            if not any(Box(bx, 0, bx + w, 1).hits(Box(o.x0, 0, o.x1, 1), 4) for o in label_rows[row]):
                break
            row += 1
        label_rows[row].append(Box(bx, 0, bx + w, 1))
        yy = y_lab0 + row * (fs * 1.45) + fs
        parts.append(f'<line x1="{x:.1f}" y1="{y_axis:.1f}" x2="{x:.1f}" y2="{yy - fs:.1f}" stroke="{col}" stroke-width="0.8" opacity="0.5"/>')
        parts.append(text_el(bx + 2, yy, text, fs, col, C['bg'], True, 500, stroke=0))
    h = y_lab0 + len(label_rows) * fs * 1.45 + 8
    return ''.join(parts), h


# ---- survey, checkpoint ---------------------------------------------------------------------------------
def candidates(kind):
    """Every not_done unit of the kind's principle, both teams, all 13 matches (independent of the cards)."""
    reqs = TA.load()
    for (mid, team), req in sorted(reqs.items()):
        p = next(x for x in req['catalog'] if x['id'] == PRINCIPLE[kind])
        for r, v in sorted(TA.unit_verdicts(p, req['matches'][0]).items()):
            if v == 'not_done':
                yield mid, team, r


def outcome(sc):
    """not_applicable: the unit has nothing of this kind to draw (first check); dropped: a data check failed."""
    if not sc.chk.ok or not sc.text:
        return 'not_applicable' if sc.chk.rows and not sc.chk.rows[0][1] else 'dropped'
    return {'position': 'corrective', 'timing': 'timing_only', 'actual': 'actual_only'}[sc.mode]


STATES = ('fix', 'actual')  # 3.7: the default correction view and the actual-only toggle


def survey(kinds, draw=True):
    import layout_audit  # noqa: E402
    SURVEY.mkdir(parents=True, exist_ok=True)
    summary, rows, drops = {}, [], collections.Counter()
    files = collections.defaultdict(list)
    keyed, dropped_opt = collections.Counter(), collections.Counter()
    stats = {kind: collections.Counter() for kind in kinds}
    src = {kind: collections.Counter() for kind in kinds}  # R4: per-element source checks, every scene that got there
    todo = sorted((mid, team, r, kind) for kind in kinds for mid, team, r in candidates(kind))
    cache = {}
    for mid, team, r, kind in todo:  # replay-major order: one pipeline run per replay
        if (mid, team) not in cache:
            cache = {(mid, team): Replay(mid, team)}
        rp = cache[(mid, team)]
        sc = KINDS[kind](rp, r)
        oc = outcome(sc)
        stats[kind][oc] += 1
        src[kind].update(sc.src_stats)
        if oc in ('dropped', 'not_applicable'):
            drops[(kind, sc.chk.first_fail())] += 1
            continue
        rows.append(sc.row())
        if not draw:
            continue
        for lang in TA.LANGS:
            for wname, w in WIDTHS.items():
                for state in STATES:
                    svg, rep = render(sc, lang, 'dark', w, embed=False, state=state)
                    keyed[(kind, lang, wname, state)] += rep['keyed']
                    dropped_opt[(kind, lang, wname, state)] += rep['dropped_optional']
                    d = SURVEY / f'{lang}-{wname}'
                    d.mkdir(exist_ok=True)
                    f = d / f'{kind}.{mid}.{team}.R{r}{"" if state == "fix" else ".actual"}.svg'
                    f.write_text(svg, encoding='utf-8')
                    files[(kind, lang, wname, state)].append(f)
    for kind in kinds:
        summary[kind] = dict(stats[kind])
        print(f'== {kind}: {sum(stats[kind].values())} candidates {dict(stats[kind])}', flush=True)
    src_out = {}
    for kind in kinds:  # R4: one row per (element type, required/optional): checked, passed, failed
        agg = collections.defaultdict(lambda: [0, 0])
        for (typ, req, ok), n in src[kind].items():
            agg[(typ, 'required' if req else 'optional')][0 if ok else 1] += n
        src_out[kind] = {f'{t}/{q}': {'ok': a, 'failed': b} for (t, q), (a, b) in sorted(agg.items())}
        print(f'source checks {kind}:', ', '.join(f"{k} {v['ok']}/{v['ok'] + v['failed']}" for k, v in src_out[kind].items()),
              flush=True)
    guarded = TA.load_guard()
    print('entry-after-plant guard (TA-1): rounds withheld from entry/execute candidates (not applicable):',
          ', '.join(f'{m} {t} R{r}' for m, r, t in guarded) or 'none')
    for (kind, why), n in sorted(drops.items()):
        print(f'   dropped {kind}: {n} x {why}')
    (QA / 'team_schematics.rows.json').write_text(json.dumps(rows, ensure_ascii=False, indent=1), encoding='utf-8')
    cov = collections.Counter()
    for x in rows:
        for k, v in x['coverage'].items():
            cov[(x['kind'], k, v)] += 1
    print('coverage per element:', dict(sorted(cov.items())))
    metrics = {}
    for key, fs in sorted(files.items()):
        kind, lang, wname, state = key
        m = layout_audit.audit(fs)
        m['labels_in_key'] = keyed[key]
        m['optional_dropped'] = dropped_opt[key]
        metrics['/'.join(key)] = m
        print(f'layout {kind:6} {lang:5} {wname:7} {state:6}', layout_audit.fmt(m),
              f"| key {m['labels_in_key']} opt dropped {m['optional_dropped']}", flush=True)
    if files:
        print('svg files:', sum(len(v) for v in files.values()))
    (QA / 'survey_metrics.json').write_text(json.dumps({'outcomes': summary, 'layout': metrics, 'source_checks': src_out,
                                                        'drops': {f'{k}|{w}': n for (k, w), n in drops.items()}},
                                                       ensure_ascii=False, indent=1), encoding='utf-8')


CHECKPOINT = [('trade', '03a473ff', 'Blue', 13, 'corrective'), ('trade', '03a473ff', 'Blue', 17, 'actual_only'),
              ('retake', '1a35fead', 'Red', 13, 'corrective'), ('exec', '03a473ff', 'Blue', 13, 'corrective'),
              ('exec', None, None, None, 'timing_only')]


def checkpoint():
    import layout_audit  # noqa: E402
    OUT.mkdir(parents=True, exist_ok=True)
    for old in list(OUT.glob('*')) + list((OUT / 'png').glob('*')):
        if old.is_file():
            old.unlink()
    picks = []
    for kind, mid, team, r, want in CHECKPOINT:
        if mid is None:  # first survey scene of that mode, in candidate order
            for m2, t2, r2 in candidates(kind):
                sc = KINDS[kind](Replay(m2, t2), r2)
                if outcome(sc) == want:
                    break
        else:
            sc = KINDS[kind](Replay(mid, team), r)
        oc = outcome(sc)
        print(f"{kind} {sc.rp.mid} {sc.rp.team} R{sc.r}: {oc} (wanted {want})")
        for w, ok, dt, _ in sc.chk.rows:
            print(f"   {'ok  ' if ok else ('FAIL' if _ else 'soft')} {w}: {dt}")
        picks.append(sc)
    files = []
    for sc in picks:
        for lang in TA.LANGS:
            for theme in THEMES:
                for wname in WIDTHS:
                    for state in STATES:
                        svg, _ = render(sc, lang, theme, WIDTHS[wname], embed=True, state=state)
                        f = OUT / f'{sc.kind}.{sc.rp.mid}.{sc.rp.team}.R{sc.r}.{lang}.{theme}.{wname}.{state}.svg'
                        f.write_text(svg, encoding='utf-8')
                        files.append(f)
    print('checkpoint svg files:', len(files))
    print('checkpoint layout:', layout_audit.fmt(layout_audit.audit(files)))
    layout_audit.png(files, OUT / 'png')
    print('PNG in', OUT / 'png')


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--kind', choices=sorted(KINDS))
    ap.add_argument('--replay')
    ap.add_argument('--team')
    ap.add_argument('--round', type=int)
    ap.add_argument('--survey', action='store_true')
    ap.add_argument('--checkpoint', action='store_true')
    ap.add_argument('--no-draw', action='store_true', help='survey outcomes and source checks only, no SVG or audit')
    args = ap.parse_args()
    if args.kind and args.replay:
        sc = KINDS[args.kind](Replay(args.replay, args.team), args.round)
        print(outcome(sc), sc.mode, sc.coverage)
        for w, ok, dt, _ in sc.chk.rows:
            print(f"   {'ok  ' if ok else ('FAIL' if _ else 'soft')} {w}: {dt}")
        if sc.text:
            OUT.mkdir(parents=True, exist_ok=True)
            for lang in TA.LANGS:
                for state in STATES:
                    svg, rep = render(sc, lang, 'dark', WIDTHS['desktop'], state=state)
                    f = OUT / f'{args.kind}.{args.replay}.{args.team}.R{args.round}.{lang}.{state}.svg'
                    f.write_text(svg, encoding='utf-8')
                    print('  ->', f, rep)
            for lang in TA.LANGS:
                for role, line in sc.text[lang]:
                    print(f'   [{lang} {role}] {line}')
        return
    if args.checkpoint:
        checkpoint()
        return
    survey([args.kind] if args.kind else list(KINDS), draw=not args.no_draw)


if __name__ == '__main__':
    main()
