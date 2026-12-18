# Privacy notice — Demo Coach for Valorant

Applies to Demo Coach for Valorant version 1.0 and later until this notice changes. Last updated: December 18, 2026.

## In short

- Demo Coach analyzes your replays **on your computer**. Replay files, account IDs and reports are never uploaded.
- The app has **no telemetry**: no usage statistics, no crash reports, no analytics, no ads, no account.
- The **AI coach is optional**. It sends anonymous tactical data computed from the replays, never the replay or any account ID, and only when you press **Send and generate** after reviewing what will be sent and the estimated cost in a confirmation dialog. It goes to the AI provider you chose, with your own API key.
- Your API key is stored in the **operating system's keychain** (Windows Credential Manager), never in a file.
- **Updates are checked only when you press Check for updates.** The app never contacts GitHub by itself.

## What a replay contains

A VALORANT replay (`.vrf`) records the whole match: positions, shots, damage, utility and the account IDs of all ten players. It does not contain player names. Demo Coach therefore shows players by team, agent and stats, and never displays an account ID.

## What stays on your computer

Everything below is created only on your computer. None of it is sent anywhere by the app.

| What | Where | Why | How to remove it |
|---|---|---|---|
| Replay cache: intermediate files made while reading a replay. They contain the full replay data, including the ten account IDs. | The cache folder shown in **Settings → Cache** | Reading a replay takes time; the cache lets reports open again quickly. Completed exports are deleted after analysis unless you turn on **Keep replay cache**. | **Settings → Cache → Clear cache** |
| Settings: language, appearance, cache location, whether to keep the replay cache, replay map style, tactics detail level, AI provider and default model name, default detail level for AI reports, whether to keep AI reports, and the last page you opened (its address can contain that match's ID; it is only used to bring you back to that page next time). If you press ★ to mark yourself as "me", **your own account ID** is stored here so future replays select you automatically. | The app's settings file in your user profile | To remember your choices | **Settings → My account → Forget this account**; other settings can be changed at any time |
| Saved AI reports: the latest validated AI report for each set of matches and language, together with the exact request that was sent, the provider, model, thinking effort and detail level, the creation time, token counts, and a checksum of each replay file (to recognize which matches it covers; not an account ID). Never your key, never an answer that failed validation, the provider's raw response or how long a call took. At most 200 files; the oldest is removed first. | The app's local data folder | So reopening a report does not need a new paid request | Delete one report on the AI Coach page; or in **Settings → AI coach**, turn off **Keep AI reports on this computer**, or **Delete saved AI reports** |
| API keys | The operating system's keychain (Windows Credential Manager). You can also tick **Keep key in memory for this session only** (for example when the keychain is unavailable); the key is then gone when you close the app. A key is never saved in plain text. | To call the AI provider you chose | **Settings → AI coach**: delete the key |
| Exported reports (HTML or PDF) | Only where you save them | You asked for the file | Delete the file |

Exported reports contain no account IDs, match IDs, file names, folder paths or keys. Before an export or a saved AI report is written, the app scans it for every account ID in the replays involved and refuses to write it if one appears.

Clearing the replay cache does not delete saved AI reports; they are deleted separately in the AI settings.

## When the app uses the internet

The local analysis — scoreboard, reports, round review, 2D replay and export — works fully offline. Agent portraits and minimaps are packaged inside the app, so nothing is fetched while you use it. A PDF export is made on your computer by the app's own web view (on Windows, Microsoft Edge WebView2) and written straight to the file you chose; nothing is sent.

The app connects to the internet only in these cases:

### 1. The optional AI coach — only after you approve

Nothing is sent when you import a replay, select players, change the language, enter a key, open a report or pick matches. A request is made only like this:

1. You add your own API key for **Claude (Anthropic)**, **OpenAI** or **DeepSeek**.
2. On the AI Coach page on the left you press **New AI report** (or **New AI report for this match** in a match report's AI coach tab), pick 1–5 matches (for a match where you haven't marked yourself, you choose which team to analyze), adjust the model, the thinking effort (Claude and OpenAI; DeepSeek has no level to choose and always runs with thinking on) and the detail level if you like, and press **Generate**.
3. The app builds the request on your computer and shows a confirmation dialog: the provider and model, the thinking effort (when the provider has one), the detail level, the report language, the selected matches, the request size, an estimated cost (or, when the app has no price for the model, a note to check your provider's rates), a summary of what is sent, and the **complete request text** (JSON) with its SHA-256, which you can expand.
4. Only if you press **Send and generate** is that exact text sent, once, to the official address of the provider you chose (`api.anthropic.com`, `api.openai.com` or `api.deepseek.com`) over HTTPS. Any change to the settings while the dialog is open cancels the approval. There are no automatic retries and no other providers or proxies.
5. If the answer fails the app's local check, that call has been billed and the app tells you so. You can then choose to send **one** repair request: it carries the same data plus an error code and the place of the error generated by the app (never the rejected answer), and it has its own confirmation dialog.

**What the request contains** — anonymous tactical data derived from the 1–5 replays you picked:

- Match basics: map, mode, number of rounds, score, whether your team attacked or defended first, overtime, and two warnings ("AFK player", "Unusual match"). Matches are called M1, M2, … in the request.
- Players on both teams are called only "us" or "them" plus the agent (for example "us:Phoenix"), with the agent's name in your language and its role (for example Duelist). Never an ID or a player name.
- Round-by-round tactical facts: side, win or loss, buy type, AFK; the attacking team's execute (which site, round time, which kinds of utility, who entered when, whether the first player in had teammate support, the distance to the nearest teammate); the plant (site, time, utility after the plant); the defense (players per site at 15 seconds, players who left a site early, the retake); every kill (round time, who killed whom, at which callout, how far the player who died was from their nearest teammate, whether it was traded within 3 seconds). Times are round countdowns or "seconds after the plant", places are callout names, and distances are only between teammates, in metres.
- The results of the app's local team assessment: for each principle, the rounds where it was done and not done, and the local "To fix" and "Done well" lists.
- The list of tactical principles (each principle's description and the thresholds the local check uses).
- For a match where you marked yourself: a few counts about you in that match (for example whether you were one of the first two into the site, used utility on the hit or kept utility after the plant), and the number of rounds where your buy was out of step with your team.
- The instructions for the AI, the chosen detail level, and the format the answer must follow.

**What it never contains:** the replay file, account IDs (not even partial ones), player names, ranks, file names or folder paths, match IDs, the date of the match, coordinates or movement data. Your API key is sent only in the HTTPS authorization header to that provider, never in the request text. Before anything is sent, the app scans the full request for every account ID in the selected replays (full, without hyphens, and any 8-character fragment) and blocks the request if one is found; it checks again before a report is saved.

**What happens to the answer.** The app checks the AI's answer on your computer (format, language, and whether the rounds and numbers it cites match the data that was sent). A report that passes is shown to you and kept on your computer as described in the table above (you can turn this off). An answer that fails is not shown, not saved and not logged.

**The provider's own rules apply.** The request goes to your account with that provider and is billed to you. How long the provider keeps requests, and whether it uses them, depends on that provider's terms and your account settings — Demo Coach cannot promise anything about it. The provider can also see your IP address, as with any internet request.

**Test connection** in Settings first shows what it will send; only after you tick the confirmation and press **Approve and send once** does it send a fixed short test message that contains no game data, with your key, to the provider you chose. Providers may bill it as a small request.

### 2. Updates — only when you press "Check for updates"

The app never checks for updates by itself: not at start-up and not on a timer. When you press **Check for updates** in Settings → About, it sends one request for the latest version's update information (`latest.json`) to this project's GitHub Releases page (https://github.com/jimmylulu02/demo-coach/releases). GitHub may redirect that request to its download servers, and the app follows the redirect; it is still the same check. The request contains no replay data, account IDs, reports or keys. Like any internet request, GitHub sees your IP address and the time; GitHub's own privacy statement applies.

If a newer version exists, the app shows its version number and release notes. Downloading the installer is a separate request, made only after you choose **Install and restart**; it also goes to GitHub Releases and may be redirected to GitHub's download servers. The app checks the update's release signature first (separate from Windows code signing) and installs nothing if the check fails. **Not now** downloads nothing.

Installers are published only on that Releases page. Downloading one yourself likewise sends no replay data, account IDs, reports or keys.

### 3. Installing — the WebView2 runtime from Microsoft

The app's window is drawn by Microsoft Edge WebView2, which Windows 11 already includes. If it is missing (possible on Windows 10), the Demo Coach installer downloads Microsoft's WebView2 installer from Microsoft and runs it. This is done by the installer, not by the app, and sends nothing about you or your replays; Microsoft sees your IP address, as with any download. WebView2 is a Microsoft component that Windows keeps up to date; Microsoft's privacy statement applies to it.

## What Demo Coach does not do

- No telemetry, analytics, crash reporting or advertising.
- No account, sign-in or cloud storage.
- It does not read, modify or run alongside the game. It reads only the replay files you choose.
- It does not use the Riot Games API and does not contact Riot Games.

## Your choices

- You can use every local feature without an API key and without an internet connection.
- You can delete the cache, your remembered account, saved AI reports and keys in Settings at any time.
- Replays contain other players' account IDs. If you share a `.vrf` file with someone, you share those too. Screenshots and exports from Demo Coach do not show account IDs.

## Source code

Demo Coach is open source under the Apache-2.0 license. You can check everything in this notice in the source code: https://github.com/jimmylulu02/demo-coach.

## Questions and changes

Questions about privacy: use the [GitHub feedback form (public)](https://github.com/jimmylulu02/demo-coach/issues/new/choose). The form is public — anyone can read it. Please don't post personal details there or attach replay files (they contain other players' account IDs). If what the app sends or stores changes, this notice and the release notes will say so before that version is released.
