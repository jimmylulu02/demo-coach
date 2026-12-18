<!-- Public repository README (English). The sync script copies this to README.md at the root of the public repository (with the screenshots folder); links use the public repository's root file names. Chinese version: README.zh-CN.md. -->

# Demo Coach for Valorant

**Drop in your VALORANT replays and see what to work on first.** Demo Coach reads `.vrf` replay files on your computer, compares you with the other players in the same match, and shows your clearest problems and your strengths. It reviews both teams round by round with a team assessment (what went well, what to fix), replays every round on a 2D minimap, and sets the actual round side by side with the ideal. An optional AI coach, using your own API key, writes team tactics coaching on top of the team assessment.

> **Not released yet.** Version 1.0.0 is being tested on Windows. There is no download until the release.
<!-- P6-1d: remove this notice when v1.0.0 is published. -->

Free and open source (Apache-2.0). Windows. English and Chinese.

[中文说明](README.zh-CN.md) · [Download](https://github.com/jimmylulu02/demo-coach/releases/latest) · [Privacy](PRIVACY.en.md) · [Legal notice](DISCLAIMER.en.md)

> Demo Coach for Valorant isn't endorsed by Riot Games and doesn't reflect the views or opinions of Riot Games or anyone officially involved in producing or managing Riot Games properties. Riot Games, and all associated properties are trademarks or registered trademarks of Riot Games, Inc.

![Import: drop one or more .vrf replays; the analyzed matches are listed on the left](screenshots/01-import.png)

![Match report: problem cards with "you vs. this lobby" bars and the moments they happened](screenshots/02-match-report.png)

![Combined report: the problems that keep coming back across matches, with a match-by-match trend](screenshots/03-combined-report.png)

![AI coach report: team problems to fix, what went well, what to remember next match](screenshots/04-ai-coach.png)

![Side-by-side round replay: the actual round on the left, the ideal on the right](screenshots/05-round-replay.png)

## What it does

- **Reads replays locally.** Drop one or more `.vrf` files; several are analyzed at the same time. Nothing is uploaded.
- **Pick who to analyze.** Replays have no player names, so the scoreboard shows agent, team and K/D/A. Tick the players you want and press ★ to mark yourself; your next replays select you automatically.
- **Match report.** Your numbers compared with the other players in the same match, grouped into:
  - **Aim** — headshot rate, accuracy, first-shot accuracy, crosshair placement, flicks versus small adjustments, what happens after a missed first shot.
  - **Trigger discipline** — shooting while moving, shooting before you have fully stopped, sprays that are too long for the range.
  - **Duels** — opening duels, trades, deaths without shooting back, duel win rate, time to kill.
  - **Positioning** — isolated deaths, early deaths on attack, distance to your nearest teammate when you die.
  - **Economy** — buying out of step with your team.

  Each problem shows why it matters, how to fix it, and the moments in the match where it happened.
- **Combined report.** All eligible matches (2 or more) of the same account combined automatically: problems that keep coming back come first, with a match-by-match trend. Inside it, **Merged assessment** lets you tick 2–5 matches to see their team assessment merged.
- **Round review.** For both teams and every round: setup before the execute, execute time, site, plant, defense and retake, and the patterns across the match. The round table only records what happened; the team assessment above it says what went well and what didn't.
- **Team assessment.** Your team is checked on your computer against a set of tactical principles (for example "Smoke and flash the hit", "Close enough to trade", "Retake together") and sorted into "To fix" and "Done well". Each one says what happened, why it matters and what to do, with the rounds involved. If you marked yourself, the assessment also lists your part separately. The round review can also switch to any selected player, showing their coordination with the team and the key rounds of the match (clutches, opening kills, first deaths and more).
- **Side-by-side round replay.** On the left, the actual round: real agent portraits move on the minimap, key moments are highlighted (and pause automatically at the Standard and Detailed levels), with a short narration. On the right, the ideal: a simulation appears only when a rule found a problem that can be checked, and it only re-times the routes your team really took in that round. It doesn't move the opponents or simulate the result; when no simulation is possible, the right side adds cues to the actual replay or gives a written comment only.
- **Tactics detail level.** Choose **Simple / Standard / Detailed** in Settings. It changes only how much the round review, the match patterns, the side-by-side narration and the export say, never a number or a verdict. Detailed adds a coach view you can open on every round.
- **2D round replay.** Every round on the minimap with players, facing, shots, utility, kills and the Spike. Step from event to event or play it back.
- **Export.** Save a report as HTML or PDF. Exports contain no account IDs or file paths.
- **Optional AI coach.** With your own key for Claude (Anthropic), DeepSeek or OpenAI. Claude is the default and recommended. Claude and DeepSeek are marked **Tested**: we ran our AI coach tests on their default models and found no serious made-up facts, though not every report met our quality bar. OpenAI is marked **Untested**. Pick 1–5 matches and the AI coach builds on the local team assessment: the team problems to fix first, what went well and what to remember next match, plus "Your part" for matches where you marked yourself. You can choose the model, the thinking effort (Claude and OpenAI; DeepSeek has no level to choose and always runs with thinking on) and the detail level (Simple / Standard / Detailed). You see the exact request, and an estimated cost for priced models, before anything is sent; reports are kept on your computer, so reopening one is free. See [What the AI coach sends](#what-the-ai-coach-sends).
- **English and Chinese**, dark and light theme. On first launch the app uses your system language (Chinese on a Chinese Windows, English otherwise); the **中** / **EN** button at the bottom of the sidebar switches the language any time, and the app remembers your choice.

## Download and install

1. Go to the [latest release](https://github.com/jimmylulu02/demo-coach/releases/latest) on this repository's GitHub Releases page. This is the only official download location.
2. Download the installer (one `.exe` file).
3. Run it (version 1.0 is unsigned, so Windows SmartScreen will warn — see below). It installs for your Windows user only and needs no administrator rights. If the Microsoft Edge WebView2 Runtime is missing, the installer downloads it from Microsoft first (see [System requirements](#system-requirements)).
4. To update later, press **Check for updates** in Settings → About. The app never checks by itself. Each press asks this project's GitHub Releases once for the latest version's information; GitHub may pass that request on to its download servers. GitHub sees your IP address and the time; no replays, account IDs, reports or keys are sent. The new installer is a separate download that starts only after you choose **Install and restart**.

### "Windows protected your PC"

Version 1.0 is **not code-signed**. Windows SmartScreen therefore shows "Windows protected your PC" for a file it hasn't seen often. To install anyway, click **More info**, check the file name, then **Run anyway**.

Each release says whether its installer is signed. Even a signed installer can show this warning for a while, until its signature has built up reputation.

### Check your download

Before you click **Run anyway**, make sure the file is the one published here:

1. You downloaded it from `github.com` on this repository's Releases page, not from a mirror, a video description or a chat message.
2. Its SHA-256 checksum matches the one in the release notes. In PowerShell:

   ```powershell
   Get-FileHash "$env:USERPROFILE\Downloads\<installer file name>" -Algorithm SHA256
   ```

   Compare the `Hash` value with the release notes, character by character. If it differs, don't run the file and please open an issue.

## System requirements

- Windows 10 or Windows 11, 64-bit (x64).
- Microsoft Edge WebView2 Runtime, which draws the app's window. Windows 11 already includes it. If it is missing (possible on Windows 10), the installer downloads and installs it from Microsoft, which needs an internet connection.
- Disk space: about 70 MB for the app. The replay cache needs more for each imported replay; you can clear it in Settings → Cache.
- An internet connection is needed only to download the app, for the WebView2 download when it is missing, when you press **Check for updates** (and install an update), and for the optional AI coach. Everything else works offline.
- No Mac release in 1.0. VALORANT itself runs only on Windows.

<!-- P6-1d: after the Windows 11 test run passes, add "Tested on Windows 11." to the first line above; add Windows 10 if it is tested there too. -->
<!-- P6-1d: 70 MB is the sum of the files in the first Windows installer (67.4 MB); confirm it with step A12 of the Windows test, then delete this comment. -->

## Uninstall

1. Optional, first: in **Settings → Cache** press **Clear cache** (the replay cache holds the replays' data, including the ten players' account IDs), and in **Settings → AI coach** delete your API key.
2. In Windows, open **Settings → Apps → Installed apps**, find **Demo Coach for Valorant** and choose **Uninstall**.
3. Ticking **Delete the application data** deletes the app's two data folders, `%APPDATA%\io.github.jimmylulu02.democoach` and `%LOCALAPPDATA%\io.github.jimmylulu02.democoach`, with everything inside them: your settings, saved AI reports, the replay cache (by default the `cache` folder there) and the app window's data, and also anything else you put there, such as a cache folder you chose inside them or reports you exported into them. Nothing outside these two folders is deleted. Move any report you want to keep out of these folders before you tick it.

What can stay on your computer afterwards:

- Without that tick: both folders above, with your settings, saved AI reports, the replay cache and the app window's data. Delete the two folders to remove them.
- With or without the tick: a cache folder you chose yourself in Settings → Cache somewhere outside these two folders. Clear it in the app first, or delete the folder.
- Any API key you didn't delete in the app: open **Credential Manager → Windows Credentials** and remove every entry whose name ends in `io.github.jimmylulu02.democoach` (one for each AI provider you saved a key for).
- Exported reports saved outside these two folders stay where you saved them.
<!-- P6-1d: check on Windows that the uninstaller leaves exactly these (with and without the tick) and the Credential Manager entry names. Put a marker file and an exported report inside and outside the two folders (and choose a cache folder inside %LOCALAPPDATA%\io.github.jimmylulu02.democoach once and outside it once), uninstall with and without the tick, and check which remain. -->

## How to get a replay (`.vrf`) file

1. In VALORANT, after a match, press **Download** on the post-game screen, or download the match from your match history (Career).
2. The game saves the file on your computer in its `demo` folder. The quickest way to find it: search for `*.vrf` in File Explorer.
3. Drag the file into Demo Coach, or use **Choose files**.

Notes:

- Replays are available for Spike modes such as Competitive, Unrated and Swiftplay. Demo Coach analyzes these three; Deathmatch and other modes without the Spike are not supported.
- According to Riot's [Replays FAQ](https://support.riotgames.com/zh-cn/valorant/gameplay/replays-faq-pro-tips), replays are available only for the current patch cycle. Download a match soon after you play it.
- A new game patch can change the replay format. If Demo Coach says it can't read a replay's game version yet, a Demo Coach update is needed. The same goes when it says a replay didn't pass its data checks; if an update doesn't help, please send feedback.

## How to use it

1. **Import**: drop one or more replays.
2. **Scoreboard**: tick the players you want reports for; press ★ on yourself.
3. **Report**: three tabs. **Overview** has the summary and problem cards; **Round review** has the team assessment and the round table — **Open in round review** on a card, or a round number in the **Side by side** row under **Round by round**, opens that round side by side; clicking a round in **Round by round** or **▶ round number** in the round table opens the 2D replay; **AI coach** lists the AI reports that include this match.
4. **Combined report**: available once the same account is in two or more replays; it combines all eligible matches of that account automatically. Inside it, **Merged assessment** lets you tick 2–5 matches for a merged team assessment.
5. **Export** or, if you want, **AI coach** (add a key in Settings first): on the AI Coach page on the left press **New AI report** (or **New AI report for this match** in a match report's AI coach tab), pick your matches and confirm the send.

## What the AI coach sends

The AI coach is optional. Every local feature works without it.

- It sends a request **only when you press "Send and generate"** in a confirmation dialog that shows the provider, the model, the thinking effort (when the provider has one), the detail level, the language, the selected matches, the request size and an estimated cost (for priced models). The complete request (JSON) can be expanded in the same dialog. One click is one paid request; there are no automatic retries.
- If the AI's answer fails the app's local check, the app tells you the call was billed. You can then choose to send **one** repair request; it has its own confirmation and is billed again.
- It goes only to the provider you chose, with **your own API key**, billed to your account with that provider.
- It contains **only anonymous tactical data computed from the replays**, for the 1–5 matches you picked: map, mode and score; for each round the buy types, the execute and site hit, the plant, the defense setup, rotations and retakes, kills and trades (time, who killed whom, at which callout); the results of the local team assessment; the list of tactical principles; and for matches where you marked yourself, a few counts about you (for example whether you were one of the first two into the site, or used utility on the hit). Players are named only as "us" or "them" plus the agent, and places only by callout name.
- It never contains the replay file, account IDs, player names, ranks, file names, match IDs, dates, coordinates or movement data.
- Your key is stored in the system keychain (Windows Credential Manager), never in a file; you can also keep it only in memory for the current session.
- The provider's own data policy applies to what you send.

Details: [Privacy notice](PRIVACY.en.md).

## FAQ

**What does "compared with this lobby" mean?**
Every number is compared with the other players in the same match, not with a rank or a global average. The lobby value is the middle value (median) of the other players who have enough data for that number. A "clear problem" means you are well behind your lobby; a "slight weakness" means you are somewhat behind — in a strong lobby that can still be a good number. A "strength" means you are clearly ahead. The app has no rank-based baseline.

**Why is a number missing or not ranked?**
- **Too little data.** Each number needs a minimum sample (for example enough duels, shots with a weapon type, or rounds). One match often isn't enough for opening duels, sidearms or snipers; the combined report adds matches together.
- **Unusual view data.** If a player's aim data doesn't match their hits (shots that hit while the crosshair pointed far away), their aim and trigger numbers are not ranked. The report says so.
- **Unusual match.** If someone got 2.5 or more kills per round, comparisons are unreliable. The match report is still shown, but the match is left out of the combined report.
- **AFK player.** If someone was penalized for being AFK, economy numbers are affected.
- **Shotguns** count for accuracy but not for headshot rate or crosshair placement.
- **Iso's ultimate duel** has no usable positions in the replay, so that time is skipped.

**Why is there no round review for my map?**
The round review and the 2D replay both need data for the map (callouts and minimap). On a map that is new or not covered yet, the round review shows only the score, plant and result per round, there is no team assessment, the match can't be selected for the AI coach, and there is no 2D replay. Your personal report is not affected.

**How does the team assessment decide what is good or bad?**
Each tactical principle has a fixed rule that is checked on your computer. Most principles are coaching rules of thumb, not measured pro averages. The grey note next to a card is a small test reference (13 matches), not a rank baseline; it only decides how prominently an item is shown, never whether it is good or bad. In those 13 matches these habits showed no clear link to winning rounds (small sample): they are accepted good habits, not a formula that guarantees wins.

**What can't Demo Coach see? (blind spots)**
- **No map geometry, so no line of sight.** It can't tell when an enemy became visible on your screen. Crosshair placement is therefore estimated from the angle between your crosshair and the enemy at the start of a fight.
- It can't tell useful shots through walls or smoke from wasted bullets, so "shooting with no enemy near" is not judged.
- It can't judge whether a post-plant position was good.
- It doesn't count how often you used each ability, and there is no armor or ability purchase detail. Economy can't see a team plan such as letting one player buy an Operator.
- Who fired first in a duel is not measured: both sides usually fire within a quarter of a second of each other.
- It can't hear comms or know your plan: a player who left a site early may have been called away, and a player off on their own may have been lurking.
- Numbers show what happened together with a result, not proof of the cause. In an AI coach report the numbers and rounds are computed locally by the app; the text is written by AI and can be wrong. When in doubt, open the replay.

**Can this get my account banned?**
Demo Coach only reads replay files you choose. It doesn't run with the game, read game memory or change game files. It can't speak for Riot's anti-cheat or account rules.

**Does it upload my replays?**
No. Replays are analyzed on your computer. No match data leaves it unless you approve an optional AI coach request (sent to the provider you chose); pressing **Check for updates** asks GitHub Releases for the latest version (no match data is sent). See the [Privacy notice](PRIVACY.en.md).

**How much does the AI coach cost?**
You pay your provider directly. The match picker and the confirmation dialog both show an estimate for that one request; your provider's billing is what counts. Estimates exist only for the models the app has prices for (such as each provider's default model); for other models, including one you type in yourself, the app says there is no cost estimate, so check your provider's rates before sending. More matches, a higher detail level and a higher thinking effort cost more (DeepSeek has no thinking effort to choose). Change the provider and default model in Settings; the model, thinking effort and detail level can also be adjusted each time you generate. Reopening a saved report is free, and the app warns you if the same matches already have one. In our latest tests, one report typically took about 30 seconds with Claude Sonnet 5.5 and about 47 seconds with DeepSeek (up to about 70 seconds).

**Why does Windows warn me when I install it?**
See ["Windows protected your PC"](#windows-protected-your-pc).

**Can I share my replay with a friend for analysis?**
Yes, but a `.vrf` file contains the account IDs of all ten players. Screenshots and exports from Demo Coach don't.

## Feedback and bugs

Send suggestions and bug reports using the [GitHub feedback form (public)](https://github.com/jimmylulu02/demo-coach/issues/new/choose). Please include the app version (Settings → About), what you did and what you expected. The form is public: don't post personal details, and **don't attach `.vrf` files** — they contain other players' account IDs. Screenshots and exported reports are fine. You can also copy the link in the app under Settings → Support & feedback.

## Build from source

You only need this to change the code; the installer above is the normal way to get the app. More detail is in [vrf-coach/app/README.md](vrf-coach/app/README.md).

- **Tools:** Git, Node.js (the version in `vrf-coach/app/.nvmrc`), Rust 1.86.0 (`rustup toolchain install 1.86.0`) and Python 3 (some tests use it). On Windows, Visual Studio 2022 Build Tools with "Desktop development with C++" and `git config --global core.longpaths true`. The app can also run on macOS for development, which needs Xcode 16.2 (macOS 15.2 SDK) with `SDKROOT` set (see `vrf-coach/app/README.md`).
- **Build the Windows installer**, from the repository root:

  ```sh
  node vrf-coach/app/scripts/run.mjs setup
  node vrf-coach/app/scripts/run.mjs tauri build --bundles nsis -- --locked
  ```

  `node vrf-coach/app/scripts/run.mjs tauri dev` runs the app with live reload instead.
- **Where things go:** dependencies and build output are kept out of the checkout, in `VRF_COACH_HOME` (default `%LOCALAPPDATA%\vrf-coach` on Windows, `~/.vrf-coach` on macOS); the installer ends up in its `cargo-target/release/bundle/nsis`.
- **Replay reader:** the build compiles **vrfkit** from the source and commit pinned in `vrf-coach/scripts/vrfkit.lock` and puts it next to the app.
- **Riot images:** agent portraits and minimaps are downloaded from valorant-api.com during the build and are never stored in the repository. Set `DC_RIOT_IMAGES=0` to build without them (the app then shows map outlines and letters).
- **Checks:** `node vrf-coach/app/scripts/ci.mjs all` runs what CI runs. After changing dependencies, `node vrf-coach/app/scripts/third-party.mjs` regenerates the third-party list.
- Your own builds are not signed and do not produce updater files.

## License

Demo Coach's own code and texts are licensed under the [Apache License 2.0](LICENSE); see also [NOTICE](NOTICE). Third-party components keep their own licenses: see [Third-party notices](THIRD_PARTY_NOTICES.en.md), the [component list](THIRD_PARTY_LIST.md) and the [license texts](THIRD_PARTY_LICENSES.txt). The app shows the same texts offline in Settings → About.

Agent portraits and minimaps are **Riot Games assets**. They are not in this repository, are downloaded at build time, and are **not** covered by the Apache-2.0 license. See the [Legal notice](DISCLAIMER.en.md).

Demo Coach for Valorant isn't endorsed by Riot Games and doesn't reflect the views or opinions of Riot Games or anyone officially involved in producing or managing Riot Games properties. Riot Games, and all associated properties are trademarks or registered trademarks of Riot Games, Inc.
