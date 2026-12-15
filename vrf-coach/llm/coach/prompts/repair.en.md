The previous report failed local validation and is not included here. Regenerate one complete, valid JSON report from the original input JSON, following all rules in the system prompt.

Validation failure:
- Error code: `{{code}}`
- JSON path: `{{path}}`

Fix the failing check above while keeping every other requirement satisfied:
- `too_large` / `json`: return one compact, valid JSON object with no Markdown fences, no extra prose, no duplicate keys, and no NaN.
- `schema`: match `output.schema.json` exactly (`contract: "2.1"`, every key present, no extra keys, explicit `null` where nullable; strengths have no `replay`).
- `language`: set `language` to `"en"` and write every text field in English with no Chinese characters.
- `length`: keep every string non-empty and within its word limit; 2–4 `steps` per issue and 1–2 `keep` per strength; line breaks ONLY in an issue's `observed` (at most 6 lines). When E is not empty, write 1–3 issues and 1–3 `next_match` items.
- `unknown_id`: use only `principle` IDs present in the request's `catalog`.
- `consistency`: issues come only from E (the `issues` of the selected `assessment` row); when E is not empty, at least one issue must be from E.
- `evidence_unknown`: every tuple must be one listed in `verdicts` for that principle (or a `context` fact of that principle in an existing round); `round` is `null` only for match-unit principles.
- `evidence_polarity`: issue evidence comes from `not_done` in `verdicts`, strength evidence from `done`; never write a sentence about a round you could only cite with the wrong side.
- `evidence_too_few`: each issue needs at least `min_evidence.n` distinct `not_done` rounds (distinct matches for match-unit principles).
- `evidence_context_only`: `context` facts are extras only; include enough `not_done` tuples.
- `replay`: `replay`'s `(match, round)` must be in that issue's `evidence`, `fact` must belong to that principle, and the round must have a moment for it (`round: null` for match-unit principles).
- `digits`: every match, round, clock (`m:ss`), post-plant time (`+N.N`) and other number must come from that item's own evidence; a match and round written together must be one evidence tuple's pair; no computed numbers, no numbers from field names (the 15 in at15), no reference estimates, no collapse counts.
- `duplicate_principle`: every issue must use a distinct `principle`.
- `next_match`: when E is not empty, include 1–3 `next_match` items whose `issue` index points to a kept issue (`0` to `issues.length - 1`).
- `privacy`: mention nothing outside the input JSON; no UUIDs, account fragments, or external identifiers.

Return ONLY the repaired JSON object, with no commentary.
