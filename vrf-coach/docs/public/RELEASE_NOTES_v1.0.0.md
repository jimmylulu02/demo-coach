<!--
V1.0 release notes — one GitHub Release body, English first, then Chinese.
P6-1d: fill {{RELEASE_DATE}}; re-check each "Known issues" line against the release build; delete these comments (the release workflow refuses notes that still have a comment naming a step). The release workflow fills {{EXE_FILE_NAME}} and {{EXE_SHA256}} from the installer it built (vrf-coach/app/scripts/release-assets.mjs).
Signing: V1.0 is unsigned. Do not mention a signing application until it has been sent.
-->

# Demo Coach for Valorant 1.0.0

Released {{RELEASE_DATE}} · Windows 10 / 11 (x64) · first public release

Demo Coach reads your VALORANT replays on your computer and shows what to work on first. Free and open source (Apache-2.0).

## Download

| File | For | SHA-256 |
|---|---|---|
| `{{EXE_FILE_NAME}}` | Windows installer | `{{EXE_SHA256}}` |

**Signing:** This installer is not code-signed. Windows SmartScreen will show "Windows protected your PC". Check the SHA-256 above, then choose **More info → Run anyway**. See the README for details.

Download only from this page.

## What's in 1.0

- **Drop in replays.** One or more `.vrf` files, analyzed side by side on your computer (on the developer's Mac about 1.7 s per match, 13 matches in about 8 s; your computer may differ).
- **Scoreboard.** Pick players by agent, team and K/D/A (replays have no names) and mark yourself with ★.
- **Match report** with three tabs: Overview, Round review and AI coach.
- **Overview.** Aim, trigger discipline, duels, positioning and economy, compared with the other players in the same match. Clear problems, slight weaknesses and strengths, each with why it matters, how to fix it and the moments it happened.
- **Round review.** Both teams, every round: setup, execute timing, site, plant, defense and retake, plus the patterns of the match.
- **Team assessment.** Your team checked against tactical principles on your computer: "To fix" and "Done well", each with what happened, why it matters, what to do and the rounds involved. With ★ set, your own part is listed too; the round review can also switch to any selected player for their coordination with the team and the key rounds of the match.
- **Side-by-side round replay.** The actual round on the left (real agent portraits on the minimap, key moments highlighted and, at Standard and Detailed, paused, with narration) and the ideal on the right, simulated only when a rule found a checkable problem and only by re-timing the routes your team really took; otherwise the right side shows cues on the actual replay or a written comment.
- **Tactics detail level.** Simple / Standard / Detailed in Settings: changes how much the round review, patterns, narration and export say, never a number or a verdict. Detailed adds a coach view for every round.
- **2D round replay.** Every round on the minimap, with hover snapshots from the round review.
- **Combined report.** All eligible matches (2 or more) of the same account combined automatically; recurring problems first, with a match-by-match trend. Tick any 2–5 of them for a merged team assessment.
- **Export.** HTML or PDF, without account IDs or file paths.
- **Optional AI coach.** With your own Claude (Anthropic), DeepSeek or OpenAI key. Claude is the default; Claude and DeepSeek are marked "Tested" in the app, OpenAI "Untested" (see Known issues). Pick 1–5 matches; the AI coach builds on the local team assessment and writes the team problems to fix first, what went well, what to remember next match, and "Your part" when you marked yourself. Choose the model, the thinking effort (Claude and OpenAI; DeepSeek always runs with thinking on) and the detail level (Simple / Standard / Detailed). A confirmation dialog shows the provider, model, selected matches, the estimated cost when the app has a price for the model, and the full request first; one click is one paid request, with no automatic retries. Reports are kept on your computer and reopen for free (you can turn this off).
- **Languages and themes.** English and Chinese, dark and light theme. On first launch the app uses your system language (Chinese on a Chinese Windows, English otherwise); **中** / **EN** at the bottom of the sidebar switches it any time, and the app remembers your choice.

## Supported replays

- Competitive, Unrated and Swiftplay (Spike modes).
- Game versions up to 13.11 (replay reader vrfkit v0.8.0). Newer patches may need a Demo Coach update; the app tells you when it can't read a replay's version or a replay doesn't pass its data checks.

## Privacy

- Replays, account IDs and reports stay on your computer. No telemetry.
- The optional AI coach sends only anonymous tactical data you confirm (players named as "us" or "them" plus the agent, places by callout name; no account IDs, names or coordinates), to the provider you chose, with your key. Keys are stored in Windows Credential Manager.
- Updates are checked only when you press **Check for updates** in Settings → About: one request to this project's GitHub Releases, which GitHub may redirect to its download servers (GitHub sees your IP address and the time). The installer is a separate download, only after you choose **Install and restart**, and its release signature (separate from Windows code signing) is checked before anything is installed.
- Full details: [Privacy notice](https://github.com/jimmylulu02/demo-coach/blob/main/PRIVACY.en.md).

## Known issues and limits

- **Windows only.** There is no Mac release.
- **Unsigned installer.** SmartScreen warns before the first run; see above.
- **Uninstalling** with "Delete the application data" ticked deletes the app's two data folders, `%APPDATA%\io.github.jimmylulu02.democoach` and `%LOCALAPPDATA%\io.github.jimmylulu02.democoach`, with everything in them: settings, saved AI reports, the replay cache, and anything else you put there (a cache folder you chose inside them, reports you exported into them). Nothing outside these two folders is deleted, so a cache folder you chose elsewhere stays. Without the tick, both folders stay. API keys saved in Credential Manager always stay. Clear the cache and delete the keys in Settings first, and move reports you want to keep out of these folders; see "Uninstall" in the README.
- **Round review and 2D replay need map data.** On maps the app doesn't cover yet (such as a newly released map) the round review shows only score, plant and result per round, with no team assessment, no AI coach and no 2D replay. The personal report still works.
- **Blind spots:** no line of sight (crosshair placement is estimated from angles), no ability-use counts, no armor or ability purchases, no judgment of post-plant positions. See the README FAQ.
- Comparisons are with the same lobby only; there is no rank-based baseline yet. The team assessment's grey reference comes from a small test sample (13 matches) and only affects how prominently an item is shown.
- **AI coach:** the numbers and rounds are computed locally, but the text is written by AI and can be wrong. We tested Claude (Anthropic, default model Claude Sonnet 5.5) and DeepSeek (default model deepseek-flash, thinking on) on our 10 test cases and found no serious made-up facts, but not every report met our quality bar; OpenAI has not been tested. In our latest tests, a report typically took about 30 seconds with Claude and about 47 seconds with DeepSeek (up to about 70 seconds). In our latest tests about 1 report in 10 failed the app's own checks: you then get an error card instead of a report, and the call is still billed; you can regenerate, or send one repair request after its confirmation dialog (with an estimated cost for priced models). With OpenAI and DeepSeek the progress bar is a rougher estimate.

## Thanks

Replay reading is built on vrfkit (Apache-2.0). Full list: [Third-party notices](https://github.com/jimmylulu02/demo-coach/blob/main/THIRD_PARTY_NOTICES.en.md).

Demo Coach for Valorant isn't endorsed by Riot Games and doesn't reflect the views or opinions of Riot Games or anyone officially involved in producing or managing Riot Games properties. Riot Games, and all associated properties are trademarks or registered trademarks of Riot Games, Inc.

---

# Demo Coach for Valorant 1.0.0（中文）

发布日期 {{RELEASE_DATE}} · Windows 10 / 11（x64）· 第一个公开版本

Demo Coach 在你的电脑上读取 VALORANT 回放，告诉你最该先改什么。免费、开源（Apache-2.0）。

## 下载

| 文件 | 用途 | SHA-256 |
|---|---|---|
| `{{EXE_FILE_NAME}}` | Windows 安装程序 | `{{EXE_SHA256}}` |

**签名：** 这个安装包没有代码签名。Windows SmartScreen 会显示“Windows 已保护你的电脑”。先核对上面的 SHA-256，再点**更多信息 → 仍要运行**。详见 README。

只从本页面下载。

## 1.0 有什么

- **拖入回放。** 一个或多个 `.vrf` 文件，在你的电脑上同时分析（在开发者的 Mac 上每场约 1.7 秒，13 场约 8 秒；你的电脑可能不同）。
- **计分板。** 按英雄、队伍和 K/D/A 选择玩家（回放里没有名字），点 ★ 标出自己。
- **单场报告**有三个标签：概览、回合复盘、AI 教练。
- **概览。** 瞄准、扳机纪律、对枪、站位和经济，和同场其他玩家比较。明显问题、相对弱项和强项，每项都写了为什么重要、怎么改、发生在哪些时刻。
- **回合复盘。** 双方队伍的每个回合：铺垫、启动时间、打点、下包、防守和回防，以及整场的规律。
- **团队配合评估。** 在你的电脑上按战术原则检查你们队：“要改的”和“做到了”，每条都写了发生了什么、为什么重要、正确做法和相关回合。标了 ★ 时还会列出你自己的部分；回合复盘也可以切到任意一名选中玩家，看这名玩家和队伍的配合以及这场的关键回合。
- **每回合左右对照。** 左边是真实回合（真实英雄头像在小地图上移动，关键时刻高亮，标准和详细档会暂停，带讲解），右边是理想情况：只在规则查出能核对的问题时才模拟，而且只重新安排你们这回合真实走过的路线的时机；不能模拟时，右边在实际回放上加提示，或者只给文字点评。
- **战术分析详细程度。** 在设置里选简单 / 标准 / 详细：只改回合复盘、整场规律、讲解和导出写多少字，不改任何数字和判断。“详细”每回合还有“教练视角”。
- **2D 回合回放。** 在小地图上回放每个回合，回合复盘里悬停可以看当时的小地图快照。
- **综合报告。** 自动合并同一个账号的全部有效对局（2 场及以上）；反复出现的问题排在前面，显示逐场变化。还可以勾选其中 2–5 场，看合并后的团队配合评估。
- **导出。** HTML 或 PDF，不含账号 ID 和文件路径。
- **可选的 AI 教练。** 用你自己的 Claude（Anthropic）、DeepSeek 或 OpenAI key。默认是 Claude；App 里 Claude 和 DeepSeek 标“实测过”，OpenAI 标“未实测”（见已知问题）。选 1–5 场比赛，AI 教练在本地团队配合评估的基础上，写出最该改的团队问题、做得好的地方、下一场要记住的事，标了“我”时还有“你的部分”。可以选模型、思考强度（Claude 和 OpenAI 可选；DeepSeek 固定开着思考）和详细程度（简单 / 标准 / 详细）。发送前的确认框会显示服务商、模型、选了哪几场、预估费用（App 有这个模型的价目时）和完整请求；点一次就是一次付费请求，不会自动重试。报告保存在你的电脑上，重新打开不收费（可以关闭）。
- **语言和主题。** 中文和英文界面，深色和浅色主题。App 第一次打开时跟随系统语言（中文 Windows 上是中文，其他系统是英文）；侧栏底部的 **EN** / **中** 随时可以切换，App 会记住你的选择。

## 支持的回放

- 排位、非排位和快速模式（下包模式）。
- 游戏版本 13.11 及以前（回放读取程序 vrfkit v0.8.0）。游戏更新后可能需要更新 Demo Coach；读不了某场回放的版本、或者回放没通过数据核对时，App 会提示。

## 隐私

- 回放、账号 ID 和报告都留在你的电脑上。不收集使用数据。
- 可选的 AI 教练只发送你确认过的匿名战术数据（玩家用“我方 / 对方 + 英雄”称呼，位置用点位名；没有账号 ID、玩家名和坐标），发给你选的服务商，用你自己的 key。key 保存在 Windows 凭据管理器里。
- 只有你在“设置 → 关于”里点**检查更新**时才检查更新：向本项目的 GitHub Releases 发一次请求，GitHub 可能把它转到下载服务器（GitHub 能看到你的 IP 地址和时间）。安装包是另一次下载，只有你选了**安装并重启**才开始，安装前会先核对更新包的发布签名（与 Windows 代码签名不同）。
- 完整说明：[隐私说明](https://github.com/jimmylulu02/demo-coach/blob/main/PRIVACY.zh-CN.md)。

## 已知问题和限制

- **只有 Windows 版**，没有 Mac 版。
- **安装包没有签名。** 第一次运行前 SmartScreen 会警告，见上文。
- **卸载**时勾选“删除应用程序数据”，会把 App 的两个数据文件夹 `%APPDATA%\io.github.jimmylulu02.democoach` 和 `%LOCALAPPDATA%\io.github.jimmylulu02.democoach` 连同里面的一切删掉：设置、保存的 AI 报告、回放缓存，以及你放进去的其他东西（选在里面的缓存文件夹、导出到里面的报告）。这两个文件夹以外的东西都不会删，所以选在别处的缓存文件夹会留下。不勾选时两个文件夹都留下。保存在凭据管理器里的 API key 一定会留下。请先在设置里清空缓存、删除 key，并把想保留的报告移到这两个文件夹以外；见 README 的“卸载”。
- **回合复盘和 2D 回放需要地图数据。** 还没覆盖的地图（例如刚出的新地图）回合复盘只列出每回合的比分、下包和结果，没有团队配合评估，不能选给 AI 教练，也不能看 2D 回放。个人报告不受影响。
- **盲区：** 判断不了视线（预瞄用角度估算），不统计技能使用次数，看不到护甲和技能购买，不评价下包后的站位。见 README 的常见问题。
- 只和同场玩家比较，暂时没有按段位的基准。团队配合评估的灰字参考来自小样本测试（13 场），只决定一条显示得多显眼。
- **AI 教练：** 数字和回合由本地算出，但文字由 AI 写，可能说错。我们用 10 个测试用例实测过 Claude（Anthropic，默认模型 Claude Sonnet 5.5）和 DeepSeek（默认模型 deepseek-flash，开思考），没有发现严重的编造内容，但不是每份报告都达到我们的质量标准；OpenAI 还没有实测。在我们最近的测试里，生成一份报告一般 Claude 约 30 秒，DeepSeek 约 47 秒（最慢约 70 秒）。在最近的测试里，约 10 份里有 1 份没通过 App 自己的校验：这时你看到的是一张错误卡而不是报告，这次调用照样计费；可以重新生成，或者在确认框里看过预估费用（有价目的模型）后再发一次修正请求。用 OpenAI 和 DeepSeek 时进度条的估计更粗。

## 感谢

回放读取基于 vrfkit（Apache-2.0）。完整列表见[第三方声明](https://github.com/jimmylulu02/demo-coach/blob/main/THIRD_PARTY_NOTICES.zh-CN.md)。

Demo Coach for Valorant 未获 Riot Games 认可，不代表 Riot Games 或任何正式参与制作、管理 Riot Games 产品的人员的观点。Riot Games 及所有相关产品是 Riot Games, Inc. 的商标或注册商标。
