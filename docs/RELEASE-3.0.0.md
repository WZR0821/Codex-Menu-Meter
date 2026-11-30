# Glaudex 3.0.0

> [!IMPORTANT]
> **最新版 3.0.0 由 Claude Opus 5.5 完成；2.2.0 由 Gemini Neon + Claude Opus 5.5 完成。**

开发者：**Jerry Wong** · 版本日期：**2026-11-30**

3.0.0 起应用改名 **Glaudex**（原名 Codex Menu Meter）：G 取自 GPT 和 Google，laude 取自 Claude，ex 取自 Codex。这一版同时调整了面板的页签、Token 活动的配色和额度曲线的版式。2.2.0 的内容见 [2.2.0 发布记录](RELEASE-2.2.0.md)。

## 主要更新

### 改名 Glaudex

- 应用、安装包（`Glaudex-macOS26-Intel-3.0.0.dmg`、`Glaudex-macOS26-AppleSilicon-3.0.0.dmg`）、手机页面和 GitHub 仓库（`WZR0821/Glaudex`）都换成新名字。旧的仓库地址 GitHub 会自动跳转。
- 从 Codex Menu Meter 升级时，Glaudex 第一次启动会把旧的数据目录 `~/Library/Application Support/codex-menu-meter` 搬到 `~/Library/Application Support/glaudex`：设置、额度曲线的历史、按天存档的 Token 记录、手机配对和面板里记住的切换状态都保留。旧版还开着时不搬，等它退出后再启动 Glaudex 即可。
- 钥匙串里保存的云同步密钥和 Kimi / GLM 的 API Key 沿用原来的条目名，升级后照常读得到。
- 开了开机启动的，第一次启动后自动换成 Glaudex。
- 应用标识从 `local.codex-menu-meter` 换成了 `local.glaudex`，macOS 会把它当成新应用，重新询问一次通知权限和本地网络权限（手机在局域网里查看时要用）。

### 页签改成「用量 / 重置 / 雷达」

- 重置从雷达页里拆出来，成为单独的页签。GPT、Claude、Google 都有重置页：上面是能主动用的那块，下面是每个额度窗口的重置时刻、倒计时和剩余比例。
  - GPT：重置卡，和以前一样。
  - Claude：官方用量接口给出的可用重置；接口按客户端类型限制、没给本应用时写明原因。
  - Google：Google One 的 AI 点数（Antigravity 的模型额度用完后可以改用它接着用），写明当前点数和至少要多少点才能用；下面是 Antigravity 和 GPT/Claude 两组共四个窗口的重置时间。
- 雷达页只剩 GPT 有。Claude 的雷达站已经停止更新，3.0.0 起不再请求。
- Kimi / GLM / Qwen 只有用量页，和以前一样。
- 手机页面同样改成三段切换，没有雷达的平台只显示「用量 / 重置」两段。

### Token 活动：7 天直方图每个型号一种颜色

- 图例列出每个型号的全名，放不下就换行，不再截断成「Gemini 4 N…」，也不再把用量少的型号并成「其他」。
- 各家最强的型号用这一家的代表色：GPT 蓝、Claude 橙、Google 绿（和平台切换的主题色一致）。哪个最强按各家官方的档位排：Claude 是 Fable > Opus > Sonnet > Haiku；GPT 是 Astra > Sol > Terra > Luna；Gemini 按 Antigravity 型号列表的顺序 Neon > Carbon > Argon > Hydrogen > Flash。同一档再比版本号。
- 其余型号按用量从多到少依次用紫、粉、琥珀、青、棕、靛、红、灰蓝八种颜色。
- 在 Antigravity 里同时用几家的型号时，每家最强的那个各用各的代表色，例如 Gemini 4 Neon 绿、Opus 5.5 橙、GPT-OSS 蓝。
- 柱子的悬停提示、单日明细和周报里的型号圆点用同一套颜色。

### Token 活动：30 天格子深浅更分明

- 以前按「占最高那天的比例」分五档，一两天特别忙时，其余日子几乎都挤在最浅的一档。现在按这 30 天里有用量的天的排名分五档，每档大约五分之一，用量最多的那天一定是最深一档。各档颜色也拉开了一点。
- 手机页面用的是同一个分档函数。

### 额度曲线：图例移到右边

- 「5 小时 / 周额度 / Fable / 匀速」这些线的图例改成竖排，放在折线图右边，上面是「24 小时 / 7 天」切换；折线图变窄、按宽度等比变高，起伏更明显。
- 手机页面的迷你曲线没有改。

## 下载与安装

- Intel：`Glaudex-macOS26-Intel-3.0.0.dmg`
- Apple Silicon（M 系列）：`Glaudex-macOS26-AppleSilicon-3.0.0.dmg`

从 Codex Menu Meter 升级：先退出旧版，把 DMG 里的 Glaudex 拖进「应用程序」文件夹，再删掉旧的 `Codex Menu Meter.app`（别只挪到别处，开机启动项可能会跟着找到它），然后打开 Glaudex。

安装包使用 ad-hoc 签名，没有经过 Apple 公证。首次打开时，可能需要在 macOS「隐私与安全性」里允许打开。

## 验证情况

- 158 项单元测试全部通过，JavaScript 语法检查通过。新增的测试覆盖：每个型号一个颜色、各家最强型号用代表色（含 Antigravity 里三家混用）、型号多于八个时循环取色、未知型号归灰色、档位和版本的强弱比较、30 天格子按排名分档、AI 点数的解析（本机和后台两条路、余额为 0 时被省略的情况）。
- 桌面面板：GPT、Claude、Google 的用量页（7 天 / 30 天 / 展开额度曲线）和重置页在浅色、深色下截图核对；用七个型号的数据核对了图例换行；页面没有报错，用量页不需要滚动。
- 手机页面：GPT、Claude、Google、Kimi 四个平台在 390 宽度下逐个切换「用量 / 重置 / 雷达」，按钮数量、滑块位置、重置页内容都对，没有横向溢出和页面报错。
- 用开发者本机的真实数据（Google AI Pro）核对：Google 重置页读到 AI 点数 0 点、至少 50 点才能用，四个窗口的重置时间和 Antigravity 一致；7 天图里 Gemini 4 Neon 是绿色、Opus 5.5 是橙色，Gemini 4 Carbon 和 Hydrogen 各一种颜色；额度曲线图例在右边。
- 改名迁移：在开发者本机从 Codex Menu Meter 2.2.0 升级到 Glaudex 3.0.0，数据目录整个搬到了 `glaudex`（设置 22 项、Token 存档、额度历史都在），Touch Bar 小程序用的是新目录，开机启动项里出现了 Glaudex。升级前旧应用和旧数据目录都另外备份过。
- 打包：两个 DMG 中的应用都通过 `codesign --verify --deep --strict` 和 `hdiutil verify`，主程序分别是 x86_64 和 arm64，Touch Bar 小程序和面板模块是双架构，安装包里的 `src/` 和仓库逐文件一致；Intel 版用 `scripts/smoke-test.sh` 冒烟通过。
- 没有验证的：
  - Apple Silicon 实机、iPhone 真机。
  - 旧的「Codex Menu Meter」开机启动项还留在系统的登录项列表里（指向已删除的应用，不会再启动），需要时可以在「系统设置 → 通用 → 登录项」里手动删掉。
  - 通知和本地网络权限要等 macOS 重新询问时允许，没有自动化验证。
- 用到的 Antigravity 和 Google 接口都没有公开文档，对方调整后可能需要跟着改。

本项目为独立第三方工具，与 OpenAI、Anthropic、Google 无隶属关系。
