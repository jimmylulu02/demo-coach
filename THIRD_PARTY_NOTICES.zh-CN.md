# 第三方声明 — Demo Coach for Valorant

Demo Coach for Valorant 采用 Apache License 2.0 许可证（见 [LICENSE](LICENSE) 和 [NOTICE](NOTICE)）。它建立在其他人的开源软件之上。它们的代码适用它们自己的许可证，本项目的 Apache-2.0 许可证不改变这一点。

感谢这些项目的作者。

## 清单和全文在哪里

- [THIRD_PARTY_LIST.md](THIRD_PARTY_LIST.md) 列出 Windows 发布版里的每一个开源组件：名称、版本、许可证和来源。App 里它就接在本页后面（英文）。
- [THIRD_PARTY_LICENSES.txt](THIRD_PARTY_LICENSES.txt) 收录许可证全文，以及这些许可证要求保留的版权和 NOTICE 文字。App 里在本页末尾点**显示许可证全文**即可打开。
- 这两个文件、`LICENSE`、`NOTICE`、vrfkit 的 `LICENSE` 和 `NOTICE.md`，以及字体许可证 `ChakraPetch-OFL.txt`，都随 App 安装在安装目录的 `licenses` 文件夹里（vrfkit 的两个文件在 `licenses/vrfkit`，字体许可证在 `licenses/fonts`）。
- 源代码仓库里有 `LICENSE`、`NOTICE`、`THIRD_PARTY_LIST.md` 和 `THIRD_PARTY_LICENSES.txt`。vrfkit 的 `LICENSE` 和 `NOTICE.md` 不存放在仓库里：构建时从 vrfkit 的源代码复制进安装包，全文已收录在 `THIRD_PARTY_LICENSES.txt` 里。字体许可证在仓库里是 `vrf-coach/app/src/assets/fonts/OFL.txt`，安装后叫 `ChakraPetch-OFL.txt`。

清单由 `vrf-coach/app/scripts/third-party.mjs` 根据发布版本的依赖锁定文件生成，只包括随 App 发布的组件，不包括开发和构建工具。

## 回放读取：vrfkit

Demo Coach 用 **vrfkit**（https://github.com/yakisoba0728/vrfkit）读取 `.vrf` 回放文件，版本 v0.4.0，许可证为 Apache License 2.0。vrfkit 作为一个独立程序原样随 App 附带，没有修改。它的 `NOTICE.md` 写明：vrfkit 版权归 vrfkit contributors（2026）；v0.2.0 及以前的版本采用 MIT 许可证；vrfkit 的部分代码来自 ValorantReplayParser（MIT 许可证，Copyright (c) 2026 Michel Giehl）；两份 MIT 声明都保留在其中。完整的 `NOTICE.md` 和 `LICENSE` 在 `THIRD_PARTY_LICENSES.txt` 里，也安装在 `licenses/vrfkit/`。

## DuckDB

分析引擎包含 **DuckDB**（MIT 许可证，Copyright 2021-2026 Stichting DuckDB Foundation），用 `libduckdb-sys` crate 里附带的源代码编译。DuckDB 自己又包含一些 C 和 C++ 库，例如 RE2、Zstandard、Snappy、LZ4、Brotli、{fmt}、utf8proc、yyjson、Mbed TLS、Apache Thrift 和 PostgreSQL 解析器，它自己的源代码里也有来自其他项目的代码（例如 Apache Arrow nanoarrow 和 ADBC，以及来自 robin-hood-hashing 的哈希代码）；清单里逐个列出它们的许可证，源文件里的声明收在 `THIRD_PARTY_LICENSES.txt` 里。vrfkit 里也编进了 Zstandard C 库（1.5.7 版），清单里单独列出。

## 采用 Mozilla Public License 2.0 的组件

有五个 Rust crate 采用 MPL-2.0：cssparser、cssparser-macros、dtoa-short、option-ext 和 selectors。它们原样使用，没有修改。源代码可以从 crates.io 和清单里的地址获取；MPL-2.0 全文在 `THIRD_PARTY_LICENSES.txt` 里。

## 字体

**Chakra Petch** — Copyright 2018 The Chakra Petch Project Authors（https://github.com/m4rc1e/Chakra-Petch），许可证为 SIL Open Font License 1.1。App 打包它的拉丁字符子集，500、600、700 三个字重（WOFF2 文件来自 Fontsource `@fontsource/chakra-petch` 5.3.0，未修改）；导出的报告里嵌入 500 和 600。这个字体用在标题、按钮、页签和数字上，中文用系统字体。许可证全文安装在 `licenses/fonts/ChakraPetch-OFL.txt`，也收在 `THIRD_PARTY_LICENSES.txt` 里。

## Windows 安装程序和 Microsoft 组件

安装程序和卸载程序用 **NSIS** 3.13（Nullsoft Scriptable Install System）制作，许可证为 zlib/libpng，其中的 LZMA 解压代码采用 Common Public License 1.0，并有允许用在安装程序里的特别例外；安装脚本和插件 **nsis_tauri_utils** 来自 Tauri（MIT 或 Apache-2.0）。LZMA 的源代码可以从 NSIS 项目获取：https://sourceforge.net/projects/nsis/files/NSIS%203/3.13/ 。App 里包含 Microsoft 的 **WebView2 加载器**（来自 Microsoft.Web.WebView2 1.0.3650.58 SDK，BSD 类许可证，Copyright (C) Microsoft Corporation）。Microsoft C/C++ 运行库按 Visual Studio 许可证编进程序文件，这个许可证不要求附声明；Universal C Runtime 是 Windows 自带的。WebView2 运行时本身不在安装包里：电脑上没有时，安装程序会下载 Microsoft 的安装程序来装。上述组件的许可证全文收在 `THIRD_PARTY_LICENSES.txt` 里。

## Riot Games 素材——不是开源内容

英雄头像和小地图是 Riot Games 的素材。它们不是开源软件，不在本项目的 Apache-2.0 许可证或上面任何许可证的授权范围内，也不在源代码仓库里；构建时从 valorant-api.com 下载。详见[法律说明](DISCLAIMER.zh-CN.md)。

## 发现遗漏

如果发现某个声明缺失或有误，请到 https://github.com/jimmylulu02/demo-coach/issues 反馈，会在下一个版本修正。
