上一次生成的报告没有通过本地校验，这里不附带被拒的内容。请严格按照系统提示词和原始输入 JSON，重新输出一份完整、合法的 JSON 报告。

本次失败信息：
- 错误码：`{{code}}`
- 位置：`{{path}}`

请针对上面的错误码修正，同时保证其余规则全部满足：
- `too_large` / `json`：只输出一个紧凑、合法的 JSON 对象，不加 Markdown 代码围栏或多余文字，不出现重复键或 NaN。
- `schema`：严格符合 `output.schema.json`，`contract` 固定 `"2.1"`，每个键都要有，不加多余字段，可空字段显式填 `null`；亮点没有 `replay`。
- `language`：`language` 必须等于输入的 `"zh-CN"`，每个文本字段都用简体中文并包含汉字。
- `length`：每段文字非空、在字数上限内；每个问题 2–4 条 `steps`，每个亮点 1–2 条 `keep`；只有问题的 `observed` 可以换行（最多 6 行）。E 不为空时写 1–3 个问题和 1–3 条 `next_match`。
- `unknown_id`：`principle` 只能填输入 `catalog` 里有的原则 ID。
- `consistency`：问题只能来自 E（选定那一行 `assessment` 的 `issues`）；E 不为空时至少要有一个来自 E 的问题。
- `evidence_unknown`：每条证据都要是 `verdicts` 里这条原则列出的（或者这条原则在已有回合里的 `context` 事实）；只有整场原则的 `round` 为 `null`。
- `evidence_polarity`：问题的证据从 `verdicts` 的 `not_done` 里挑，亮点的从 `done` 里挑；不要写只能靠错误一边的证据才能引用的回合。
- `evidence_too_few`：每个问题至少有 `min_evidence.n` 个不同的 `not_done` 回合（整场原则是不同的场）。
- `evidence_context_only`：`context` 事实只作补充，要补足 `not_done` 证据。
- `replay`：`replay` 的（场，回合）必须在这个问题的 `evidence` 里，`fact` 属于这条原则，而且这一回合有它的时刻（整场原则 `round` 为 `null`）。
- `digits`：正文里每个场次号、回合号、倒计时（`m:ss`）、下包后时间（`+N.N`）和其他数字都只能来自这个条目自己的证据；场和回合写在一起时必须是同一条证据的（场，回合）；不自己算数，不写字段名里的数（如 at15 的 15），不写参考估计和崩盘回合数。
- `duplicate_principle`：每个问题用不同的 `principle`。
- `next_match`：E 不为空时保留 1–3 条 `next_match`，`issue` 必须指向留下的问题（从 `0` 开始）。
- `privacy`：只用输入 JSON 里的内容，绝不输出 UUID、账号片段或输入以外的信息。

只输出修正后的完整 JSON 对象，不要附加任何解释。
