# Legal notice and Riot Games disclaimer — Demo Coach for Valorant

## Riot Games disclaimer

Demo Coach for Valorant isn't endorsed by Riot Games and doesn't reflect the views or opinions of Riot Games or anyone officially involved in producing or managing Riot Games properties. Riot Games, and all associated properties are trademarks or registered trademarks of Riot Games, Inc.

<!-- Wording: the legal boilerplate in Riot's Developer General Policies (https://developer.riotgames.com/policies/general, page marked "Last updated: May 29, 2025", checked 2026-11-17). Copy it verbatim; do not shorten or rewrite it. It is identical to the app's settings.legal text. -->

## Not affiliated with Riot Games

Demo Coach is an independent, free, open-source tool. It is not made, reviewed, approved, sponsored or supported by Riot Games, and it is not an official VALORANT product. It does not use the Riot Games API. "VALORANT" is used only to say which game's replay files the app reads.

Please don't contact Riot Games support about Demo Coach. Report problems at https://github.com/jimmylulu02/demo-coach/issues.

## Riot Games assets in the app

The app shows **agent portraits** and **official minimaps**. These images are Riot Games assets and belong to Riot Games.

- They are **not** part of this project's source code and are **not** covered by the Apache-2.0 license. The license applies only to the project's own code and texts.
- The repository does not contain them. When the app is built, they are downloaded from valorant-api.com and packaged into the installer. Anyone building the app from source gets them the same way, or builds without them.
- Without them, the app uses its own drawings: a coloured circle with the agent's initials instead of a portrait, and an outline of where players walked instead of the minimap. You can choose the outline map yourself in **Settings → Replay map style**.
- If Riot Games asks for these images to be removed, they will be removed from future versions.

## Anti-cheat and the game

Demo Coach only reads replay files that you choose. It does not run alongside the game, read its memory, or change any game file. It can't speak for Riot Games' anti-cheat or account rules.

## No warranty

Demo Coach is provided under the Apache License 2.0, "as is", without warranties of any kind (see the LICENSE file). Its statistics and the optional AI coaching are estimates from replay data with known blind spots; see the FAQ in the README. The AI coaching is written by a third-party AI model and may be wrong.
