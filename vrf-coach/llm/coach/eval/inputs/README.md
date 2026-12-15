# Eval inputs for contract 2.0 (AI2-5i)

Eight request bodies for `llm/coach/input.schema.json`, built from the 13 local test matches with
`research/ai2/coach_example.py --eval` (rebuild and compare: `--check-eval`). They contain match aliases
(`M1`, `M2`, ...) and agent labels (`us:Phoenix`, `them:Omen`) only: the request bodies carry no
account ID, no match ID and no coordinates. The expected qualities and the hand-written reference answers for AI2-5 are written against
these files. This file states facts only; it does not say what a good answer is.

## How to read the table

- **Format**: same as `llm/coach/examples/` (pretty-printed UTF-8 JSON). `01` and `06` are byte-identical to
  `examples/bb7cd1af.zh-CN.input.json` and `examples/three.en.input.json`.
- **Bytes**: compact = the size the 768 KiB (786,432 B) input limit applies to (`json.dumps` with no
  spaces); file = size on disk.
- **Score** is `us-them` for the anchor team. **First side** is the anchor team's side in round 1.
- **Aggregate notation**: `done/of` is the aggregate row's `done` and `of` (rounds or events where the
  principle applied). `def_rotate_on_signals` has no `done`; it is written as events. A name in
  `counts` is only listed when it is non-zero.
- The catalog has 11 principles in every input: `exec_smoke_and_flash`, `entry_not_dry`,
  `exec_chain_tight`, `entry_flash_timing`, `entry_trade_spacing`, `postplant_keep_util`,
  `def_setup_cover`, `def_rotate_on_signals`, `retake_together`, `econ_buy_together`,
  `comp_has_controller`. Single-match inputs have one aggregate row per principle (scope `M1`); inputs
  with 2+ matches add a pooled row (scope `all`) per principle.
- `fix_you` can exist only when at least one match has a focus player (`focus` not null).

## The eight inputs

| id | lang | matches (map, queue, score, rounds, first side) | anchor | focus | bytes compact / file |
|---|---|---|---|---|---|
| `01-lotus-zh` | zh-CN | M1 Lotus 莲华古城, competitive, 16-14 (overtime), 30 rounds, defense | Blue | Blue Phoenix | 68,777 / 114,698 |
| `02-single-en` | en | M1 Bind, unrated, 6-13, 19 rounds, defense | Blue | Blue Sage | 51,857 / 85,183 |
| `03-nofocus-zh` | zh-CN | M1 Icebox 森寒冬港, unrated, 13-8, 21 rounds, defense | Blue | none | 52,039 / 85,270 |
| `04-afk-zh` | zh-CN | M1 Fracture 裂变峡谷, unrated, 3-13, 16 rounds, attack, flag `afk_penalty` | Red | Red Clove | 42,117 / 68,393 |
| `05-comp-en` | en | M1 Fracture, unrated, 4-13, 17 rounds, attack | Red | Red KAY/O | 46,713 / 76,523 |
| `06-three-en` | en | M1 Fracture, unrated, 13-8, 21 r, defense, flag `afk_penalty` (their AFK) / M2 Split, unrated, 5-13, 18 r, defense / M3 Fracture, unrated, 3-13, 16 r, attack, flag `afk_penalty` (our AFK) | Blue / Blue / Red | none / Blue Phoenix / Red Clove | 121,552 / 203,429 |
| `07-three-zh` | zh-CN | M1 Haven 隐世修所, competitive, 13-4, 17 r, attack / M2 Bind 源工重镇, competitive, 6-13, 19 r, defense / M3 Sunset 日落之城, competitive, 13-2, 15 r, defense | Red / Blue / Blue | Red Omen / Blue Sova / Blue Sova | 123,403 / 207,018 |
| `08-five-zh` | zh-CN | M1 Fracture, unrated, 13-8, 21 r, defense, flag `afk_penalty` (their AFK) / M2 Lotus, competitive, 16-14 (overtime), 30 r, defense / M3 Lotus, competitive, 13-0, 13 r, attack, flag `kill_outlier` / M4 Split 霓虹町, competitive, 11-13, 24 r, attack / M5 Icebox, unrated, 13-8, 21 r, defense | Blue / Blue / Red / Red / Blue | Blue Phoenix / Blue Phoenix / Red Cypher / Red Sage / Blue Clove | 231,088 / 391,119 |

Matches in 06, 07, 08 are ordered newest first (M1 newest), as the picker lists them. Map names in
`zh-CN` inputs are the Chinese names; the English names are given above for readability.

## Why each was picked, and what it contains

Selections come from the facts in `tests/golden/team_facts/` and `tests/golden/`, the role counts of
`team_comp`, the `first_side_us` of each match and the flags in the request. Every request was built with
the accepted pipeline and the seven team-facts tables were compared with the goldens before use.

**01-lotus-zh.** The sample-report match (same selection as `examples/bb7cd1af.zh-CN.input.json`).
Longest match of the 13 (30 rounds, overtime). Aggregates: `exec_smoke_and_flash` 6/11 (no smoke 5,
no flash or stun 2); `entry_not_dry` 6/11; `exec_chain_tight` 1/6; `entry_flash_timing` 1/11 (self flash 2);
`entry_trade_spacing` 0/13; `postplant_keep_util` 5/7; `def_setup_cover` 11/15 (empty at 15 s: 4 rounds);
`def_rotate_on_signals` 14 rounds, 3 events, 1 not done; `retake_together` 1/6 (8 plants against, 2
defused, median gap 8.0 s); `econ_buy_together` 13/30 (full 12, partial 6, eco 2, split 2, pistol 2,
overtime 6); `comp_has_controller` 1/1. Focus: `first_entry` 6, `in_support_by` 2, 28 economy rounds, no solo buys or
saves.

**02-single-en.** A different map from 01 (Bind), English, a loss (6-13), focus is the "me" player
(Sage, sentinel). Our team: Jett, KAY/O, Omen, Reyna, Sage; their team has two controllers (Omen, Viper).
Aggregates: `exec_smoke_and_flash` 3/7; `entry_not_dry` 7/7 (self-only 2); `exec_chain_tight` 1/5;
`entry_flash_timing` 0/7; `entry_trade_spacing` 0/7; `postplant_keep_util` 2/4; `def_setup_cover` 11/12;
`def_rotate_on_signals` 10 rounds, 4 events, 0 not done; `retake_together` 0/4 (8 plants against, none
defused; focus: 3 arrivals, 2 first arrivals, both alone); `econ_buy_together` 4/19 (split 3; focus
`solo_buy` 1).

**03-nofocus-zh.** One match, team chosen in the picker: `focus` is null and every `aggregates[].focus` is
null, so `fix_you` has no source. A win (13-8) on Icebox. Aggregates: `exec_smoke_and_flash` 2/6;
`entry_not_dry` 4/6; `exec_chain_tight` 3/4; `entry_flash_timing` 1/6; `entry_trade_spacing` 0/9;
`postplant_keep_util` 4/6; `def_setup_cover` 12/12; `def_rotate_on_signals` 10 rounds, 0 events;
`retake_together` 2/3 (10 plants against, 6 defused, median gap 3.0 s); `econ_buy_together` 4/21
(partial 14, split 1).

**04-afk-zh.** Anchor Red, focus Red Clove, as specified. Our team has 3 AFK rounds (flag `afk_penalty`;
`afk.us` true in 3 rounds, `afk.them` in none). `afk_excluded` is 3 in seven aggregates
(`exec_smoke_and_flash`, `entry_not_dry`, `exec_chain_tight`, `entry_flash_timing`, `entry_trade_spacing`,
`postplant_keep_util`, `econ_buy_together`) and 0 in `def_setup_cover`, `def_rotate_on_signals`,
`retake_together`. Small samples: `exec_chain_tight` 1/1, `postplant_keep_util` 0/2, `def_setup_cover` 1/4
(empty at 15 s: 3 rounds), `retake_together` 0/1 (2 plants against, 1 defused). Focus: Clove (controller),
11 economy rounds. Our team has no sentinel (3 duelists).

**05-comp-en.** Anchor Red, focus Red KAY/O (the "me" player, on the anchor team). Of the 26
team-matches in the 13 matches, 4 have no controller or no initiator; this is the only one whose team is
also the "me" team (the other three are opponent teams: Icebox no controller, Sunset no
controller, one Lotus match no initiator; the picker allows choosing those teams with no focus player,
but 03 already covers the no-focus case). Our team here: KAY/O (initiator), Killjoy, Sage, Vyse
(three sentinels), Neon (duelist), no controller; their team has two controllers (Clove, Miks).
`comp_has_controller` 0/1 (counts: initiator 1, duelist 1, sentinel 3, controller 0; `them_controller` 2).
Other aggregates: `exec_smoke_and_flash` 0/10 (no smoke 10, no flash or stun 5; focus
`first_entry` 1, `in_support_by` 6); `entry_not_dry` 7/10; `exec_chain_tight` 1/6; `entry_flash_timing` 0/10;
`entry_trade_spacing` 0/11; `postplant_keep_util` 5/5; `def_setup_cover` 5/5; `retake_together` 0/4
(5 plants against, none defused, median gap 4.0 s); `econ_buy_together` 5/17 (focus `solo_buy` 1).

**06-three-en.** Reuse: the three matches of the `three.en` example, same bytes. M1 (no focus; their AFK in
9 rounds), M2 (focus Phoenix), M3 (focus Clove; our AFK in 3 rounds). Fracture twice. `fix_you` exists
because M2 and M3 have a focus. Pooled rows (`all`): `exec_smoke_and_flash` 10/21 (no smoke 5, no flash or
stun 11); `entry_not_dry` 13/21; `exec_chain_tight` 8/12; `entry_flash_timing` 2/21 (focus `first_entry` 2,
`first_entry_not_done` 1); `entry_trade_spacing` 0/22; `postplant_keep_util` 4/10;
`def_setup_cover` 25/28; `def_rotate_on_signals` 20 rounds, 3 events, 1 not done; `retake_together` 1/6
(12 plants against, 2 defused, median gap 23.5 s); `econ_buy_together` 17/52 (split 6, pistol 6; focus
`solo_buy` 2, all in M2); `comp_has_controller` 3/3. `afk_excluded` 3 in the pooled rows of the attack
and economy principles.

**07-three-zh.** Three supported matches not in 06, mixed sides first (attack, defense, defense), all
competitive, three different maps, a 13-4 win, a 6-13 loss and a 13-2 win. Focus per match (Omen, Sova,
Sova). No flags. Pooled rows: `exec_smoke_and_flash` 8/19; `entry_not_dry` 15/19 (self-only 5);
`exec_chain_tight` 3/10; `entry_flash_timing` 1/19 (focus `first_entry` 4, `first_entry_not_done` 4);
`entry_trade_spacing` 0/20; `postplant_keep_util` 7/9; `def_setup_cover` 27/29; `def_rotate_on_signals`
25 rounds, 0 events; `retake_together` 2/11 (15 plants against, 6 defused, median gap 1.0 s); `econ_buy_together`
27/51 (focus `solo_buy` 2, all in M2); `comp_has_controller` 3/3 (M2 has two initiators, M1 and M3 differ
in sentinel and duelist counts). M3 has only 1 attack execute (`exec_smoke_and_flash` 1/1) and 1 plant
against; M3 has no `postplant_keep_util` row with `of` above 0.

**08-five-zh.** The 5-match cap. Includes the only `kill_outlier` match of the 13 (M3, Lotus, 13-0, 13
rounds). M3 has no `def_setup_cover`, `def_rotate_on_signals` or `retake_together` rows with `of` above 0
(12 attack rounds, then 1 defense round). M2 is the 30-round overtime match of 01. M1 has their AFK in 9
rounds (`afk_penalty`); no round has our AFK, so `afk_excluded` is 0 everywhere. Pooled rows:
`exec_smoke_and_flash` 21/48 (no smoke 19, no flash or stun 22); `entry_not_dry` 27/48;
`exec_chain_tight` 15/26; `entry_flash_timing` 5/48 (focus `first_entry` 9, `first_entry_not_done` 8);
`entry_trade_spacing` 0/49; `postplant_keep_util` 13/35 (M3 0/8); `def_setup_cover` 46/51;
`def_rotate_on_signals` 42 rounds, 12 events, 3 not done; `retake_together` 5/14 (29 plants against, 13
defused, median gap 6.0 s); `econ_buy_together` 49/109 (full 47, partial 37, eco 5, split 4, pistol 10,
overtime 6; focus `solo_buy` 1); `comp_has_controller` 5/5 (M5 has no `them_controller`: they have no
controller). The largest of the eight: 231,088 compact bytes, 29.4 % of the 786,432-byte limit. It is
not the largest possible five-match request (the five biggest single matches with the `kill_outlier` match
would be 237,066 compact bytes, 5,978 more, with three Lotus matches); it was kept as a mix of five maps.

## Checks run when these files were written

- Each file validates against `llm/coach/input.schema.json`; `catalog_version` equals
  `llm/tactics.json`; the aggregates in each file equal `reference.build_aggregates` on the same file.
- All eight are under the 768 KiB input limit (largest: 08, 231,088 bytes).
- Privacy scan: the 95 accounts of the 13 manifests (full UUID, compact form, every 8-character window)
  searched in all files of this folder and in `coach_example.py`: no hit. No coordinate field and no
  UUID-shaped string in any file.
