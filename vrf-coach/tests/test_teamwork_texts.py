"""Checks for the teamwork copy (handoff/TA-3-local-copy-draft.md): the team assessment cards and the round
replay text in i18n/teamwork.{zh-CN,en}.json, rendered with the fixtures in tests/fixtures/teamwork/.

Fixtures are built from local data by research/ai2/teamwork_fixtures.py. Each fixture holds, per language, a list
of [slot, key, params] sentences ('raw' = catalog text passed through unchanged). Name tokens such as ⟦Red Sage⟧
are swapped for the fixture's agent names before anything is measured.

Length rule (docs/TEAM_ASSESSMENT.md 2.1 table A, measured after interpolation):
  zh: Word-style count. Each Han character and each CJK punctuation mark counts 1; each run of ASCII letters,
      digits and the joiners / : . + % ' - (1:24, K/O, 11.5) counts 1. Spaces count 0.
  en: words (whitespace-separated runs containing a letter or digit).

Chinese spacing (fix round F25 / F26): one space between a Han character and an ASCII letter, digit or '+', no space
between two Han characters or Han punctuation. Agent and place names can be Chinese or ASCII (K/O, A 树根), so a
template cannot get this right by itself: the renderer applies `zh_space` after the names are swapped in (TA-4 must
do the same in the App). The templates follow the rule in their fixed text.
"""
import json
import os
import re
import unittest
from collections import Counter
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
I18N = ROOT / "i18n"
FIX = ROOT / "tests" / "fixtures" / "teamwork"
LANGS = ("zh-CN", "en")
PH = re.compile(r"\{\{\s*(\w+)\s*\}\}")
TOKEN = re.compile(r"⟦([^⟧]+)⟧")

LIMITS = {"title": (12, 6), "line1": (60, 26), "round": (60, 26), "what_total": (240, 105), "step": (32, 16),
          "keep": (40, 20), "part": (60, 28), "limit": (50, 24), "list_row": (30, 14)}

# Phrases the brief forbids (2.1 table B, the TA-3 rulings) and the AI-tell list (2.3), checked in every template
# and every rendered fixture sentence. Catalog text ('raw', 'why') is outside TA-3 and is listed in PROGRESS.
# An entry starting with "re:" is a regular expression (case-insensitive), so "saw" is caught before punctuation.
FORBIDDEN = {
    "zh-CN": ["看到", "视野", "安全", "应该早就", "一个人进去", "没交技能", "进点前没人交技能", "视线", "交流", "沟通", "本来能赢",
              "就能赢", "对面想", "对面打算", "对面的意图", "能更快补枪"],
    "en": ["line of sight", "in view", "communication", "would have won", "could have won", "wanted to", "intended to", "their plan",
           "trade faster", "safe", r"re:\bsaw\b"],
}
AI_TELLS = {
    "zh-CN": ["关键在于", "值得注意的是", "不仅", "节奏", "协同", "意识", "执行力", "细节", "—", "–"],
    "en": ["crucial", "leverage", "ensure", "overall", "it's worth noting", "worth noting", "—", "–", " - "],
}
# Glossary: one word per idea. The left side must not appear in any teamwork template.
BANNED_SYNONYMS = {
    "zh-CN": ["道具", "侦查", "一突", "铺垫", "启动", "交道具", "未集体进点"],
    "en": ["execute", "entry fragger", "nade", r"re:\butil\b"],
}
UUID = re.compile(r"[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}|\b[0-9a-fA-F]{32}\b")
NUM = re.compile(r"\d+(?:[.:]\d+)?")
# TA-3f: the rows the App's Rust import writes (dumped by the App test rows_match_the_reference), not the AI2-9b store.
APP_ROWS = Path(os.environ.get("VRF_COACH_HOME", Path.home() / ".vrf-coach")) / "qa" / "TA-2b" / "phase1" / "app_rows"


def hits(text, phrases):
    low = text.lower()
    return [p for p in phrases if (re.search(p[3:], text, re.I) if p.startswith("re:") else p.lower() in low)]


# The inputs of every template, key by key (fix round F8: no group unions). A key that is not listed may read no
# input at all. Adding an input to a template means adding it here, next to the C.0 / Part 2 source it comes from;
# the test also fails when an entry goes stale.
KEY_INPUTS = {
    # team_assessment.label
    "team_assessment.label.bad_opportunities": {"n", "of"},
    "team_assessment.label.good_opportunities": {"n", "of"},
    "team_assessment.label.trade_collapse": {"n", "of"},
    "assessment.section.more": {"n"},
    "assessment.label_prefixed": {"label", "prefix"},
    "assessment.list_label": {"label", "row"},
    "assessment.ref_grey": {"expected"},
    "assessment.why": {"confidence", "source", "text"},
    "assessment.source_pair": {"first", "second"},
    "assessment.thin_line": {"list"},
    "assessment.na_line": {"list"},
    "assessment.next": {"n", "of", "section", "short"},
    "assessment.part_head": {"focus"},
    "assessment.afk": {"afk"},
    "assessment.clock_plus": {"s"},
    # assessment.item
    "assessment.item.arrival": {"t", "who"},
    "assessment.item.site_count": {"n", "site"},
    "assessment.item.death_first": {"mate_m", "place", "t", "who"},
    "assessment.item.death": {"mate_m", "place", "t", "who"},
    "assessment.item.death_nomate": {"place", "t", "who"},
    "assessment.item.death_noplace": {"t", "who"},
    # assessment.round
    "assessment.round.exec_plain": {"clock", "r", "site", "verb"},
    "assessment.round.exec_none": {"clock", "r", "site", "verb"},
    "assessment.round.exec_none_window": {"clock", "r", "site", "verb"},
    "assessment.round.exec_kinds": {"clock", "kinds", "r", "site", "verb"},
    "assessment.round.exec_kinds_late": {"clock", "kinds", "r", "site", "verb"},
    "assessment.round.exec_kinds_missing": {"clock", "kinds", "missing", "r", "site", "verb"},
    "assessment.round.exec_kinds_missing_both": {"clock", "kinds", "r", "site", "verb"},
    "assessment.round.exec_players": {"clock", "kinds", "players", "r", "site", "verb"},
    "assessment.round.support_one": {"kind", "s", "who"},
    "assessment.round.support_people": {"first_s", "kinds", "last_s", "people"},
    "assessment.round.support_span": {"first_s", "last_s"},
    "assessment.round.support_last": {"last_s"},
    "assessment.round.support_last_one": {"kind", "last_s", "who"},
    "assessment.round.dry_mates": {"site"},
    "assessment.round.late_kinds": {"kinds"},
    "assessment.round.entry": {"clock", "who"},
    "assessment.round.entry_died": {"clock", "died_s", "who"},
    "assessment.round.flash_none": {"clock", "r", "site", "who"},
    "assessment.round.flash_yes": {"clock", "r", "site", "who"},
    "assessment.round.plant": {"clock", "r", "site"},
    "assessment.round.plant_anchors": {"clock", "r", "site", "who"},
    "assessment.round.them_arrivals": {"seq"},
    "assessment.round.them_arrivals_plain": {"seq"},
    "assessment.round.them_arrival_one": {"t", "who"},
    "assessment.round.retake_head": {"alive", "clock", "r", "site"},
    "assessment.round.retake_head_anchors": {"alive", "clock", "r", "site", "who"},
    "assessment.round.retake_head_anchors_n": {"clock", "n", "r", "site"},
    "assessment.round.retake_alone_no_util": {"site", "who"},
    "assessment.round.retake_last_no_util": {"site", "t", "who"},
    "assessment.round.retake_last_died": {"t", "who"},
    "assessment.round.retake_arrivals": {"gap", "seq"},
    "assessment.round.retake_arrivals_uneven": {"seq"},
    "assessment.round.retake_one": {"t", "who"},
    "assessment.round.retake_no_util": {"site"},
    "assessment.round.retake_util": {"site"},
    "assessment.round.retake_alone_nosecond": {"who"},
    "assessment.round.setup": {"at15", "r"},
    "assessment.round.setup_hit": {"at15", "clock", "r", "site", "verb"},
    "assessment.round.setup_hit_plant": {"at15", "clock", "plant", "r", "site", "verb"},
    "assessment.round.deaths": {"deaths", "r"},
    "assessment.round.deaths_more": {"deaths", "more", "r"},
    "assessment.round.rotate": {"exec", "from", "left", "r", "seen", "site", "to", "who"},
    "assessment.round.econ_split": {"r"},
    "assessment.round.econ_desync": {"buy", "r"},
    "assessment.round.econ_good": {"buy", "r"},
    "assessment.round.comp": {"matches"},
    # assessment.p.exec_smoke_and_flash
    "assessment.p.exec_smoke_and_flash.bad.what1": {"n", "no_flash", "no_smoke", "of"},
    "assessment.p.exec_smoke_and_flash.bad.step_smoker": {"agents"},
    "assessment.p.exec_smoke_and_flash.bad.step_flash_both": {"flash", "stun"},
    "assessment.p.exec_smoke_and_flash.bad.step_flash_only": {"flash"},
    "assessment.p.exec_smoke_and_flash.bad.step_stun_only": {"stun"},
    "assessment.p.exec_smoke_and_flash.bad.part": {"in_support"},
    "assessment.p.exec_smoke_and_flash.bad.part_early": {"in_support", "r", "s"},
    "assessment.p.exec_smoke_and_flash.bad.list": {"n", "of", "short"},
    "assessment.p.exec_smoke_and_flash.good.what1": {"n", "of"},
    "assessment.p.exec_smoke_and_flash.good.part": {"in_support", "of"},
    "assessment.p.exec_smoke_and_flash.good.list": {"n", "of", "short"},
    # assessment.p.entry_not_dry
    "assessment.p.entry_not_dry.bad.what1": {"n", "of"},
    "assessment.p.entry_not_dry.bad.step_who": {"agents"},
    "assessment.p.entry_not_dry.bad.part": {"first_dry", "first_entry", "in_support", "of"},
    "assessment.p.entry_not_dry.bad.list": {"n", "of", "short"},
    "assessment.p.entry_not_dry.good.what1": {"n", "of"},
    "assessment.p.entry_not_dry.good.part": {"first_dry", "first_entry"},
    "assessment.p.entry_not_dry.good.limit": {"self_only"},
    "assessment.p.entry_not_dry.good.list": {"n", "of", "short"},
    # assessment.p.exec_chain_tight
    "assessment.p.exec_chain_tight.bad.what1": {"n", "of"},
    "assessment.p.exec_chain_tight.bad.part": {"first_entry", "in_support"},
    "assessment.p.exec_chain_tight.bad.list": {"n", "of", "short"},
    "assessment.p.exec_chain_tight.good.what1": {"n", "of"},
    "assessment.p.exec_chain_tight.good.part": {"in_support"},
    "assessment.p.exec_chain_tight.good.list": {"n", "of", "short"},
    # assessment.p.entry_flash_timing
    "assessment.p.entry_flash_timing.bad.what1": {"n", "of"},
    "assessment.p.entry_flash_timing.bad.trend": {"n", "of", "short"},
    "assessment.p.entry_flash_timing.bad.part": {"first_dry", "first_entry"},
    "assessment.p.entry_flash_timing.bad.list": {"n", "of", "short"},
    "assessment.p.entry_flash_timing.good.what1": {"n", "of"},
    "assessment.p.entry_flash_timing.good.trend": {"n", "of", "short"},
    "assessment.p.entry_flash_timing.good.part": {"first_entry"},
    "assessment.p.entry_flash_timing.good.list": {"n", "of", "short"},
    # assessment.p.entry_trade_spacing
    "assessment.p.entry_trade_spacing.bad.what1": {"n", "of"},
    "assessment.p.entry_trade_spacing.bad.what2": {"deaths", "not_done", "of", "traded"},
    "assessment.p.entry_trade_spacing.bad.what2_entry": {"entry_died", "entry_traded"},
    "assessment.p.entry_trade_spacing.bad.part": {"deaths", "first_entry", "traded"},
    "assessment.p.entry_trade_spacing.bad.limit_example": {"mate_m", "r", "who"},
    "assessment.p.entry_trade_spacing.bad.list": {"n", "of", "short"},
    # assessment.p.postplant_keep_util
    "assessment.p.postplant_keep_util.bad.what1": {"n", "of"},
    "assessment.p.postplant_keep_util.bad.step_plan": {"who"},
    "assessment.p.postplant_keep_util.bad.part": {"n", "of_n"},
    "assessment.p.postplant_keep_util.bad.list": {"n", "of", "short"},
    "assessment.p.postplant_keep_util.good.what1": {"n", "of"},
    "assessment.p.postplant_keep_util.good.part": {"n", "of_n"},
    "assessment.p.postplant_keep_util.good.list": {"n", "of", "short"},
    # assessment.p.def_setup_cover
    "assessment.p.def_setup_cover.bad.what1": {"empty", "n", "of"},
    "assessment.p.def_setup_cover.bad.step_each": {"map", "sites"},
    "assessment.p.def_setup_cover.bad.step_stack": {"agents"},
    "assessment.p.def_setup_cover.bad.part": {"n", "of_n"},
    "assessment.p.def_setup_cover.bad.list": {"n", "of", "short"},
    "assessment.p.def_setup_cover.good.what1": {"n", "of"},
    "assessment.p.def_setup_cover.good.part": {"n", "of_n"},
    "assessment.p.def_setup_cover.good.list": {"n", "of", "short"},
    # assessment.p.def_rotate_on_signals
    "assessment.p.def_rotate_on_signals.bad.what1": {"n", "of"},
    "assessment.p.def_rotate_on_signals.bad.part": {"left", "left_bad"},
    "assessment.p.def_rotate_on_signals.bad.list": {"n", "of", "short"},
    # assessment.p.retake_together
    "assessment.p.retake_together.bad.what1": {"alone", "defused", "n", "no_util", "of", "plants"},
    "assessment.p.retake_together.bad.budget": {"go", "r", "spare", "transit"},
    "assessment.p.retake_together.bad.part": {"alone", "arrived", "first"},
    "assessment.p.retake_together.bad.list": {"n", "of", "short"},
    "assessment.p.retake_together.good.what1": {"n", "of"},
    "assessment.p.retake_together.good.part": {"arrived", "first"},
    "assessment.p.retake_together.good.list": {"n", "of", "short"},
    # assessment.p.econ_buy_together
    "assessment.p.econ_buy_together.bad.what1": {"desync", "n", "of", "split"},
    "assessment.p.econ_buy_together.bad.part": {"rounds", "solo_buy", "solo_save"},
    "assessment.p.econ_buy_together.bad.list": {"n", "of", "short"},
    "assessment.p.econ_buy_together.good.what1": {"n", "of"},
    "assessment.p.econ_buy_together.good.part": {"rounds", "solo_buy", "solo_save"},
    "assessment.p.econ_buy_together.good.list": {"n", "of", "short"},
    # assessment.p.comp_has_controller
    "assessment.p.comp_has_controller.bad.what1_pooled": {"k", "n"},
    "assessment.p.comp_has_controller.bad.list": {"k", "n", "short"},
    "replay.clock_plus": {"s"},
    # replay.moment
    "replay.moment.first_blood_us": {"clock", "killer", "place", "victim"},
    "replay.moment.first_blood_us_noplace": {"clock", "killer", "victim"},
    "replay.moment.first_blood_them": {"clock", "killer", "place", "victim"},
    "replay.moment.first_blood_them_noplace": {"clock", "killer", "victim"},
    "replay.moment.untraded_tail_mate": {"mate_m"},
    "replay.moment.exec_us": {"clock", "site"},
    "replay.moment.exec_them": {"clock", "site"},
    "replay.moment.exec_kinds_us": {"kinds"},
    "replay.moment.exec_kinds_them": {"kinds"},
    "replay.moment.entry_us": {"clock", "site", "who"},
    "replay.moment.entry_them": {"clock", "site", "who"},
    "replay.moment.entry_merged_us": {"clock", "site", "who"},
    "replay.moment.entry_merged_them": {"clock", "site", "who"},
    "replay.moment.entry_dry": {"site", "who"},
    "replay.moment.entry_died": {"s"},
    "replay.moment.entry_died_traded": {"s"},
    "replay.moment.entry_kill_after": {"s"},
    "replay.moment.entry_kill_before": {"s"},
    "replay.moment.plant_us": {"a_them", "a_us", "clock", "site"},
    "replay.moment.plant_them": {"a_them", "a_us", "clock", "site"},
    "replay.moment.untraded": {"clock", "place", "victim"},
    "replay.moment.untraded_noplace": {"clock", "victim"},
    "replay.moment.mate": {"mate_m"},
    "replay.moment.trade_kill": {"avenged", "clock", "killer", "victim"},
    "replay.moment.left_early": {"arr", "clock", "from", "to", "who"},
    "replay.moment.left_seen": {"seen", "to"},
    "replay.moment.setup15": {"lanes"},
    "replay.moment.arrival": {"clock", "site", "who"},
    "replay.moment.arrival_util_none": {"site"},
    "replay.moment.arrival_util_yes": {"site"},
    "replay.moment.arrival_util_unknown": {"site"},
    "replay.moment.arrival_died_second": {"died", "second", "who"},
    "replay.moment.arrival_died_nosecond": {"died", "who"},
    "replay.moment.clutch_us": {"clock", "n_opp", "who"},
    "replay.moment.clutch_them": {"clock", "n_opp", "who"},
    "replay.moment.end_won": {"result"},
    "replay.moment.end_lost": {"result"},
    "replay.moment.end_defuse_us": {"clock"},
    "replay.moment.end_defuse_them": {"clock"},
    "replay.moment.end_explode_won": {"clock"},
    "replay.moment.end_explode_lost": {"clock"},
    "replay.moment.death": {"clock", "victim"},
    "replay.moment.anchor_death": {"clock", "victim"},
    "replay.moment.kill_exec_after": {"clock", "killer", "s", "victim"},
    "replay.moment.kill_exec_before": {"clock", "killer", "s", "victim"},
    "replay.moment.kill_exec_at": {"clock", "killer", "victim"},
    "replay.moment.kill_exec_entrant_after": {"clock", "killer", "s", "victim"},
    "replay.moment.kill_exec_entrant_before": {"clock", "killer", "s", "victim"},
    "replay.moment.kill_exec_entrant_at": {"clock", "killer", "victim"},
    "replay.moment.arrival_n": {"clock", "who"},
    "replay.moment.util_after": {"clock", "kind", "s", "site", "who"},
    "replay.moment.util_before": {"clock", "kind", "s", "site", "who"},
    "replay.moment.util_at": {"clock", "kind", "site", "who"},
    "replay.moment.untraded3": {"clock", "killer"},
    "replay.moment.death_trade": {"clock", "mate_m", "near", "place", "victim"},
    "replay.moment.death_trade_noplace": {"clock", "victim"},
    # replay.fix
    "replay.fix.hold_trade": {"d_m", "near", "s"},
    "replay.fix.death_fix_trade": {"gain_m", "near", "victim", "z_m"},
    "replay.fix.hold_retake": {"s", "who"},
    "replay.fix.go": {"go"},
    "replay.fix.go_util": {"delay"},
    "replay.fix.together": {"clock", "n"},
    "replay.fix.budget": {"go", "spare", "transit"},
    "replay.fix.could_group_ok": {"go", "who"},
    "replay.fix.could_group_short": {"go", "spare"},
    "replay.fix.could_group_late": {"go"},
    "replay.fix.smoke_hold": {"s", "who"},
    "replay.fix.entry_fix": {"s", "who"},
    "replay.fix.entry_exec": {"who"},
    "replay.fix.hold_rotate": {"clock", "from", "who"},
    "replay.fix.exec_rotate": {"clock", "from", "site", "who"},
    # replay.reason
    "replay.reason.not_on_track": {"d", "trader"},
    "replay.reason.hold_before_window": {"s", "trader"},
    # replay.pane
    "replay.pane.econ_buy_together.what": {"buy"},
    "replay.pane.def_setup_cover.what": {"lanes"},
    "replay.pane.rotate_what": {"exec", "from", "left", "seen", "site", "to", "who"},
    "replay.pane.retake_one": {"alive", "n"},
    "replay.pane.retake_one_who": {"alive", "t", "who"},
    "replay.pane.retake_last_who": {"t", "who"},
    "replay.pane.retake_seq": {"alive", "seq"},
    "replay.pane.entry_not_dry.what": {"site"},
    "replay.pane.chain_what": {"s"},
    # replay.state
    "replay.state.corner_same": {"s"},
    "replay.state.sim_note": {"clock"},
    "replay.state.sim_note_kill": {"clock", "kill_clock", "killer"},
    # replay.proof
    "replay.proof.hold.real": {"clock"},
    "replay.proof.enemy.real": {"clock"},
    "replay.proof.enemy_kill.real": {"clock", "killer"},
    "replay.proof.enemy_snap.real": {"clock", "who"},
    "replay.proof.ref_plant.real": {"clock"},
    # replay.summary
    "replay.summary.exec_us": {"site"},
    "replay.summary.exec_us_kinds": {"kinds", "site"},
    "replay.summary.exec_us_none": {"site"},
    "replay.summary.exec_them": {"site"},
    "replay.summary.line": {"parts"},
    "replay.summary.fix": {"title"},
    # replay.static
    "replay.static.title_trade": {"r"},
    "replay.static.title_retake": {"r"},
    "replay.static.title_exec": {"r"},
    "replay.static.t_actual": {"clock", "killer", "m", "near", "place", "traded", "us", "victim"},
    "replay.static.t_actual_entry": {"clock", "killer", "m", "near", "place", "traded", "us", "victim"},
    "replay.static.t_fix_ghost": {"g", "gs", "victim"},
    "replay.static.t_fix_still": {"gs", "victim"},
    "replay.static.t_fix_nosample": {"gs", "victim"},
    "replay.static.t_fix_close": {"near"},
    "replay.static.t_lim_ghost": {"killer", "victim"},
    "replay.static.t_l_victim": {"victim"},
    "replay.static.t_l_killer": {"killer"},
    "replay.static.t_l_near": {"m", "near"},
    "replay.static.r_actual": {"alive", "arrivals", "clock", "gaps", "site"},
    "replay.static.r_actual_plain": {"alive", "arrivals", "clock", "site"},  # TA-4b: simultaneous arrivals
    "replay.read.broken_row": {"r"},  # TA-4b: read states beyond missing / old / unsupported
    "replay.read.no_round": {"r"},
    "replay.static.r_actual_anchors": {"n", "site", "who"},
    "replay.static.r_actual_result": {"result"},
    "replay.static.r_fix": {"go"},
    "replay.static.r_budget": {"go", "spare", "transit"},
    "replay.static.r_fix_late": {"go"},
    "replay.static.r_fix_short": {"go", "spare"},
    "replay.static.r_fix_nosample": {"who"},
    "replay.static.r_l_arr": {"t", "who"},
    "replay.static.r_l_wait": {"who"},
    "replay.static.r_l_anchor": {"site", "who"},
    "replay.static.r_l_dead": {"t", "who"},
    "replay.static.r_t_go": {"go"},
    "replay.static.e_actual_none": {"clock", "eclock", "entrant", "site"},
    "replay.static.e_actual_kinds": {"clock", "eclock", "entrant", "have", "missing", "site"},
    "replay.static.e_died": {"d", "entrant"},
    "replay.static.e_l_entrant": {"who"},
    "replay.static.e_l_dead": {"who"},
    "replay.static.e_l_killer": {"who"},
    "replay.static.e_mode": {"items"},
    "replay.static.tl_dead": {"who"},
    "replay.static.tl_in": {"who"},
}

# ROUND_REPLAY C.0 upper bound per moment kind: the stored fields of that kind, its clock and actors, and place /
# mate_m from the DTO kill row. Every replay.moment key's inputs must stay inside its kind (longest prefix wins).
MOMENT_KIND_INPUTS = {
    "first_blood": {"clock", "killer", "victim", "place"}, "untraded_tail": set(), "untraded_tail_mate": {"mate_m"},
    "exec": {"clock", "site", "kinds"}, "entry": {"clock", "who", "site", "s"},
    "plant": {"clock", "site", "a_us", "a_them"}, "untraded": {"clock", "victim", "place"}, "mate": {"mate_m"},
    "trade_kill": {"clock", "killer", "victim", "avenged"}, "left": {"clock", "who", "from", "to", "arr", "seen"},
    "setup15": {"lanes"}, "arrival": {"clock", "who", "site", "died", "second"}, "clutch": {"clock", "who", "n_opp"},
    "end": {"clock", "result"}, "death": {"clock", "victim"}, "death_trade": {"clock", "victim", "place", "near", "mate_m"},
    "anchor_death": {"clock", "victim"}, "kill_exec": {"clock", "victim", "killer", "s"},
    "util": {"clock", "who", "kind", "site", "s"}, "untraded3": {"clock", "killer"},
}

# English count nouns (fix round F13 / F29). TA-4 adds count keys to t(); until then these keys keep "N times" and
# the like because no natural rewrite without the noun exists (the ruling forbids "count: 1" telegraph rewrites).
PLURALS = (r"(?:times|rounds|hits|entries|plants|retakes|players|attackers|deaths|matches|sites|teammates|kills|"
           r"opportunities|pieces|people|enemies|defenders|collapses|buys)")
ONE_PLURAL = re.compile(r"(?<!\bof )(?<!\bOf )(?<!\bof the )(?<!\bof our )(?<!\bof their )(?<!\bof your )"
                        r"\b1 (?:(?!of\b)[a-z]+ ){0,2}" + PLURALS + r"\b")
TA4_COUNT_KEYS = {   # TA-3f rewrote assessment.afk, entry_trade_spacing.bad.what2_entry and econ_buy_together.*.part
    "assessment.p.entry_trade_spacing.bad.what2", "assessment.p.entry_trade_spacing.bad.part",
    "assessment.p.def_rotate_on_signals.bad.part",
}
NEVER_ONE = {"assessment.p.def_setup_cover.bad.step_each": "sites: every supported map has 2 or 3 sites"}
# Placeholders that hold a list ("smoke, flash and wall"): never the subject of a singular verb (F12).
LIST_PARAMS = ("kinds", "have", "missing", "people", "deaths", "lanes", "seq", "agents", "flash", "stun", "matches", "items",
               "arrivals")
HAN = "\u4e00-\u9fff"
CJK = HAN + "\u3000-\u303f\uff00-\uffef\u2018-\u201d"


def zh_space(text):
    """The Chinese spacing rule (F25 / F26), applied after names are swapped in."""
    text = re.sub(rf"(?<=[{CJK}])[ \t]+(?=[{CJK}])", "", text)
    text = re.sub(rf"(?<=[{HAN}])(?=[A-Za-z0-9+])", " ", text)
    return re.sub(rf"(?<=[A-Za-z0-9%])(?=[{HAN}])", " ", text)


def zh_space_violations(text):
    return re.findall(rf"[{HAN}][A-Za-z0-9+]|[A-Za-z0-9%][{HAN}]|[{CJK}][ \t]+[{CJK}]", text)


def load(lang):
    with open(I18N / f"teamwork.{lang}.json", encoding="utf-8") as f:
        return json.load(f)


def flatten(obj, prefix=""):
    out = {}
    for k, v in obj.items():
        path = f"{prefix}.{k}" if prefix else k
        if isinstance(v, dict):
            out.update(flatten(v, path))
        else:
            out[path] = v
    return out


def allowed(key):
    return KEY_INPUTS.get(key, set())


def moment_bound(key):
    name = key[len("replay.moment."):]
    best = max((k for k in MOMENT_KIND_INPUTS if name.startswith(k)), key=len, default=None)
    return None if best is None else MOMENT_KIND_INPUTS[best]


def count_units(text, lang):
    if lang == "en":
        return len([w for w in text.split() if re.search(r"[A-Za-z0-9]", w)])
    n = 0
    for tok in re.findall(r"[A-Za-z0-9][A-Za-z0-9/:.+%'-]*|[^\sA-Za-z0-9]", text):
        if re.match(r"[A-Za-z0-9]", tok) or re.match(r"[　-〿一-鿿＀-￯‘-”]", tok):
            n += 1
    return n


def swap(text, names):
    return TOKEN.sub(lambda m: names.get(m.group(1), "⟦" + m.group(1) + "⟧"), text)


def final(text, names, lang):
    """What the player reads: names swapped in, then the Chinese spacing rule."""
    out = swap(text, names)
    return zh_space(out) if lang == "zh-CN" else out


class Renderer:
    def __init__(self):
        self.flat = {lang: flatten(load(lang)) for lang in LANGS}

    def one(self, lang, key, params):
        if key == "raw":
            return params["text"]
        tpl = self.flat[lang][key]
        need = set(PH.findall(tpl))
        if need != set(params):
            raise AssertionError(f"{lang} {key}: template needs {sorted(need)}, fixture gives {sorted(params)}")
        return PH.sub(lambda m: str(params[m.group(1)]), tpl)

    def join(self, lang, texts):
        return ("" if lang == "zh-CN" else " ").join(texts)

    def sents(self, lang, rows):
        return self.join(lang, [self.one(lang, k, p) for k, p in rows])


def fixtures(name):
    with open(FIX / f"{name}.json", encoding="utf-8") as f:
        return json.load(f)


def round_texts(R, lang, fx):
    """Every sentence group of a round fixture as (slot, text)."""
    d = fx[lang]
    out = [("moment", R.sents(lang, m)) for m in d["moments"]]
    for v in d["views"]:
        for slot in ("title", "what", "fix", "label", "note", "reason", "left"):
            if v.get(slot):
                out.append((f"pane_{slot}", R.sents(lang, v[slot])))
        for m in v.get("right") or []:
            out.append(("right", R.sents(lang, m)))
        for row in v.get("proof") or []:
            out.append(("proof", " | ".join(R.one(lang, k, p) for k, p in row)))
    parts = [R.one(lang, k, p) for k, p in d["summary"]["parts"]]
    summary = R.one(lang, "replay.summary.line", {"parts": R.one(lang, "replay.summary.sep", {}).join(parts)})
    out.append(("summary", R.join(lang, [summary, R.one(lang, *d["summary"]["tail"])])))
    return out


def card_texts(R, lang, fx):
    return [(slot, R.one(lang, k, p)) for slot, k, p in fx[lang]]


class TemplateTests(unittest.TestCase):
    def setUp(self):
        self.flat = {lang: flatten(load(lang)) for lang in LANGS}

    def test_same_keys_and_placeholders(self):
        zh, en = self.flat["zh-CN"], self.flat["en"]
        self.assertEqual(sorted(set(zh) ^ set(en)), [])
        for key in zh:
            self.assertEqual(set(PH.findall(zh[key])), set(PH.findall(en[key])), key)

    def test_manifest_per_key(self):
        """F8: each key reads exactly its own listed inputs; moment keys stay inside their C.0 kind."""
        for key, tpl in self.flat["zh-CN"].items():
            used = set(PH.findall(tpl)) | set(PH.findall(self.flat["en"][key]))
            self.assertEqual(used - allowed(key), set(), f"{key}: reads an input outside its manifest")
            self.assertEqual(allowed(key) - used, set(), f"{key}: stale manifest entry")
            if key.startswith("replay.moment."):
                bound = moment_bound(key)
                self.assertIsNotNone(bound, f"{key}: no C.0 moment kind")
                self.assertEqual(used - bound, set(), f"{key}: input outside C.0 for its moment kind")
        self.assertEqual(sorted(set(KEY_INPUTS) - set(self.flat["zh-CN"])), [], "manifest names a missing key")

    def test_rule_file_labels_exist(self):
        rules = json.loads((ROOT / "llm" / "team_assessment.json").read_text(encoding="utf-8"))
        for key in rules["labels"].values():
            for lang in LANGS:
                self.assertIn(key, self.flat[lang])

    def test_forbidden_and_ai_tells(self):
        for lang in LANGS:
            for key, tpl in self.flat[lang].items():
                self.assertEqual(hits(tpl, FORBIDDEN[lang] + AI_TELLS[lang] + BANNED_SYNONYMS[lang]), [], f"{lang} {key}")

    def test_glossary_terms_are_used(self):
        for lang in LANGS:
            body = " ".join(v for k, v in self.flat[lang].items() if not k.startswith("glossary.")).lower()
            for gid in load(lang)["glossary"]:
                term = self.flat[lang][f"glossary.{gid}.term"].lower()
                forms = {term, term + "s", term[:-1] + "ies"} if lang == "en" else {term}
                self.assertTrue(any(f in body for f in forms), f"{lang} glossary term {term!r} unused")

    def test_skill_term(self):
        self.assertEqual(self.flat["zh-CN"]["glossary.skill.term"], "技能")
        for lang in LANGS:
            for key, tpl in self.flat[lang].items():
                self.assertNotIn("道具", tpl, key)

    def test_no_daoju_in_ui_and_tactics(self):
        """Fix round ruling 5: ui.* and tactics.* say 技能; TA-5 carry-over (a) adds principles.* and drills.*."""
        for name in ("ui", "tactics", "principles", "drills"):
            flat = flatten(json.loads((I18N / f"{name}.zh-CN.json").read_text(encoding="utf-8")))
            self.assertEqual([k for k, v in flat.items() if isinstance(v, str) and "道具" in v], [], name)

    def test_english_style(self):
        for key, tpl in self.flat["en"].items():
            self.assertFalse(re.search(r"[一-鿿]", tpl), key)

    def test_english_count_nouns(self):
        """F13 / F29: with every input set to 1, no English template says "1 times", "1 attackers" and the like, except
        the keys left for TA-4's count keys (they must still need them, so the list cannot go stale)."""
        for key, tpl in self.flat["en"].items():
            hit = ONE_PLURAL.search(PH.sub("1", tpl))
            if key in TA4_COUNT_KEYS or key in NEVER_ONE:
                self.assertIsNotNone(hit, f"{key}: no longer needs a count key; drop it from the list")
            else:
                self.assertIsNone(hit, f"{key}: {hit and hit.group(0)!r}")

    def test_list_inputs_are_not_singular_subjects(self):
        """F12: "{{kinds}} was recorded" breaks on "smoke and flash"."""
        rx = re.compile(r"\{\{(?:" + "|".join(LIST_PARAMS) + r")\}\} (?:was|is|has)\b")
        self.assertEqual([k for k, v in self.flat["en"].items() if rx.search(v)], [])

    def test_english_sentences_have_subjects(self):
        """F22: no subjectless fragments ("Died 2.1 s after going in.") outside "R13: ..."."""
        bare = ("Died", "Got", "Defused", "Drawn", "Used", "Went", "Killed", "Arrived", "Left")
        bare2 = ("Simulation from", "Not defused", "Not assessed", "Not planted")
        bad = [k for k, v in self.flat["en"].items() if v.endswith(".")
               and (v.split()[0].strip(",.:") in bare or " ".join(v.split()[:2]).strip(",.:") in bare2)]
        self.assertEqual(bad, [])

    def test_buy_names_do_not_say_together(self):
        """F6: econ_desync puts the buy name next to "someone bought or saved alone"."""
        for key, v in self.flat["zh-CN"].items():
            if key.startswith("assessment.buy."):
                self.assertNotIn("一起", v, key)
        for key, v in self.flat["en"].items():
            if key.startswith("assessment.buy."):
                self.assertNotIn("together", v, key)

    def test_no_reachability_claim(self):
        """F7: a reference spot is never said to be reachable (glossary.static.def)."""
        for key, v in self.flat["zh-CN"].items():
            for m in re.finditer("走得到", v):
                self.assertIn("不代表", v[max(0, m.start() - 10):m.start()], key)
        for key, v in self.flat["en"].items():
            self.assertNotRegex(v, r"(?i)\bso it is reachable|\bit is reachable", key)

    def test_absence_says_recorded(self):
        """F9 / M3: an English absence of utility always says "recorded" (or "record")."""
        rx = re.compile(r"\bno (?:\w+ ){0,2}utility\b|\bnone of our utility\b|\bno utility of ours\b", re.I)
        bad = [k for k, v in self.flat["en"].items() if not k.startswith("glossary.") and rx.search(v) and "record" not in v]
        self.assertEqual(bad, [])

    def test_absence_has_window(self):
        """F28 / M3: a Chinese "没记到" names its window. Card round clauses use the window that line 1 states."""
        marks = ("秒", "这段时间", "下包后", "到点前", "开局", "回合结束", "打点前后")
        line1_window = ("assessment.round.", "assessment.p.")
        bad = [k for k, v in self.flat["zh-CN"].items() if "没记到" in v and not k.startswith("glossary.")
               and not any(m in v for m in marks) and not k.startswith(line1_window)]
        self.assertEqual(bad, [])

    def test_advice_has_no_measurement_terms(self):
        """F11: what-to-do steps are for the next match, not for the replay ("wait until it is recorded")."""
        bad = [(lang, k) for lang in LANGS for k, v in self.flat[lang].items()
               if re.search(r"\.(step_\w+|keep1)$", k) and ("记到" in v or "record" in v)]
        self.assertEqual(bad, [])

    def test_budget_has_no_heading_inside(self):
        """F21: the slot heading already says 时间账 / Time budget."""
        for lang in LANGS:
            head = self.flat[lang]["assessment.head.budget"]
            for k, v in self.flat[lang].items():
                if k.endswith(".budget") and k != "assessment.head.budget":
                    self.assertFalse(v.startswith(head), k)

    def test_reasons_do_not_depend_on_order(self):
        """F23: a reason renders before or after the advice, so it never points "below"."""
        for lang in LANGS:
            for k, v in self.flat[lang].items():
                if k.startswith("replay.reason."):
                    self.assertEqual(hits(v, ["下面", "上面", "follows", "below", "above"]), [], k)

    def test_dry_window_wording(self):
        """F18: "none ... until 1 s after" reads backwards; the glossary says "up to 1 s after"."""
        self.assertEqual([k for k, v in self.flat["en"].items() if "until 1 s after" in v], [])

    def test_zh_or_joiner(self):
        """F14: Chinese "或" has no spaces around it."""
        self.assertEqual(self.flat["zh-CN"]["assessment.list.or"], "或")

    def test_zh_fixed_text_spacing(self):
        """F25 / F26: the fixed text of every Chinese template follows the spacing rule (placeholders aside)."""
        bad = []
        for k, v in self.flat["zh-CN"].items():
            for part in PH.split(v)[::2]:
                if zh_space_violations(part):
                    bad.append((k, zh_space_violations(part)))
        self.assertEqual(bad, [])


class FixtureTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.R = Renderer()
        cls.cards = fixtures("cards")
        cls.rounds = fixtures("rounds")
        cls.synth = fixtures("synthetic")

    def all_texts(self):
        for fx in self.cards + self.synth:
            for lang in LANGS:
                yield fx, lang, card_texts(self.R, lang, fx)
        for fx in self.rounds:
            for lang in LANGS:
                yield fx, lang, round_texts(self.R, lang, fx)

    def test_every_fixture_renders(self):
        n = 0
        for fx, lang, texts in self.all_texts():
            names = fx["names"][lang]
            for slot, text in texts:
                out = final(text, names, lang)
                self.assertNotIn("{{", out, fx["id"])
                self.assertNotIn("⟦", out, f"{fx['id']} {lang}: unknown name token in {out!r}")
                self.assertTrue(out.strip(), f"{fx['id']} {lang} {slot}: empty")
                self.assertIsNone(re.search(r"\d\.\d{2,}", out), f"{fx['id']} {lang}: raw decimals in {out!r}")
                n += 1
        self.assertGreater(n, 1000)

    def test_forbidden_in_rendered(self):
        for fx, lang, texts in self.all_texts():
            for slot, text in texts:
                if slot in ("why", "solo") or slot.startswith("pane_title"):
                    continue
                out = final(text, fx["names"][lang], lang)
                self.assertEqual(hits(out, FORBIDDEN[lang] + AI_TELLS[lang]), [], f"{fx['id']} {lang} {slot}")

    def test_zh_spacing_rendered(self):
        """F25 / F26: what the player reads follows the Chinese spacing rule."""
        bad = []
        for fx, lang, texts in self.all_texts():
            if lang != "zh-CN":
                continue
            for slot, text in texts:
                if slot in ("why", "solo") or slot.startswith("pane_title"):
                    continue
                v = zh_space_violations(final(text, fx["names"][lang], lang))
                if v:
                    bad.append((fx["id"], slot, v))
        self.assertEqual(bad, [])

    def test_preview_applies_zh_spacing(self):
        """F25 / F26: the preview renderer (the reference for TA-4's t()) applies the spacing rule after the names are
        swapped in, so the user reads the same text as final()."""
        import html as _html
        import importlib.util
        spec = importlib.util.spec_from_file_location("teamwork_preview", ROOT / "research" / "ai2" / "teamwork_preview.py")
        preview = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(preview)
        bad = []
        for fx, lang, texts in self.all_texts():
            if lang != "zh-CN":
                continue
            page = preview.Page(lang, fx["names"][lang], "Red")
            for slot, text in texts:
                shown = _html.unescape(re.sub(r"<[^>]+>", "", page.text(text)))
                if shown != final(text, fx["names"][lang], lang):
                    bad.append((fx["id"], slot, shown))
        self.assertEqual(bad[:5], [])

    def test_zh_lists(self):
        """F24: "和" only joins a pair; longer lists and lists of counts or times use "、"."""
        bad = []
        for fx, lang, texts in self.all_texts():
            if lang != "zh-CN":
                continue
            for slot, text in texts:
                out = final(text, fx["names"][lang], lang)
                if fx["id"].endswith(".na"):   # the catalog short names (principles.*, TA-5) contain their own 和
                    continue
                if slot not in ("why", "solo") and (re.search(r"、[^，。；：（）]*和", out) or re.search(r"\d 人和", out)
                                                    or re.search(r"秒和", out)):
                    bad.append((fx["id"], out))
        self.assertEqual(bad, [])

    def test_no_or_and_tangle(self):
        """F14: "no smoke and flash or stun" reads as one missing pair."""
        for fx, lang, texts in self.all_texts():
            for slot, text in texts:
                out = final(text, fx["names"][lang], lang)
                self.assertNotRegex(out, r"烟和闪光\s*或\s*控制|no smoke and flash or stun", fx["id"])

    def test_english_sentence_starts(self):
        """F12: no English sentence starts in lower case ("smoke was recorded, but ...")."""
        for fx, lang, texts in self.all_texts():
            if lang != "en":
                continue
            for slot, text in texts:
                if slot in ("label", "ref"):   # grey lower-case phrases next to the title or the number
                    continue
                out = final(text, fx["names"][lang], lang)
                self.assertIsNone(re.search(r"(?:^|\. )[a-z]", out), f"{fx['id']} {slot}: {out!r}")

    def test_rendered_count_nouns(self):
        """F13 / F29 on the fixtures: no "1 times" outside the TA-4 count keys."""
        for fx in self.cards + self.synth:
            rows = fx["en"] if isinstance(fx["en"], list) else []
            for slot, key, p in rows:
                if key in TA4_COUNT_KEYS or key in NEVER_ONE or key == "raw":
                    continue
                out = self.R.one("en", key, p)
                self.assertIsNone(ONE_PLURAL.search(out), f"{fx['id']} {key}: {out!r}")

    def test_lengths(self):
        """Table A after interpolation, for cards, expanded list cards (F5) and the synthetic cover cards."""
        over = []
        for fx in self.cards + self.synth:
            if fx["kind"] not in ("card", "list", "list_row"):
                continue
            for lang in LANGS:
                i = 0 if lang == "zh-CN" else 1
                names = fx["names"][lang]
                per_round, total = Counter(), 0
                for slot, text in card_texts(self.R, lang, fx):
                    n = count_units(final(text, names, lang), lang)
                    if slot.startswith("round:"):
                        per_round[slot] += n
                    if slot in ("line1", "line2") or slot.startswith("round:"):
                        total += n
                    if slot in LIMITS and slot != "part" and n > LIMITS[slot][i]:
                        over.append((fx["id"], lang, slot, n, LIMITS[slot][i]))
                part = sum(count_units(final(t, names, lang), lang) for s, t in card_texts(self.R, lang, fx) if s == "part")
                if part > LIMITS["part"][i]:
                    over.append((fx["id"], lang, "part", part, LIMITS["part"][i]))
                for slot, n in per_round.items():
                    if n > LIMITS["round"][i]:
                        over.append((fx["id"], lang, slot, n, LIMITS["round"][i]))
                if total > LIMITS["what_total"][i]:
                    over.append((fx["id"], lang, "what_total", total, LIMITS["what_total"][i]))
        self.assertEqual(over, [])

    def test_every_card_template_is_rendered(self):
        """F5: every assessment.p template is rendered by a real or a synthetic card, so Table A covers it."""
        used = {k for fx in self.cards + self.synth for lang in LANGS if isinstance(fx[lang], list) for _, k, _ in fx[lang]}
        flat = flatten(load("zh-CN"))
        self.assertEqual(sorted(k for k in flat if k.startswith("assessment.p.") and k not in used), [])

    def test_retake_cards_keep_the_failure(self):
        """Ruling 2: a cited retake round on a bad card always says what went wrong in it."""
        for fx in self.cards:
            if fx.get("principle") != "retake_together" or fx.get("verdict") != "bad" or fx["kind"] not in ("card", "list"):
                continue
            for lang in LANGS:
                by = {}
                for slot, key, _ in fx[lang]:
                    if slot.startswith("round:"):
                        by.setdefault(slot, []).append(key)
                for slot, keys in by.items():
                    self.assertTrue(any(k.endswith(("retake_no_util", "retake_alone_second", "retake_alone_nosecond", "retake_alone_no_util",
                                                  "retake_last_no_util", "retake_last_died")) for k in keys),
                                    f"{fx['id']} {lang} {slot}: {keys}")

    def test_bilingual_numbers_and_names(self):
        for fx in self.cards + self.synth:
            texts = {lang: " ".join(t for _, t in card_texts(self.R, lang, fx)) for lang in LANGS}
            self.compare(fx, texts)
        for fx in self.rounds:
            texts = {lang: " ".join(t for s, t in round_texts(self.R, lang, fx) if s not in ("proof",)) for lang in LANGS}
            self.compare(fx, texts)

    def compare(self, fx, texts):
        # catalog text (why / solo) differs by language and carries no data, so only fixture sentences are compared
        tok = {lang: Counter(TOKEN.findall(texts[lang])) for lang in LANGS}
        self.assertEqual(tok["zh-CN"], tok["en"], fx["id"])
        nums = {}
        for lang in LANGS:
            sents = fx[lang] if isinstance(fx[lang], list) else None
            if sents is not None:
                body = " ".join(self.R.one(lang, k, p) for s, k, p in sents if s not in ("why", "solo"))
            else:
                body = texts[lang]
            nums[lang] = Counter(NUM.findall(body))
        self.assertEqual(nums["zh-CN"], nums["en"], fx["id"])

    def test_no_account_ids_or_coordinates(self):
        for path in FIX.glob("*.json"):
            raw = path.read_text(encoding="utf-8")
            self.assertIsNone(UUID.search(raw), path.name)
        for fx, lang, _ in self.all_texts():
            rows = fx[lang] if isinstance(fx[lang], list) else []
            for _, _, p in rows:
                for k, v in p.items():
                    self.assertNotIn(k, ("x", "y", "xy", "pos", "coords"), fx["id"])
                    self.assertNotIsInstance(v, (list, dict), f"{fx['id']}: {k}")

    def test_coverage(self):
        kinds = {fx["kind"] for fx in self.cards}
        self.assertTrue({"card", "list", "list_row", "trend"} <= kinds, kinds)
        self.assertTrue(any(fx["kind"] == "line" for fx in self.cards), "thin / na line")
        states = Counter(s for fx in self.rounds for s in fx["views"])
        for st in ("sim", "cue", "text", "none"):
            self.assertIn(st, states)
        self.assertTrue(any(fx["state"] == "not_assessed" for fx in self.rounds), "not-assessed round (derived)")
        reasons = {fx["id"].split(".")[-1] for fx in self.synth if fx["kind"] == "reason"}
        self.assertEqual(reasons, set(load("zh-CN")["replay"]["reason"]))
        reads = {fx["id"].split(".")[-1] for fx in self.synth if fx["kind"] == "read"}
        self.assertEqual(reads, {"missing", "old_version", "unsupported_map", "not_assessed", "nothing"})
        ids = {fx["id"] for fx in self.synth}
        for need in ("synthetic.m3.window_empty", "synthetic.m3.window_full", "synthetic.m3.util_yes", "synthetic.m3.util_none",
                     "synthetic.m3.util_unknown", "synthetic.m3.distance_only", "synthetic.f4.prefix_alone",
                     "synthetic.f4.prefix_label", "synthetic.focus.zero", "synthetic.focus.missing"):
            self.assertIn(need, ids)
        # variants reached by real data: merged moments and missing facts (F8: the tail without a distance too)
        keys = {k for fx in self.rounds for lang in ("zh-CN",) for m in fx[lang]["moments"] for k, _ in m}
        self.assertTrue(any("merged" in k for k in keys))
        self.assertTrue(any(k.endswith("_noplace") for k in keys))
        self.assertIn("replay.moment.untraded_tail", keys)
        self.assertFalse([fx["id"] for fx in self.rounds for lang in LANGS if fx[lang]["missing"]])

    def test_f4_prefix_alone(self):
        fx = next(f for f in self.synth if f["id"] == "synthetic.f4.prefix_alone")
        for lang in LANGS:
            text = card_texts(self.R, lang, fx)[0][1]
            self.assertNotIn("·", text)
            self.assertEqual(text, flatten(load(lang))["team_assessment.label.cards_full"])

    def test_focus_slots(self):
        zero = next(f for f in self.synth if f["id"] == "synthetic.focus.zero")
        self.assertIn("0", card_texts(self.R, "zh-CN", zero)[1][1])
        no_focus = [fx for fx in self.cards if not fx.get("focus") and fx["kind"] == "card"]
        self.assertTrue(no_focus)
        for fx in no_focus:
            for lang in LANGS:
                self.assertFalse([s for s, _, _ in fx[lang] if s in ("part", "part_head")], fx["id"])


def view_keys(view, *slots):
    rows = []
    for slot in slots:
        if slot == "right":
            rows += [k for g in view.get("right") or [] for k, _ in g]
        elif slot == "proof":
            rows += [k for row in view.get("proof") or [] for k, _ in row]
        else:
            rows += [k for k, _ in view.get(slot) or []]
    return rows


class RoundViewTests(unittest.TestCase):
    """The round-replay right pane says what the stored view holds (fix round F1-F4, F10, F11, F19, F20)."""

    @classmethod
    def setUpClass(cls):
        cls.R = Renderer()
        cls.rounds = fixtures("rounds")
        cls.flat = flatten(load("zh-CN"))

    def views(self, lang="zh-CN"):
        for fx in self.rounds:
            for v in fx[lang]["views"]:
                yield fx, v

    def test_reason_codes_resolve(self):
        """F4: every stored `why` reaches its reason sentence (':' in a code maps to '_' in the key)."""
        n = 0
        for fx, v in self.views():
            why = v.get("why")
            if not why or why == "no_ghost":
                continue
            key = "replay.reason." + why.replace(":", "_")
            self.assertIn(key, self.flat, f"{fx['id']}: {why}")
            self.assertIn(key, view_keys(v, "what", "reason", "right"), f"{fx['id']} {v['p']}: {why} not rendered")
            n += 1
        self.assertGreater(n, 0)

    @unittest.skipUnless(APP_ROWS.exists(), "needs local replays (TA-2b App rows under VRF_COACH_HOME)")
    def test_store_reason_codes_resolve(self):
        """F4 on the stored rows themselves: every `why` the App's import writes has a reason key."""
        codes = set()
        for path in APP_ROWS.glob("*.json"):
            rows = json.loads(path.read_text(encoding="utf-8"))
            codes |= {v.get("why") for team in rows.values() for row in team for v in row["views"] or [] if v.get("why")}
        self.assertTrue(codes)
        self.assertEqual(sorted(c for c in codes if c != "no_ghost" and "replay.reason." + c.replace(":", "_") not in self.flat), [])

    def test_simulation_panes(self):
        """F1 / F2 / F3 / F16: the right pane of a simulation."""
        n = 0
        for fx, v in self.views():
            if v["state"] != "sim":
                continue
            n += 1
            right, proof = v["right"], view_keys(v, "proof")
            first = right[0][0][0]
            self.assertIn(first, ("replay.fix.sim_from", "replay.fix.sim_from_example"), fx["id"])
            if v["p"] == "def_rotate_on_signals":
                self.assertEqual(first, "replay.fix.sim_from_example", fx["id"])
                self.assertIn("replay.fix.rotate_stop", [k for k, _ in right[-1]], fx["id"])
                if len(right) > 1:
                    self.assertNotIn("replay.fix.rotate_stop", [k for k, _ in right[0]], fx["id"])
            stay = {"def_rotate_on_signals": "replay.proof.stay.element", "entry_trade_spacing": "replay.proof.stay_trade.element"}
            for p, key in stay.items():
                if key in proof:
                    self.assertEqual(v["p"], p, f"{fx['id']}: {key} on {v['p']}")
            go = {"retake_together": "replay.proof.go_retake.element", "exec_smoke_and_flash": "replay.proof.go_exec.element"}
            for p, key in go.items():
                if key in proof:
                    self.assertEqual(v["p"], p, f"{fx['id']}: {key} on {v['p']}")
            rk = view_keys(v, "right")
            smoker = fx["zh-CN"].get("smoker")
            if "replay.proof.ring.element" in proof:   # TA-3f memo 4: the smoke ring only where someone could smoke
                self.assertIn("replay.fix.smoke_ring", rk, f"{fx['id']}: ring not explained")
                self.assertIsNot(smoker, False, fx["id"])
            if "replay.proof.ring_no_smoker.element" in proof:
                self.assertIn("replay.fix.ring_no_smoker", rk, f"{fx['id']}: ring not explained")
                self.assertIs(smoker, False, fx["id"])
            if "replay.proof.star.element" in proof:
                self.assertIn("replay.fix.flash_star", rk, f"{fx['id']}: star not explained")
        self.assertGreater(n, 0)

    def test_retake_text_says_what_was_wrong(self):
        """F19: a retake pane states the bad facts it stores and advises only on them; F11: equal arrival times are
        not "one after another"."""
        for fx, v in self.views():
            facts = v.get("facts")
            if v.get("p") != "retake_together" or facts is None:
                continue
            what, fix = view_keys(v, "what"), view_keys(v, "fix")
            if facts["util_before"] is False:
                self.assertIn("replay.pane.retake_no_util", what, fx["id"])
                self.assertTrue({"replay.pane.retake_fix_util", "replay.pane.retake_fix_util_only"} & set(fix), fx["id"])
                if not facts["first_alone"] and facts["arrivals"] <= 1:
                    self.assertNotIn("replay.pane.retake_one_fix", fix, fx["id"])
            if facts.get("alive") == 1:   # TA-3f memo 1: nobody to wait for, so no "lone" or "wait for the last" text
                self.assertTrue({"replay.pane.retake_last_who", "replay.pane.retake_last"} & set(what), fx["id"])
                self.assertEqual(set(what + fix) & {"replay.pane.retake_lone", "replay.pane.retake_one", "replay.pane.retake_one_who",
                                                    "replay.pane.retake_one_fix", "replay.pane.retake_fix",
                                                    "replay.pane.retake_fix_util"}, set(), fx["id"])
                self.assertIn("replay.pane.retake_fix_util_only" if facts["util_before"] is False else "replay.pane.retake_last_fix_none",
                              fix, fx["id"])
            elif facts["first_alone"]:
                self.assertIn("replay.pane.retake_lone", what, fx["id"])
        for fx in self.rounds:
            for lang in LANGS:
                for v in fx[lang]["views"]:
                    if v.get("why") == "no_time_change":
                        body = self.R.sents(lang, (v.get("what") or []) + (v.get("reason") or []))
                        self.assertEqual(hits(body, ["先后", "one after another"]), [], fx["id"])

    def test_no_smoker_no_smoke_advice(self):
        """F20: a roster with no smoke is never told to let its smoker smoke."""
        n = 0
        for fx in self.rounds:
            if fx["zh-CN"].get("smoker") is not False:
                continue
            n += 1
            for v in fx["zh-CN"]["views"]:
                keys = set(view_keys(v, "what", "fix", "right", "reason", "proof"))
                # TA-3f review F1: the proof table's start rule must not name the smoke either
                self.assertEqual(keys & {"replay.pane.exec_smoke_and_flash.fix", "replay.fix.smoke_ring", "replay.fix.band_smoke",
                                         "replay.proof.go_exec.real"}, set(), fx["id"])
        self.assertGreater(n, 0)

    def test_summary_says_who_won(self):
        """F10: "we planted, defused" did not say who defused."""
        end_to_res = {"end_defuse_us": "defuse_us", "end_defuse_them": "defuse_them", "end_explode_won": "detonate_won",
                      "end_explode_lost": "detonate_lost"}
        for fx in self.rounds:
            d = fx["zh-CN"]
            res = [k for k, _ in d["summary"]["parts"] if k.startswith("replay.summary.res.") or k.startswith("replay.result.")]
            self.assertEqual(len(res), 1, fx["id"])
            self.assertTrue(res[0].startswith("replay.summary.res."), fx["id"])
            ends = [k.split(".")[-1] for m in d["moments"] for k, _ in m if k.startswith("replay.moment.end_")]
            for e in ends:
                if e in end_to_res:
                    self.assertEqual(res[0], "replay.summary.res." + end_to_res[e], fx["id"])


# §2.2 examples 1-6: the facts each card must show, hand-coded from docs/TEAM_ASSESSMENT.md (both languages share
# them). slot -> list of substrings; @Agent is an agent of the card's team, @@Agent one of the other team, resolved
# to that language's agent name through the fixture.
EXAMPLES = {
    "ex1_bad": {"cited": [1, 6, 12], "line1": ["10", "5"], "ref": ["7"],
                "round:1": ["1:24", "B", "11.5", "1:25", "@KAY/O", "@Sage"],
                "round:6": ["1:32", "A", "3.3", "1:33", "@Vyse"], "round:12": ["1:32", "A", "3.6", "1:33", "@Killjoy"],
                "step": ["@KAY/O", "@Sage", "@Neon"], "part": ["6", "11.5"]},
    "ex1_good": {"cited": [1, 5, 12], "line1": ["8", "10"], "ref": ["3"],
                 "round:1": ["1:23", "A", "11.0", "3.7", "@Clove", "@Skye"],   # ruling 2: entry 1:20 (Reyna) dropped
                 "round:5": ["1:32", "B", "4.1", "2.0"],                       # ruling 2: entry 1:28 (Neon) dropped
                 "round:12": ["1:32", "A", "4.1", "1:33", "@Reyna", "@Neon"],
                 "keep": ["8", "10"], "part": ["10", "0"]},
    "ex2_bad": {"cited": [1, 6, 7], "line1": ["4", "6"], "ref": ["2"], "line2": ["3"], "label": ["205", "69"],
                "round:1": ["1:24", "B", "1:25", "@Reyna"], "round:6": ["1:28", "B", "@Reyna"], "round:7": ["1:16", "B", "1:20", "@Reyna"],
                "step": ["@Clove"], "part": ["6", "0", "1"]},
    "ex2_good": {"cited": [13, 17, 19], "line1": ["7"], "ref": ["5"],
                 "round:13": ["1:26", "B", "8.2", "1:27", "@KAY/O", "@Omen"], "round:17": ["1:29", "B", "6.8", "1:24", "@KAY/O", "@Omen"],
                 "round:19": ["1:38", "B", "2.9", "1:35", "@Omen", "@Jett"], "keep": ["5", "4"], "part": ["1"], "limit": ["2"]},
    "ex3_bad": {"cited": [1, 9, 12], "line1": ["7", "6"], "ref": ["3"],
                "round:1": ["1:04", "A", "@@Sage", "@@Tejo", "@@Waylay"],
                "round:9": ["0:39", "A"],   # ruling 2: enemy arrivals (Killjoy / Clove / Waylay, +2.3 / +11.3 / +12.3 s) dropped
                "round:12": ["1:14", "A", "4.2", "@@Tejo"], "step": ["@Clove", "@Sage", "@Neon"], "part": ["4", "0"]},
    "ex3_good": {"cited": [13, 17, 20], "line1": ["6", "5"], "ref": ["4"], "label": ["138", "88"],
                 "round:13": ["1:17", "C"], "round:17": ["1:03", "A", "3.1", "23.1", "@@Harbor", "@@Reyna"],
                 "round:20": ["1:04", "B", "4.2", "6.2", "@@Sage", "@@Harbor"], "keep": ["8", "6"], "part": ["6", "5"]},
    "ex4_bad": {"cited": [18, 21, 22], "line1": ["15", "8", "3"], "ref": ["1"],
                "round:18": ["A 0", "B 3", "C 0", "1:29", "C"], "round:21": ["A 4", "B 1", "C 0", "1:26", "0:47"],
                "round:22": ["A 3", "B 0", "C 0", "1:00", "0:47"], "step": ["3", "@Chamber", "@Tejo"], "no_part": True},
    "ex4_good": {"cited": [1, 7, 12], "line1": ["12"], "ref": ["9"], "round:1": ["A 2", "B 2"], "round:7": ["A 1", "B 1"],
                 "round:12": ["A 2", "B 3"], "keep": ["8", "6"], "part": ["12", "8"]},
    "ex5_bad": {"cited": [13, 21, 24], "line1": ["13", "7"], "ref": ["5"], "label": ["222", "91"],
                "line2": ["12", "52", "10", "1"],
                "round:13": ["1:33", "6", "@Killjoy"], "round:21": ["1:02", "@Sova", "9", "2"],
                "round:24": ["1:14", "@Phoenix", "5"], "part": ["10", "2", "6"], "limit": ["13", "@Sage", "2"]},
    "ex6_bad": {"cited": [13, 16, 17], "line1": ["5", "4", "3", "2", "0"], "ref": ["3"], "label": ["70", "60"],
                # ruling 2: R13 arrivals (KAY/O / Killjoy / Neon at +10.8 / +14.8 / +18.8 s, 4 s apart), R16 KAY/O's
                # arrival +13.3 s and R17 Killjoy's arrival +20.9 s dropped; the players already on site stay (step 3)
                "round:13": ["1:08", "B", "5", "@Sage", "@Vyse"],
                "round:16": ["1:08", "A", "2", "@KAY/O"], "round:17": ["1:13", "B", "3", "@Vyse"],
                "budget": ["17.8", "9", "11"], "part": ["2", "1"]},
}


# Sentences an example round must keep (ruling 2 and the orchestrator's note a): the failure of the round, the facts a
# "correct play" step relies on, and (F15) the kinds on a "smoke and flash" good card. slot -> key suffixes, each
# group needs one match.
EXAMPLE_KEYS = {
    "ex1_good": {"round:12": [("exec_kinds", "exec_players")]},
    "ex6_bad": {"round:13": [("retake_head_anchors", "retake_head_anchors_n"), ("retake_no_util", "retake_alone_no_util")],
                "round:16": [("retake_alone_nosecond", "retake_alone_no_util"), ("retake_no_util", "retake_alone_no_util")],
                "round:17": [("retake_head_anchors", "retake_head_anchors_n"), ("retake_no_util", "retake_alone_no_util")]},
}


class ExampleTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.R = Renderer()
        cls.by_ex = {fx["example"]: fx for fx in fixtures("cards") if fx.get("example")}

    def test_examples_present(self):
        self.assertEqual(sorted(self.by_ex), sorted(EXAMPLES))

    def test_example_facts(self):
        for ex, want in EXAMPLES.items():
            fx = self.by_ex[ex]
            for lang in LANGS:
                names = fx["names"][lang]
                team = fx["id"].split(".")[2]
                texts = card_texts(self.R, lang, fx)
                cited = sorted({int(s.split(":")[1]) for s, _ in texts if s.startswith("round:")})
                self.assertEqual(cited, want["cited"], f"{ex} {lang}")
                if want.get("no_part"):
                    self.assertFalse([s for s, _ in texts if s == "part"], ex)
                for slot, facts in want.items():
                    if slot in ("cited", "no_part"):
                        continue
                    body = " ".join(final(t, names, lang) for s, t in texts if s == slot)
                    self.assertTrue(body, f"{ex} {lang}: no {slot}")
                    for fact in facts:
                        if fact.startswith("@@"):   # the other team
                            fact = names[f"{'Blue' if team == 'Red' else 'Red'} {fact[2:]}"]
                        elif fact.startswith("@"):
                            fact = names[f"{team} {fact[1:]}"]
                        self.assertIn(fact, body, f"{ex} {lang} {slot}: {fact!r} not in {body!r}")

    def test_example_keys(self):
        for ex, want in EXAMPLE_KEYS.items():
            fx = self.by_ex[ex]
            for lang in LANGS:
                for slot, groups in want.items():
                    keys = [k for s, k, _ in fx[lang] if s == slot]
                    for group in groups:
                        self.assertTrue(any(k.endswith(g) for k in keys for g in group), f"{ex} {lang} {slot}: {group} not in {keys}")


ARRIVAL_T = re.compile(r"\+(\d+(?:\.\d+)?)|\b(\d+):(\d\d)\b")
LISTS_KINDS = ("exec_kinds", "exec_players", "exec_kinds_missing", "exec_kinds_missing_both")


def arrival_seconds(seq):
    """The arrival times in a rendered "{{seq}}" list, on one axis: '+2.3' after the plant, '1:04' on the round timer."""
    return [float(m.group(1)) if m.group(1) else -(int(m.group(2)) * 60 + int(m.group(3))) for m in ARRIVAL_T.finditer(seq)]


class MemoTests(unittest.TestCase):
    """TA-3f: the four copy memos of the TA-3 review, each pinned on the fixtures (handoff/TA-3f-copy-freeze.md work 3)."""

    @classmethod
    def setUpClass(cls):
        cls.R = Renderer()
        cls.cards, cls.rounds, cls.synth = fixtures("cards"), fixtures("rounds"), fixtures("synthetic")
        cls.by_id = {fx["id"]: fx for fx in cls.cards + cls.rounds + cls.synth}

    def test_memo1_one_alive_retake(self):
        """replay.pane.retake_one_fix on 03a473ff Red R24: with one of us alive after the plant the pane has its own
        sentence and never says both "1 alive" and "wait for the last player"; the cards cite such rounds the same way."""
        n = 0
        for fx in self.rounds:
            for lang in LANGS:
                for v in fx[lang]["views"]:
                    if v.get("p") != "retake_together" or (v.get("facts") or {}).get("alive") != 1:
                        continue
                    n += 1
                    body = self.R.sents(lang, (v.get("what") or []) + (v.get("fix") or []))
                    last = "最后一个人" if lang == "zh-CN" else "last player"
                    self.assertNotIn(last, body, f"{fx['id']} {lang}")
                    self.assertIn("1 人活着" if lang == "zh-CN" else "1 alive", body, f"{fx['id']} {lang}")
        self.assertIn("round.03a473ff.Red.24.alive1_util", self.by_id)   # the "utility was there" branch
        self.assertGreaterEqual(n, 2 * 3)
        cited = 0
        for fx in self.cards:
            for lang in LANGS:
                for slot, key, p in fx[lang]:
                    if key == "assessment.round.retake_head" and p["alive"] == 1:
                        cited += 1
                        keys = [k for s, k, _ in fx[lang] if s == slot]
                        self.assertEqual({k.rsplit(".", 1)[1] for k in keys} & {"retake_alone_no_util", "retake_alone_nosecond",
                                                                                 "retake_alone_second"}, set(), fx["id"])
        self.assertGreater(cited, 0)

    def test_retake_util_fact_agrees_left_and_right(self):
        """TA-3f review F3: a round whose retake pane says utility was there (retake_last_fix_none) never says, in its
        moments column, that no utility of ours was recorded before the arrival (and the other way round)."""
        n = 0
        for fx in self.rounds:
            for lang in LANGS:
                d = fx[lang]
                mkeys = {k for m in d.get("moments") or [] for k, _ in m}
                for v in d["views"]:
                    if v.get("p") != "retake_together":
                        continue
                    vkeys = set(view_keys(v, "what", "fix"))
                    if "replay.pane.retake_last_fix_none" in vkeys:
                        n += 1
                        self.assertNotIn("replay.moment.arrival_util_none", mkeys, f"{fx['id']} {lang}")
        self.assertGreater(n, 0)

    def test_cover_list_counts_defense_rounds(self):
        """TA-3f review F2: def_setup_cover's denominator {{of}} is defense rounds in both languages, not "hits"."""
        en = json.loads((ROOT / "i18n/teamwork.en.json").read_text(encoding="utf-8"))["assessment"]["p"]["def_setup_cover"]
        self.assertNotIn("hits", en["bad"]["list"])
        self.assertIn("{{of}} defense rounds", en["bad"]["list"])

    def test_memo2_kinds_said_once(self):
        """ex2_bad R1 / R6: "rush with smoke recorded" and "had smoke recorded only after the entry" are one sentence."""
        merged = 0
        for fx in self.cards + self.synth:
            for lang in LANGS:
                if not isinstance(fx[lang], list):
                    continue
                by = {}
                for slot, key, _ in fx[lang]:
                    if slot.startswith("round:"):
                        by.setdefault(slot, []).append(key.rsplit(".", 1)[1])
                for slot, keys in by.items():
                    if "late_kinds" in keys:
                        self.assertEqual(set(keys) & set(LISTS_KINDS), set(), f"{fx['id']} {lang} {slot}: {keys}")
                    merged += "exec_kinds_late" in keys
        self.assertGreater(merged, 0)
        ex2 = next(fx for fx in self.cards if fx.get("example") == "ex2_bad")
        for slot in ("round:1", "round:6"):
            self.assertIn("assessment.round.exec_kinds_late", [k for s, k, _ in ex2["zh-CN"] if s == slot])

    def test_memo3_arrivals_in_order(self):
        """"先后到点" (and "one after another") only when every arrival is later than the one before (F11)."""
        n = 0
        for fx in self.cards + self.synth:
            for lang in LANGS:
                if not isinstance(fx[lang], list):
                    continue
                for slot, key, p in fx[lang]:
                    if key in ("assessment.round.them_arrivals", "assessment.round.retake_arrivals"):
                        ts = arrival_seconds(p["seq"])
                        self.assertGreater(len(ts), 1, f"{fx['id']} {key}")
                        self.assertTrue(all(b > a for a, b in zip(ts, ts[1:])), f"{fx['id']} {lang} {key}: {p['seq']}")
                        n += 1
        self.assertGreater(n, 0)
        same, later = self.by_id["synthetic.memo3.arrivals_same"], self.by_id["synthetic.memo3.arrivals_later"]
        for lang in LANGS:
            text = self.R.join(lang, [final(t, same["names"][lang], lang) for _, t in card_texts(self.R, lang, same)])
            self.assertEqual(hits(text, ["先后", "one after another", " apart"]), [], f"{lang}: {text}")
            self.assertEqual({k for _, k, _ in later[lang]} & {"assessment.round.them_arrivals", "assessment.round.retake_arrivals"},
                             {"assessment.round.them_arrivals", "assessment.round.retake_arrivals"})

    def test_memo4_no_smoker_with_ring(self):
        """band_no_smoker / replay.static.e_fix_smoke_*: a roster with no smoker still gets a legend for the dashed ring, and
        no text that assumes a smoker (TA-4b confirms the static selection at integration)."""
        smoker_only = {"replay.static.e_fix_smoke_ring", "replay.static.e_fix_smoke_plain", "replay.static.e_lim_ring",
                       "replay.static.e_t_band"}
        n = 0
        for fx in self.synth:
            if not fx["id"].startswith("synthetic.static_exec."):
                continue
            n += 1
            _, smoker, ring, _ = fx["id"].split(".")[1:]
            for lang in LANGS:
                keys = [k for _, k, _ in fx[lang]]
                mode = next(p["items"] for _, k, p in fx[lang] if k == "replay.static.e_mode")
                if smoker == "no_smoker":
                    self.assertEqual(set(keys) & smoker_only, set(), fx["id"])
                    self.assertNotIn(self.R.one(lang, "replay.static.e_mode_ring", {}), mode, fx["id"])
                if ring == "ring":   # the ring is drawn, so the legend and the limit say what it is
                    ring_mode = "replay.static.e_mode_ring" if smoker == "smoker" else "replay.static.e_mode_ring_no_smoke"
                    self.assertIn(self.R.one(lang, ring_mode, {}), mode, fx["id"])
                    self.assertIn("replay.static.e_lim_ring" if smoker == "smoker" else "replay.static.e_lim_ring_no_smoke",
                                  keys, fx["id"])
                else:
                    self.assertEqual({k for k in keys if "ring" in k}, set(), fx["id"])
        self.assertEqual(n, 12)
        fx = self.by_id["round.03a473ff.Blue.13.no_smoker"]
        self.assertIs(fx["zh-CN"]["smoker"], False)
        rk = [k for v in fx["zh-CN"]["views"] for k in view_keys(v, "right")]
        self.assertIn("replay.fix.ring_no_smoker", rk)
        self.assertIn("replay.fix.band_no_smoker", rk)

    def test_preview_has_no_one_plural(self):
        """Ruling 4: no "1 times" (and the like) anywhere in the English preview pages."""
        import importlib.util
        spec = importlib.util.spec_from_file_location("teamwork_preview", ROOT / "research" / "ai2" / "teamwork_preview.py")
        mod = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(mod)
        pages, _, n = mod.build_pages(FIX)
        self.assertGreater(n, 0)
        for fname in ("en.html", "side.html"):
            text = re.sub(r"<[^>]+>", " ", pages[fname])
            self.assertEqual([m.group(0) for m in ONE_PLURAL.finditer(text)], [], fname)


if __name__ == "__main__":
    unittest.main()
