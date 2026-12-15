# 法律说明和 Riot Games 免责声明 — Demo Coach for Valorant

## Riot Games 免责声明

Demo Coach for Valorant 未获 Riot Games 认可，不代表 Riot Games 或任何正式参与制作、管理 Riot Games 产品的人员的观点。Riot Games 及所有相关产品是 Riot Games, Inc. 的商标或注册商标。

英文原文（以英文为准）：

Demo Coach for Valorant isn't endorsed by Riot Games and doesn't reflect the views or opinions of Riot Games or anyone officially involved in producing or managing Riot Games properties. Riot Games, and all associated properties are trademarks or registered trademarks of Riot Games, Inc.

<!-- 措辞来源：Riot 开发者政策 General Policies 里要求的法律声明（https://developer.riotgames.com/policies/general，页面标注 “Last updated: May 29, 2025”，2026-11-17 核对）。英文原文照抄，不缩短、不改写；中文和 App 的 settings.legal 一致。 -->

## 与 Riot Games 无关

Demo Coach 是一个独立、免费、开源的工具。它不是 Riot Games 制作的，也没有经过 Riot Games 审核、批准、赞助或支持，不是 VALORANT 官方产品。它不使用 Riot Games API。名字里的 “Valorant” 只是说明这个 App 读取哪款游戏的回放文件。

有关 Demo Coach 的问题请不要联系 Riot Games 客服，请到 https://github.com/jimmylulu02/demo-coach/issues 反馈。

## App 里的 Riot Games 素材

App 里显示**英雄头像**和**官方小地图**。这些图片是 Riot Games 的素材，归 Riot Games 所有。

- 它们**不是**本项目源代码的一部分，**不在** Apache-2.0 许可证的授权范围内。许可证只适用于本项目自己的代码和文字。
- 仓库里没有这些图片。构建 App 时从 valorant-api.com 下载，打包进安装包。自己从源代码构建的人也是这样获取，或者不带这些图片构建。
- 没有这些图片时，App 用自己画的替代：用带英雄名缩写的彩色圆点代替头像，用玩家走过的位置画出的轮廓代替小地图。你也可以在 **设置 → 回放地图风格** 里自己选择轮廓地图。
- 如果 Riot Games 要求移除这些图片，之后的版本会移除。

## 反作弊和游戏本身

Demo Coach 只读取你选择的回放文件。它不和游戏一起运行，不读取游戏内存，也不修改任何游戏文件。它无法代表 Riot Games 的反作弊系统或账号规则作出任何保证。

## 不提供担保

Demo Coach 按 Apache License 2.0 “按原样”提供，不附带任何形式的担保（见 LICENSE 文件）。它的统计和可选的 AI 教练都是根据回放数据做的估算，有已知的盲区，详见 README 的常见问题。AI 教练由第三方 AI 模型写出，可能出错。
