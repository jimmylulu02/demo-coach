<!--
Release notes template — one GitHub Release body, English first, then Chinese.
How to use: copy this file to RELEASE_NOTES_v<version>.md, fill every {{…}} except {{EXE_FILE_NAME}} and {{EXE_SHA256}} (the release workflow fills those from the installer it built), delete sections that are empty, delete these comments.
Rules:
- Facts only; every claim must match the code of this release.
- If what the app sends or stores changes, say so under "Privacy" and update PRIVACY.*.md before release. Otherwise keep the line "No change".
- Never write or imply that Riot Games approved, reviewed or endorsed the app.
- No account IDs, file paths, names or other personal details, including in screenshots.
- Checksums: SHA-256 of each file exactly as uploaded to this release.
-->

# Demo Coach for Valorant {{VERSION}}

Released {{RELEASE_DATE}} · Windows (x64)

## Download

| File | For | SHA-256 |
|---|---|---|
| `{{EXE_FILE_NAME}}` | Windows installer | `{{EXE_SHA256}}` |

**Signing:** This installer is not code-signed. Windows SmartScreen will show "Windows protected your PC"; see the README and check the SHA-256 above before you run it.
<!-- Keep this sentence while releases are unsigned. Once a release is signed, replace it with "This installer is signed by {{SIGNER}}." Never mention a signing application before it has been sent. -->

Download only from this page. How to check the file: README → "Check your download".

## New

- {{Short sentence a player understands: what they can do now.}}

## Improved

- {{…}}

## Fixed

- {{What was wrong, in the player's words, and that it is fixed.}}

## Game versions

- Reads replays up to game version {{LATEST_SUPPORTED_BUILD}} (replay reader vrfkit {{VRFKIT_VERSION}}).

## Privacy

- {{"No change: replays and account IDs stay on your computer; the optional AI coach sends only the anonymous tactical data you confirm; updates are checked only when you press Check for updates." — or describe exactly what changed.}}

## Known issues

- {{…}}

## Upgrading

- {{"Press Check for updates in Settings → About, or install over the previous version. Settings, saved AI reports and your API keys are kept." — confirm for this release.}}

Demo Coach for Valorant isn't endorsed by Riot Games and doesn't reflect the views or opinions of Riot Games or anyone officially involved in producing or managing Riot Games properties. Riot Games, and all associated properties are trademarks or registered trademarks of Riot Games, Inc.

---

# Demo Coach for Valorant {{VERSION}}（中文）

发布日期 {{RELEASE_DATE}} · Windows（x64）

## 下载

| 文件 | 用途 | SHA-256 |
|---|---|---|
| `{{EXE_FILE_NAME}}` | Windows 安装程序 | `{{EXE_SHA256}}` |

**签名：** 这个安装包没有代码签名。Windows SmartScreen 会显示“Windows 已保护你的电脑”；运行前请看 README，并核对上面的 SHA-256。

只从本页面下载。怎么核对文件：README →“核对下载的文件”。

## 新功能

- {{玩家看得懂的一句话：现在可以做什么。}}

## 改进

- {{…}}

## 修复

- {{用玩家的话说哪里不对，以及已经修好。}}

## 游戏版本

- 能读取游戏版本 {{LATEST_SUPPORTED_BUILD}} 及以前的回放（回放读取程序 vrfkit {{VRFKIT_VERSION}}）。

## 隐私

- {{“没有变化：回放和账号 ID 只留在你的电脑上；可选的 AI 教练只发送你确认过的匿名战术数据；只有你点‘检查更新’时才检查更新。”——或者准确写出变化了什么。}}

## 已知问题

- {{…}}

## 升级

- {{“在‘设置 → 关于’里点‘检查更新’，或者直接安装覆盖旧版本。设置、已保存的 AI 报告和 API key 都会保留。”——每个版本都要确认。}}

Demo Coach for Valorant 未获 Riot Games 认可，不代表 Riot Games 或任何正式参与制作、管理 Riot Games 产品的人员的观点。Riot Games 及所有相关产品是 Riot Games, Inc. 的商标或注册商标。
