# Oh My Claudian

[![Latest release](https://img.shields.io/github/v/release/lee259/oh-my-claudian)](https://github.com/lee259/oh-my-claudian/releases/latest)
[![Obsidian downloads](https://img.shields.io/badge/dynamic/json?url=https%3A%2F%2Fraw.githubusercontent.com%2Fobsidianmd%2Fobsidian-releases%2Fmaster%2Fcommunity-plugin-stats.json&query=%24.oh-my-claudian.downloads&label=downloads)](https://community.obsidian.md/plugins/oh-my-claudian)
[![GitHub stars](https://img.shields.io/github/stars/lee259/oh-my-claudian)](https://github.com/lee259/oh-my-claudian/stargazers)
[![MIT license](https://img.shields.io/badge/license-MIT-blue)](LICENSE)
[![RSS](https://img.shields.io/badge/RSS-releases-orange)](https://community.obsidian.md/plugins/oh-my-claudian/feed.xml)

**在 Obsidian 里，用你熟悉的 AI Agent 整理笔记、修改草稿、追溯来源。**

用 `@` 选几篇笔记，让 Agent 对照原文写一份带双链的行动清单。选中满意的回答，保存为 Markdown 笔记。插件沿用你的 CLI 和模型账号，在本地运行，并将请求发给你选择的提供商。

**10 种内置 Agent 集成**

Claude Code · Codex · Antigravity CLI · Cursor Agent · Grok Build · OpenCode · Oh My Pi (OMP) · Pi · DeepSeek Harness · Hermes Agent

[安装插件](https://community.obsidian.md/plugins/oh-my-claudian) · [快速开始](#快速开始) · [能力对照](#支持的提供商) · [English](README.md) · [版本更新](https://github.com/lee259/oh-my-claudian/releases) · [RSS 订阅更新](https://community.obsidian.md/plugins/oh-my-claudian/feed.xml) · [反馈问题](https://github.com/lee259/oh-my-claudian/issues)

![在 Obsidian 中对照两篇笔记，批准将带双链的行动项写入项目简报，再切换到禅模式](assets/ProjectAtlasDemo.gif)

*在 macOS 版 Obsidian 中录制，回复、工具调用和审批请求使用示例数据。*

## 功能亮点

### 把几篇笔记整理成带双链的计划

用 `@` 选几篇笔记，或把文件和文件夹拖进输入框。发送前，点击输入框里的笔记引用就能核对原文。发送后，展开回答上方的执行记录，可以看到 Agent 读了哪些文件。

![在 Obsidian 中对照 Project Atlas 的三篇笔记，查看带双链的行动清单并起草追问](assets/PreviewCurrent.png)

*静态截图来自 Obsidian 桌面版 1.15.0（macOS），使用仓库里的 [Project Atlas 示例笔记](docs/demo-vault)。*

点击回答中的双链回到原文。对应的 Markdown 笔记已经打开时，插件会优先复用现有标签页。选中回答中的一段文字，点「引用」继续追问，或点「保存到笔记」，预览后新建笔记或追加到已有笔记。

<details>
<summary>把回答保存为笔记</summary>

保存时会把标题、链接、列表、表格和代码块还原为 Markdown。目标文件夹需要已存在。保存成功后可以打开笔记，或在弹窗中撤销本次写入。撤销会保留后来追加的内容，遇到冲突则停止。新建的笔记文件会保留。

</details>

<img src="assets/screenshots/sidebar.png" width="554" alt="输入框中附上 Project Brief 第 9 行选区和另外两篇笔记">

草稿上方会列出选区和手动添加的文件，悬停可预览附件。开启自动附加后，发送前也要核对输入框下方显示的当前笔记。

选中文字后，运行 **Oh My Claudian: 引用选区到聊天**，即可固定这段原文，之后修改或切换笔记也不会改变引用。编辑模式会附上笔记路径和行号，阅读模式只附路径和原文。可在「设置 → 快捷键」中绑定快捷键。

### 在笔记里反复改稿

选中原文，在命令面板运行 **Oh My Claudian: 行内编辑**。对照差异预览，可以询问修改原因，也可以要求再改一版。点击「接受」才会写入笔记，点击「拒绝」保留原文。

想先讨论改法？在提交行内编辑请求前，点击输入框右侧的「打开聊天视图」。选中的原文和修改要求会追加到当前聊天草稿，已有内容会保留，你可以继续编辑后再发送。

<img src="assets/screenshots/inline-edit.png" width="722" alt="行内编辑展示原文、修改建议和继续追问的输入框">

### 引用 PDF 中的几页

点击 **＋ → 插入 PDF 文本**，也可将 PDF 文件拖入或粘贴到聊天输入框。输入单页或连续页码（如 `2-4`），检查并编辑后插入草稿。Obsidian 在本地提取文字，发送时各 Agent 收到的是文字摘录，不会上传原件和图片。每次选择一个不超过 25 MB 的文件，最多连续 10 页、24,000 个字符。纯扫描件需先做 OCR。

### 选模型，调推理强度

先在提供商设置里启用需要的模型，再点击输入框底部的模型名。

**新会话**中可以搜索已启用的模型、按提供商筛选，或给常用模型加星。

<img src="assets/screenshots/models.png" width="300" alt="模型列表中选中 Opus，左侧可切换收藏和提供商">

**已有会话**只列出当前提供商的模型。超过六个时会出现搜索框。要换提供商，请新建会话或使用下方的交接功能。

<img src="assets/screenshots/conversation-models.png" width="240" alt="已有会话中只显示 Claude 模型、当前选中的 Haiku 和推理强度入口">

**只调推理强度** · 如果模型支持，点击模型名旁的强度值（如「高」），拖动滑杆即可。

<img src="assets/screenshots/effort.png" width="300" alt="Opus 的推理强度快捷面板，滑杆当前位于高档">

### 把对话交给另一个 Agent

在会话顶部的「…」菜单选择「交给其他 Agent」，选好目标 Agent 和模型。预览中可以直接删改原始请求、近期对话和笔记链接。想保留某段回答，可以先选中它并点击「引用」。打开新会话草稿后，确认内容再发送。原会话和未发送的草稿都会保留。

### 找回会话，查看子代理结果

- **会话历史。** 在「整理会话」中按关联笔记或自定义分组浏览。也可以按标题或关联笔记搜索，置顶常用会话，或把稍后要看的内容标为未读。有分支时，在历史记录里右键选择「查看会话分支树」，可在原会话和分支间跳转。
- **运行中开分支。** 使用 Claude Code、Codex、Grok Build、Pi、OpenCode v2 或 Antigravity CLI 1.5.28 及以上版本时，可以从已完成的回复创建分支，让原会话继续运行。正在生成的内容不会带入新分支。
- **子代理。** 点击输入框上方的「子代理」，回看已结束的任务。提供商支持时，也可以单独停止运行中的任务。详情在主对话下方打开，拖动分隔条可以调整高度，也可以展开查看。部分提供商支持完整对话回放，其他情况下显示会话中已记录的任务、工具调用和结果。按 Esc 逐级返回。清除列表不会删除原始消息。
- **长回答。** 展开已完成的工作摘要查看工具调用。提问到达顶部时，自动滚动会停下。向上滚动可提前暂停，回到底部继续跟随。复制或引用公式时可以保留 TeX 源码。

<img src="assets/screenshots/tasks.png" width="406" alt="任务列表中显示两个已完成的子代理">

<img src="assets/screenshots/subagent.png" width="468" alt="主对话下方的子代理面板显示任务、回答和读取的笔记，可拖动分隔条调整高度">

### 收起侧栏后继续聊天

收起插件所在侧栏，在笔记上方的悬浮输入框里继续写草稿。输入框上方会预览最新回复，展开对话后可拖动上沿调整高度。你也可以切换会话或最小化面板。重新打开侧栏，聊天会回到原位。

<img src="assets/screenshots/zen.png" width="820" alt="禅模式显示最新回复预览、两篇附件笔记和未发送的追问">

<details>
<summary>禅模式操作与快捷键</summary>

拖动面板底部的手柄调整位置，也可以聚焦手柄后用方向键移动，按住 Shift 加大步长。按 Home 或双击手柄回到底部中央。插件会记住面板位置。在通用设置里关闭「启用禅模式」即可停用悬浮面板。主区域标签页和弹出窗口不受影响。

在「设置 → 快捷键」中可绑定「显示或隐藏禅模式面板」「展开或收起禅模式对话」和切换聊天输入框焦点的命令。焦点切换只在当前窗口已有的可见聊天框与之前的控件之间进行。

</details>

### 安装 Obsidian 官方技能，使用笔记库工具

在「设置 → Oh My Claudian → 技能 → Obsidian 官方技能」中选择任一内置 Agent。可以离线安装推荐的 Markdown、Bases、Canvas 和 CLI 技能，也能逐个选择[官方技能](https://github.com/obsidianmd/obsidian-skills)。安装后，打开该 Agent 的聊天，再回到这里检查它能否找到这些技能。

<img src="assets/screenshots/skills.png" width="649" alt="选择 Claude Code 后，官方技能管理页列出四项推荐技能和当前库的安装目录">

<details>
<summary>安装位置、技能发现与更新</summary>

Claude 使用当前库的 `.claude/skills`，其余九种 Agent 共享 `.agents/skills`。能否发现技能取决于原生工作区信任设置、会话状态和 CLI 版本。Pi 和 OMP 沿用原生的 `/skill:` 格式，DeepSeek 可能需要先建立原生会话。安装时会保留全局技能和已有的禁用设置。工具检测只检查 PATH，找到工具后可能仍需配置。

如果笔记库位于 Git 仓库的子目录，Cursor 可能只从仓库根目录发现项目技能，忽略笔记库内的 `.agents/skills`。请在当前 Cursor 聊天中检测可见性。Oh My Claudian 仅在当前库内安装技能，不会改动上级目录。

手动检查更新时会连接 GitHub。更新仅下载所示提交的 Markdown 和许可证，校验文件哈希，只替换由此入口安装且未被修改的包。旧版保留在 `.claudian/official-skills`。不会自动安装外部工具。

点击 `obsidian-cli` 旁的「验证当前库」，检查桌面 CLI 返回的路径是否与当前库一致。检查不读取笔记正文，也不修改 CLI 设置。结果仅适用于桌面宿主。提供原生库工具的会话会收到优先使用该工具的指引，避免通过 CLI 重试被拒绝的操作。

</details>

输入 `/` 查看当前 Agent 可用的命令和技能。MCP 的配置方式取决于提供商。Claude Code、Codex、DeepSeek Harness、OpenCode 和 Pi 支持查看反向链接、编辑笔记属性、移动文件并更新链接，以及将文件移入 Obsidian 回收站。[查看 DeepSeek 预设限制](docs/deepseek-obsidian-tools.md)

## 快速开始

你需要 **Obsidian 桌面版 1.7.2 或更高版本**，以及一个受支持的 Agent。插件开源免费，支持简体中文等 10 种界面语言。模型服务的订阅、API 费用和额度由提供商决定。

1. 在「设置 → 第三方插件 → 浏览」搜索、安装并启用 [Oh My Claudian](https://community.obsidian.md/plugins/oh-my-claudian)。
2. 先在终端配置一个 Agent。可以参考 [Claude Code 快速开始](https://code.claude.com/docs/en/quickstart)、[Codex 指南](https://developers.openai.com/codex/cli/)或[提供商接入指南](docs/providers/README.zh-CN.md)。使用 Antigravity 前请先看[账号限制](docs/providers/README.zh-CN.md#antigravity-cli)。
3. 打开「设置 → Oh My Claudian → 提供商」，启用对应的 Agent，检查就绪状态，按需刷新模型目录，再启用一个聊天模型。
4. 在命令面板运行 **Oh My Claudian: 打开聊天视图**。选择模型，用 `@` 选一篇笔记。确认输入框中出现笔记标签后，发送下面的提示词。

> 请用三个要点概括这篇笔记，附上来源笔记链接，并建议一个下一步。先不要修改任何文件。

## 试一个完整工作流

将 [Project Atlas 的三篇示例笔记](docs/demo-vault)复制到测试仓库，保留原文件名。在这个仓库中配置好插件，用 `@` 附上三篇笔记。

> 对照这三篇笔记，给明天的复盘列出三个具体行动。每个行动都用双链标出依据。先不要修改文件。

核对来源后，再发送第二条请求。

> 在 Project Brief.md 末尾增加一个 “Next steps” 小节，写入刚才的三个行动及其来源双链。保留原文，不改其他笔记。

**发送前先检查权限。** 聊天中的工具可能直接写入文件，只有提供商请求审批时才会弹出确认。编辑卡片能否显示差异取决于提供商，看到差异时修改可能已经执行。请打开笔记核对结果。[完整示例步骤](docs/demo.md)

<img src="assets/screenshots/approval.png" width="406" alt="编辑请求展示目标笔记，并提供拒绝、允许一次和始终允许的选项">

如果变更文件列表中某个文件旁出现「撤销编辑」，等会话空闲后，核对文件名和编辑次数再确认。插件无法核实当前文件内容或会话状态时会停止恢复。回退会话不会替你撤销文件修改。

## 支持的提供商

点击名称打开官方资料。[接入指南](docs/providers/README.zh-CN.md)覆盖全部 10 种集成，可直接跳到 [Hermes](docs/providers/README.zh-CN.md#hermes-agent) 和 [DeepSeek](docs/providers/README.zh-CN.md#deepseek-harness)。想使用 Gemini，可以查看 [Antigravity](docs/providers/README.zh-CN.md#antigravity-cli) 账号可用的模型目录。

| Agent | 规划模式 | 分支 | 回退 | 运行中追加指令 |
| --- | :---: | :---: | :---: | :---: |
| [Claude Code](https://code.claude.com/docs/en/overview) | ✓ | ✓ | ✓ | ✓ |
| [Antigravity CLI](https://antigravity.google/product/antigravity-cli) | — | 整会话 (1.5.23+) · 按回复 (1.5.28+) | 1.5.28+ | ✓ |
| [Codex](https://github.com/openai/codex) | ✓ | ✓ | ✓ | ✓ |
| [Cursor Agent](https://cursor.com/docs/cli/overview) | ✓ | — | — | — |
| [Grok Build](https://github.com/xai-org/grok-build) | ✓ | ✓ | ✓ | ✓ |
| [Oh My Pi (OMP)](https://github.com/can1357/oh-my-pi) | — | ✓ | — | — |
| [OpenCode](https://github.com/anomalyco/opencode) | ✓ | v1 整会话 · v2 检查点 | v2 | v2 |
| [Pi](https://github.com/earendil-works/pi) | — | ✓ | — | ✓ |
| [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) | — | ✓ | — | ✓ |
| [Hermes Agent](https://github.com/NousResearch/hermes-agent) | — | 整会话 | — | — |

✓ 表示插件支持该操作，— 表示该集成未提供此操作。具体可用性还取决于 CLI 版本、模型、权限和会话状态。「回退会话」会改变对话历史，请勿依赖它撤销文件修改。

## 与 Claudian 的关系

Oh My Claudian 是基于 Yishen Tu 的 [Claudian](https://github.com/YishenTu/claudian) 独立维护的分支，沿用 MIT 协议，延续了侧栏聊天、笔记引用、斜杠命令和行内编辑等工作流。

## 常见问题

| 问题 | 先检查什么 |
| --- | --- |
| 找不到 CLI | 对应提供商的就绪状态、可执行文件绝对路径，以及 Obsidian 的 `PATH`。 |
| 没有可选模型 | 先确认 CLI 登录成功，刷新模型目录，再启用聊天模型。 |
| Claude 订阅能用，插件却认证失败 | 检查是否继承了冲突的 `ANTHROPIC_API_KEY` 或 `ANTHROPIC_AUTH_TOKEN`。见[凭证冲突指引](README.md#claude-authentication-fails-while-the-cli-subscription-works)。 |
| 某个按钮或命令没有出现 | 核对所选提供商是否支持该能力。 |
| 工具成功，但文件卡片没有 diff | 提供商需要返回受支持的编辑数据；成功状态本身不包含修改行。 |

[报告问题](https://github.com/lee259/oh-my-claudian/issues)时，请提供插件版本、Obsidian 版本、系统、提供商、CLI 版本和复现步骤。日志和截图中请移除密钥和私人笔记内容。

## 数据与权限

未发送的聊天文本草稿自动保存在仓库的 `.claudian/drafts/` 中，重新打开会话或重启 Obsidian 时会恢复；空白标签中的文本草稿也会恢复。关闭空白标签或删除会话会清除对应草稿。草稿文件可能随仓库同步，请按笔记内容同样保护。图片、引用和其他附件不会在重启后恢复，请重新添加。

插件采用本地优先设计，不发送插件遥测。提示词、附件和工具结果会发送到你所选的提供商及其配置的模型服务；选择 Antigravity 时，数据会发送到 Google。CLI 版本检查和配置的 MCP 服务也可能访问网络。

Agent 从当前仓库开始工作，访问范围可能超出这个目录。CLI、shell、MCP 或子进程可能访问当前系统账号允许访问的文件和服务。使用前检查提供商权限，尤其是自动批准、浏览器、MCP 和外部路径相关设置。

显式附上外部文件并不意味着授予写入权限；受支持的提供商会对仓库外直接编辑采用审批流程。[完整说明](README.md#safety-and-privacy)

## 开发与协议

使用 Node.js 24 和 `package.json` 指定的 pnpm 版本。运行 `pnpm install --frozen-lockfile` 安装依赖，再运行 `pnpm run build` 构建。

[开发及构建](README.md#development) · [贡献指南](CONTRIBUTING.md) · [MIT 协议](LICENSE)

内置 Hermes Agent 桌面图标按 MIT 许可分发。[Nous Research 版权与许可](src/shared/assets/hermes-brand-LICENSE.txt)
