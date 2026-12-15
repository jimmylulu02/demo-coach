# Third-party notices — Demo Coach for Valorant

Demo Coach for Valorant is licensed under the Apache License 2.0 (see [LICENSE](LICENSE) and [NOTICE](NOTICE)). It is built on open-source software by other people. Their licenses apply to their code; the Apache-2.0 license of this project does not change them.

Thank you to everyone who made these projects.

## Where the list and the texts are

- [THIRD_PARTY_LIST.md](THIRD_PARTY_LIST.md) lists every open-source component in the Windows release: name, version, license and source. In the app it follows this page.
- [THIRD_PARTY_LICENSES.txt](THIRD_PARTY_LICENSES.txt) holds the full license texts and the copyright and NOTICE texts those licenses ask to keep. In the app, open it with **Show the full license texts** at the end of this page.
- Both files, `LICENSE`, `NOTICE`, vrfkit's `LICENSE` and `NOTICE.md` and the font license `ChakraPetch-OFL.txt` are installed with the app, in the `licenses` folder of its installation folder (vrfkit's two files in `licenses/vrfkit`, the font license in `licenses/fonts`).
- In the source repository: `LICENSE`, `NOTICE`, `THIRD_PARTY_LIST.md` and `THIRD_PARTY_LICENSES.txt`. vrfkit's `LICENSE` and `NOTICE.md` are not stored there: the build copies them from vrfkit's source, and their full text is in `THIRD_PARTY_LICENSES.txt`. The font license is `vrf-coach/app/src/assets/fonts/OFL.txt` in the repository; the installer names it `ChakraPetch-OFL.txt`.

The list is generated from the dependency lock files of the release by `vrf-coach/app/scripts/third-party.mjs`; it contains the components that ship, not the development and build tools.

## Replay reader: vrfkit

Demo Coach reads `.vrf` replay files with **vrfkit** (https://github.com/yakisoba0728/vrfkit), version v0.4.0, licensed under the Apache License 2.0. vrfkit is shipped unchanged as a separate program next to the app. Its `NOTICE.md` says that vrfkit is Copyright 2026 vrfkit contributors, that releases up to v0.2.0 were under the MIT License, and that parts of vrfkit are derived from ValorantReplayParser (MIT License, Copyright (c) 2026 Michel Giehl); it keeps both MIT notices. The full `NOTICE.md` and `LICENSE` are in `THIRD_PARTY_LICENSES.txt` and installed as `licenses/vrfkit/`.

## DuckDB

The analysis engine includes **DuckDB** (MIT License, Copyright 2021-2026 Stichting DuckDB Foundation), built from the source bundled in the `libduckdb-sys` crate. DuckDB itself includes C and C++ libraries such as RE2, Zstandard, Snappy, LZ4, Brotli, {fmt}, utf8proc, yyjson, Mbed TLS, Apache Thrift and the PostgreSQL parser, and code from other projects inside its own source (such as Apache Arrow nanoarrow and ADBC, and hash code from robin-hood-hashing); each is listed with its license, and the notices from their source files are in `THIRD_PARTY_LICENSES.txt`. vrfkit, too, includes the Zstandard C library (version 1.5.7), listed separately.

## Components under the Mozilla Public License 2.0

Five Rust crates are under MPL-2.0: cssparser, cssparser-macros, dtoa-short, option-ext and selectors. They are used unchanged. Their source code is available from crates.io and from the addresses in the list; the MPL-2.0 text is in `THIRD_PARTY_LICENSES.txt`.

## Fonts

**Chakra Petch** — Copyright 2018 The Chakra Petch Project Authors (https://github.com/m4rc1e/Chakra-Petch). Licensed under the SIL Open Font License, Version 1.1. The app bundles the Latin subset in weights 500, 600 and 700 (WOFF2 files from Fontsource `@fontsource/chakra-petch` 5.3.0, unmodified); exported reports embed weights 500 and 600. The font is used for headings, buttons, tabs and numbers; Chinese text uses the system font. The license text is installed as `licenses/fonts/ChakraPetch-OFL.txt` and is in `THIRD_PARTY_LICENSES.txt`.

## Windows installer and Microsoft libraries

The installer and uninstaller are made with **NSIS** 3.13 (Nullsoft Scriptable Install System; zlib/libpng license, with its LZMA decompressor under the Common Public License 1.0 and a special exception that allows it in installers), using Tauri's installer script and its plug-in **nsis_tauri_utils** (MIT or Apache-2.0). The LZMA source code is available from the NSIS project: https://sourceforge.net/projects/nsis/files/NSIS%203/3.13/. The app includes Microsoft's **WebView2 loader** (from the Microsoft.Web.WebView2 1.0.3650.58 SDK, BSD-style license, Copyright (C) Microsoft Corporation). The Microsoft C/C++ runtime is built into the program files under the Visual Studio license, which asks for no notice; the Universal C Runtime is part of Windows. The WebView2 Runtime itself is not included: if it is missing, the installer downloads Microsoft's installer for it. The full license texts for the components listed above are in `THIRD_PARTY_LICENSES.txt`.

## Riot Games assets — not open source

Agent portraits and minimaps are Riot Games assets. They are not open-source software, are not covered by the Apache-2.0 license of this project or by any license above, and are not in the source repository; builds download them from valorant-api.com. See [Legal notice](DISCLAIMER.en.md).

## Report a missing notice

If a notice is missing or wrong, please open an issue at https://github.com/jimmylulu02/demo-coach/issues and it will be fixed in the next release.
