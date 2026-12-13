# Fork 说明：QQ 主动推送 + 被动推送

本仓库是 [`MichengAI/dsh-im-connect`](https://github.com/MichengAI/dsh-im-connect) 的 fork（基线 v1.0.35），
fork 地址：[`WayneFerdon/dsh-im-connect`](https://github.com/WayneFerdon/dsh-im-connect)。
fork 只做一件事：**让 QQ 渠道像 `dsh-plugin-tlnotify` 那样同时具备主动推送与被动推送，并把两者按会话来源分工。**

上游的行为是「IM 里说什么，就在那个聊天里回什么」。这在 QQ 上意味着所有输出都挂在最近一条
入站消息的 `msg_id` 上（被动回复）。于是从网页 / 桌面端发起的会话完全没有出口：它们没有 IM 绑定，
网关在 `bindingForSession()` 拿不到绑定就直接返回，动态消失了。

本 fork 补上这个出口，同时不改 IM 会话已有的投递语义。

## 0. 身份：为什么带 `-fork` 后缀

本包要能和**上游 `@michengai/dsh-im-connect` 同时装进同一个 profile**。只要下面任何一处重名，
两者就会互相踩，所以统一加 `-fork`：

| 位置 | 上游 | 本 fork |
| --- | --- | --- |
| 包名（加载器身份） | `@michengai/dsh-im-connect` | `dsh-im-connect-fork` |
| 插件 `name` 导出 | `dsh-im-connect` | `dsh-im-connect-fork` |
| cordis 补丁 id | `im-connect` | `im-connect-fork` |
| 状态目录 | `$DSH_HOME/dsh-im-connect` | `$DSH_HOME/dsh-im-connect-fork` |
| HTTP 前缀 | `/api/michengai/dsh-im-connect` | `/api/michengai/dsh-im-connect-fork` |
| 客户端加载器 id | `@michengai/dsh-im-connect` | `dsh-im-connect-fork` |
| 语言命名空间 | `im-connect` | `im-connect-fork` |
| 设置页插槽 id | `im-assistant` | `im-assistant-fork` |
| 侧栏频道 / 页签 id | `im-connect-channels` / `channels` | `im-connect-channels-fork` / `channels-fork` |
| 设置页标题 | IM助理 | IM助理·Fork |
| 设置页仓库 / issues 链接 | `MichengAI/dsh-im-connect` | `WayneFerdon/dsh-im-connect` |

**改哪里**：服务端只改 `src/identity.ts`；客户端（上游产物 `client.js`，无源码）由
`scripts/fork-identity.mjs` 在 `npm run build` 时改写。两份常量由 `tests/identity.test.mjs`
强制一致。**上游升级时**直接替换根目录 `client.js` 再构建；若上游改了锚点，构建会带着缺失清单
失败，而不是悄悄产出仍叫上游名字的包。

两处刻意保留上游原样：`client.js` 源文件本身不改（方便下次覆盖），`x-dsh-im-connect-client`
请求头也不改（只在本插件自己的客户端与服务端之间约定，不跨插件）。

**频道页签有两种 id**：宿主原生的 `channels` 与 fork 插入的 `channels-fork`。凡「这是不是频道页签」
的判定都必须同时认两种——只认一种会把 fork 的页签当成普通自定义页签，点会话行时把侧栏从「任务」
切到「频道」（v1.11.1 修复），也会让页签栏重复渲染一个硬编码的「频道」按钮。`fork-identity.mjs`
里对应四条规则：不自动切页签、页签栏查重、页签图标、插入幂等。

> ⚠️ 并存不等于可以共用同一个 QQ 机器人：同一个 AppID 只能维持一条网关连接。
> 两个插件要各用各的机器人凭据，或在其中一个里关掉接收。

## 1. 行为分工

| 会话来源 | 投递方式 | 说明 |
| --- | --- | --- |
| IM 发起（QQ 私聊/群聊里发消息） | 沿用原有被动回复 | `send()` 仍然携带最近一条入站消息的 `msg_id`，流式收口、交付记录、`/delivery` 补发全部不变 |
| 已 `/bind` 到聊天的网页会话 | 同上 | 有绑定就当 IM 会话处理，不重复推送 |
| 非 IM 发起（网页、桌面端） | **主动推送优先** | 不带 `msg_id` 直接发；回合收口、失败、停止、等待审批/回答各推一条 |
| 非 IM 会话，主动推送被拒 | **回退被动回复** | 借用该聊天最近一条入站消息的 `msg_id`（4.5 分钟内、且这条消息的被动回复没用满 4 次） |
| 两条通路都不可用 | 放弃并记日志 | `/notify` 可看到最近失败原因；不重试，不猜「可能已送达」 |
| **IM 会话的审批提示** | **只在 IM 里出** | 与上游同语义：不并行原生弹窗；投递失败即拒绝，5 分钟无回答收口为取消 |
| **非 IM 会话的审批提示** | **原生提示照常出现** | 与 tlnotify 一致：`next()` 把宿主自己的审批弹窗放出来，通知上并行挂按钮；谁先给出结论用谁，IM 先答时把原生弹窗撤掉 |
| **IM 内的菜单 / 审批 / 提问** | **原生按钮（QQ 内联键盘）** | `/menu`、会话/模型选择、审批、提问都带按钮；点击走 `INTERACTION_CREATE` 回调，旧版客户端回退为回复序号或文字 |

流程示意：

```
网页会话 turn/end
      │
      ├─ 有 IM 绑定 ──────────────► 原被动回复（chat 内 msg_id）
      │
      └─ 无绑定 ─► sendNotification()
                     ├─ ① 主动推送（无 msg_id）
                     │     └─ 平台拒绝「主动消息」 ─► ② 被动回复（借 msg_id）
                     └─ 都不行 ─► NotificationUnavailable（只记日志）
```

## 2. 为什么不用「一律主动推送」

QQ 的主动消息需要机器人拿到权限，且用户在客户端里允许「主动发送」，额度也有限；群聊更严。
反过来，被动回复只在用户刚说过话的 5 分钟内有效、同一条消息最多回 5 次。两条通路各有硬约束，
所以这里的策略是**按来源选择默认通路，另一条只做兜底**，而不是二选一。

`isQqProactiveRejection()` 只认官方错误码（11244 / 22009）和明确的措辞。普通 403、超时、断网都不算
「没有主动消息权限」——把它们当拒绝，只会让通知白降级到一条大概率也已过期的 `msg_id` 上。

## 3. 推送什么

非 IM 会话按「一个回合一条消息」收敛，不做逐 token 流式推送。事件种类与 tlnotify 的九类对齐
（逐条对照见 [COVERAGE.md](COVERAGE.md)）：

| 事件（宿主 `turn/end` 原因） | 正文 |
| --- | --- |
| `completed` | `[完成] 项目 · 标题` + 最后一段可读输出 + `会话 xxx · 用时 1 分 2 秒 · 工具 3 次` |
| `error` | `[失败] 项目 · 标题` + `原因：…` |
| `blocked` | `[已阻塞] …` + 原因 |
| `max-tokens` | `[达到上限] …`，可单独关掉 |
| `interrupted` | `[异常中断] …` |
| `aborted`（仅 `reason.reason.kind === 'user'`） | `[已停止] …` |
| `forked` / 未知原因 | 不推送：分支不是一次「结束」，推出去会让用户以为任务做完了 |
| 等待审批 | `[等待审批] …` + 工具 / 原因 |
| 等待回答 | `[等待回答] …` + 问题 |
| 等待计划确认 | `[等待计划确认] …` + 问题 |

几条刻意的取舍：

- **等待审批可以点按钮，不必回文字也不用开网页（v1.10，v1.11 缩小范围）**。以前非 IM 会话的审批
  （提权、工具调用）只推一条 `[等待审批] …` 然后 `next()` 把决定整个交回网页——人在 QQ 前只能干等。
  现在与 tlnotify 的 `InteractionBridge` 同一手法：通知上挂「批准一次 / 拒绝」两颗按钮，点了就在
  IM 里结算宿主的 `approval/request`（`holdRemoteSignal` 撤掉原生提示），网页那边先答也一样算数，
  谁先答用谁。**v1.11.0 起这条只适用于非 IM 会话**：IM 绑定会话的审批回到上游语义（提示只在 IM 出，
  不并行原生弹窗），理由是上游整套交付守护测试钉死了那套行为。
  只在**私聊**目标上挂：群聊拿不到点击者身份，挂上等于人人可批，那种情况退回原来的纯文字提醒。
  详情再长也不会把按钮挤没——正文先分片发完，最后一屏做成卡片（以前整卡超长就直接没有按钮）。

- **点按钮的归属与回音（v1.10.1）**。两处叠加会让「点了没反应」，都已修掉：
  - **归属**：点击卡片时拿「当前聊天绑定的会话」去校验，而通知路径的卡片来自**别的**会话
    （比如私聊自己绑着一个会话，审批却来自网页会话）→ 直接判成「选项已失效」而作废。
    现在优先用卡片登记的会话，绑定会话只在没有卡片时才作数。
  - **回音**：QQ 渠道收到 `INTERACTION_CREATE` 后先 `PUT /interactions/{id}` 回执，而官方规定
    「同一 interaction_id 只能回应一次」——回执把 `event_id` 消耗光，之后每次回复都被平台以
    `40034025 请求参数event_id无效` 拒掉，连错误提示都发不出来。现在回执延后 2.5 秒：引擎
    在这期间回了话就借 `event_id` 发送（这本身就是官方认可的「对事件的回复」），发送成功不再
    PUT；一直没话说才由定时器兜底回执，客户端不会一直转圈。`msg_id` / `event_id` 任一被判失效
    时逐级换通路（msg_id → event_id → 主动推送），不再整条静默丢失。

- **被丢掉的回合结束要留痕（v1.8.1）**。`forked` / 未知原因 / 非用户 `aborted` / 缺 `turn/start` /
  IM 绑定 / `notifyEvents` 未开启，以前全部静默返回，于是「运行失败怎么没通知」无从定位。
  现在这几条各写一行 `[notify] 忽略 …` 到 `gateway.log`（IM 绑定与开关只在「出事了」时写），
  与 tlnotify 给等待类留 info 日志是同一个道理。`error` 本身**照常推送**，见上表。

- **IM 会话的回合失败也要出声（v1.9.0）**。这一轮不是从 IM 发起时（没有进度卡片接管），
  助手又没输出正文，`error` / `blocked` / `interrupted` / `max-tokens` 四种收口会给绑定的聊天
  补一条 `[失败] 助手没有生成回复。` + `原因：…`（`max-tokens` 提示回「继续」）。
  之前只有 `error` 会说一句「请查看本机日志」，其余三种完全静默；而通知通路又因为会话已绑定
  而跳过，于是「运行失败」看起来像没被监听到。`completed` 仍然安静（工具回合不刷屏），
  `aborted` 也不补——那多半就是 QQ 里的 `/stop`，命令本身已经回过话。

- **非 IM 会话的审批不再吞掉原生提示**（v1.11 起仅限这条路径）。上游注册成 `prepend` 且不调
  `next()`，网页上的审批弹窗整个消失、只能去 IM 点。fork 在非 IM 会话上改成 tlnotify 的做法：
  `next()` 先把原生提示放出来，通知上并行挂一份按钮；网页先答就收掉 IM 卡片并回一句
  「该审批已在网页处理」，IM 先答则 abort 掉原生提示的 signal。
  **IM 绑定会话**则与上游一致：提示只在 IM 出，不并行原生弹窗（`tests/telegram-interaction-retry` 等
  上游交付守护测试盯着这条）。
- **提问仍然由 IM 接管**（未改动）。问题是一次交互对话，网页与 IM 同时收答案容易出现两套状态；
  真要在网页答，可以在那里重新发起。
- **完成等一拍，失败立刻发**。回合结束后压 1.2 秒再发；这期间会话开了新轮就作废（连发几条消息
  时中间轮不该各弹一下）。失败 / 阻塞 / 中断 / 停止**不参与**这个静默期——它们需要人看，不能被
  下一轮吃掉。tlnotify 对所有结束类都走门控；这里对「出事了」的几类放宽。
- **去重与限流**。同一 `会话:回合:结论` 只推一次（事件重放不会重复）；单会话 5 秒冷却、全局 60 秒
  12 条，批量跑任务不会把手机刷成瀑布。
- **子 Agent 默认不监听（开关见「聊天命令」，v1.10.2）**。一次任务里可能有十几个子 Agent，用户关心的
  是主会话；插件配置 `notifySubagent: true` 可以把账号级默认改成「监听」，也可以随时用
  `/notify subagent on|off` 单独改（写在账号配置里，优先级高于插件配置，立即生效、不用重载）。
  关着时子 Agent 的**回合收口、`[等待审批]`、`[等待回答]` 三类都不推**，并在日志里按会话各留
  一行 `[notify] 忽略子 Agent 会话 …`（十几个子 Agent、每个几十条事件，逐条记会刷满日志）。
- **子任务数量（v1.10.3）**。子 Agent 默认不单独通知，但主会话的通知会报出「还有几个在跑」，
  否则「这一轮收口」会被误读成「整个任务结束」。收口通知的元信息行、等待类通知（审批 / 回答 /
  计划）各带一行 `子任务 N 个进行中`，N 为 0 时不显示。计数只按事件记账：`turn/start` 起算
  （其余事件当心跳刷新时间），`turn/end` 摘掉，30 分钟没有动静也摘掉——这一条只兜住宿主异常
  退出与事件丢失，宁可少报也不要把死掉的子任务永远挂在计数里。优先只数同一个项目（cwd）下的
  子任务，避免并行跑两个项目时串数；所有子任务都拿不到 cwd 时才退回全局。开着
  `/notify subagent on` 时，子 Agent 自己的收口通知报的是**剩下的其他**子任务（不自报）。
- **尊重 `/unbind` 与 `/mute`**。解除绑定过的会话保留历史，但不再推送。
- **单片发送**。通知先截到 2000 码点以内，保证「整条重发」不会出现前半段已发出、后半段重来的重复。

## 3.1 详细模式

默认是**精简**：标题 + 结果摘要 + 一行元信息。需要看上下文时，按会话升级到**详细**——
与 tlnotify 的 `detail` / `undetail` 同一语义。通知卡片本身不带键盘（见 3.2），所以入口是命令：

```
/detail                 查看当前默认与已升级的会话
/detail on <短id|完整id>  升级指定会话（不带 id 时用当前聊天绑定的会话）
/detail <短id>           同上，省略 on
/detail off [短id]       恢复精简
/brief [短id]            等同于 /detail off
```

详细正文会多出四段（精简模式只多一行「看细节 /detail 短id」入口）：

| 段落 | 内容 |
| --- | --- |
| `你刚才问：…` | 这一轮用户自己说的话（插件注入、IM 转发的系统消息不算） |
| `最近 N 轮：` | 之前每轮的提问与工具名，如 `· 修登录超时 [bash、read]` |
| `工具：bash×3、read×1` | 这一轮的工具构成，最多列 6 种 |
| `失败的工具：` | 失败项与错误摘要，最多 5 条 |

几条取舍：

- **名单落盘**。写 `<状态目录>/notify-detail.json`，重启后仍生效；上限 100 个会话，超出先丢最早升级的。
- **历史只在内存**。每个会话保留最近 `notifyHistoryTurns` 轮（默认 3），进程重启后第一轮通知没有「最近 N 轮」。
- **账号级默认**。`notifyVerbosity: detail` 让所有会话都按详细渲染；此时单会话 `/detail off` 不会生效
  （该说「账号默认已按详细渲染」，而不是假装关掉了）。默认仍是 `brief`。
- **详细模式放宽摘要上限**。精简按 `notifyBodyChars`（默认 600）截；详细至少放宽到 1200 字，
  因为用户主动要了细节。单条仍受渠道 2000 码点上限约束。

## 3.2 IM 内的按钮（QQ 内联键盘）

上游的 QQ 适配器只实现了 `send()`，没实现 `ChannelAdapter.sendChoices`，也没有订阅
`INTERACTION_CREATE`。于是 `ChoiceStore` 每次都判定「native-unavailable」，把菜单、审批、
提问全部降级成「回复 1 / 2 / 输入命令」。tlnotify 之所以正常，是它自带一套 QQ 发送器
（`keyboard` + 互动回调），不依赖 im-connect 的渠道层。

本 fork 补上了这条链路：

- **发送**：`sendChoices()` 在消息体里带 `keyboard.content.rows`，按钮 `action.type=1`（回调，
  不是把文字塞回输入框的 `type=2`），`permission.type=2`，同一 `group_id` 点一个其余变灰。
- **容量**：官方上限 5 行、每行 5 个，所以最多 25 个；行宽按**最宽的按钮文本**决定
  （≤6 字 5 列 / ≤10 字 4 列 / ≤14 字 3 列 / 更长 2 列），容量＝列数 × 5。`label` 上限 20 码点。
  `choiceLimits.maxButtonsFor(labels, columns)` 把这层动态容量暴露出去，`/menu` 据此分页，
  不会出现「切了 25 个却只能放下 10 个」导致整卡降级。排不下时整个降级为文字列表，不先截一半。
- **列布局（v1.6）**：`Choice.columns` 声明「每行放几个」，`ChoiceStore` 取卡内最保守的那个，
  连同 `maxButtonsFor(labels, columns)` 一起交给渠道。主菜单固定 **3 列**——标签都很短，
  自适应会挤成 5 列，而 9 个操作正好排成 3×3；会话、工作区、模型这类带长 id 的列表
  **单列**（一行一个），预设、推理（名字长短不一）同样单列；QQ 的单列容量＝5 行，
  菜单分页跟着收，不会发出平台拒收的半份卡片。
- **按钮文本＝「序号 + 按钮信息」**（v1.5）：卡片正文不再拼一遍编号列表，所有信息搬到按钮上，
  一屏能显示的选项更多。只有**能回复序号**的界面才编号；只能用命令回复的导航卡片不编号
  （否则桌面端敲个数字就会被当成选了菜单第一项）。原生提问/审批用选项自己的固定文本；
  扩展命令或压不出短描述的项直接写指令（`/plan off`、`/status`），桌面端照着敲同样有效。
  「原生 askquestion/approval 的后续动作」就属于这一类，见 `extensionNavigation()`。
- **长 id 的按钮文本（v1.6）**：会话按钮写**「短hash 名称」**，不再重复 `/session session-` 前缀；
  工作区写「名称 路径」、模型写「provider/model 名称」，都不带 `/workspace`、`/model`；装不下时
  **省略中间、保留开头和结尾**（路径的头部说明它在哪，尾部才是要挑的那一级目录），
  并尽量保住完整的最后一段——`…/project-name` 比 `…-name` 好认。
  完整 id 仍在正文与 value 里，桌面端照着敲一样有效。
- **单列按钮拿到更宽的预算（v1.7）**：`choiceLimits.maxButtonTextFor(columns)` 让渠道按列数给出
  文本预算——QQ 单列按钮独占整行，给 40 码点（多列仍是 20）；真被平台拒收时整卡降级为文字列表，
  不会丢信息。主菜单的「选择工作区」按钮改称**「切工作区」**，3 列方阵下短一点更好点。
- **按钮上尽量填满一行（v1.8）**：工作区按钮是**「名称 路径」**（`workspaceChoiceButtonText()`，
  名称最多占四成，路径省略中段保留根目录与最后一级）；模型按钮是**「provider/model 名称」**
  （`modelChoiceButtonText()`，放不下名字就把名字截短，剩不足 6 个字时只留完整 id；
  id 本身放不下才省略中间——开头是 provider、结尾是具体型号）。会话按钮仍是「短hash 名称」。
- **回调**：网关订阅 `INTERACTION` intent（`1<<26`），收到 `INTERACTION_CREATE` 后先
  `PUT /interactions/{id}` 回执 `{code:0}`（3 秒内，否则客户端一直转圈），再把
  `data.resolved.button_data` 作为 `actionToken` 交给引擎；由 `ChoiceStore` 校验账号、
  聊天、操作者与会话，渠道层不另做一套判权。
- **回复**：正常优先挂入站消息的 `msg_id`；卡片 15 分钟有效、入站窗口只有 5 分钟，
  过期后改用回调事件的 `event_id` 被动回复，不会点了旧卡片就没反应。
- **降级**：旧版/桌面 QQ 不渲染按钮时显示 `unsupport_tips`，回复序号或文字仍然有效；
  若机器人没有 `INTERACTION` 权限、网关以 4013/4014 断开，会自动摘掉该 intent 重连，
  按钮退化为文字编号，不会把整条连接搭进去。

- **卡片出按钮时不再列出选项**：移除上方编号列表是刻意的选择——按钮已带「序号 + 信息」。
  代价是选项 `description` 不再显示；卡片发送失败时会自动回退到完整文字列表（含描述）。
  菜单、审批、提问如此，**通知卡片**（网页会话的完成/失败提醒）仍然只有文字，详细模式
  仍用 `/detail` 命令——它们不是一次交互，加按钮反而要维护一套跨会话的路由。

## 4. 配置

### 账号级（`~/.dsh/dsh-im-connect/channels.json`）

```jsonc
{
  "channels": {
    "qq_xxxxxxxx": {
      "config": {
        "notifyChatId": "g:0123456789ABCDEF", // 可选；g: 前缀表示群聊，缺省推给机器人主人
        "notifyEnabled": "1",                 // "0" 关闭该账号的推送（白名单模式）
        "notifyDefault": "0",                 // "1" 未单独设置的会话也默认监听；缺省 "0"（新会话不推）
        "notifySubagent": "0",                // "1" 连子 Agent 一起监听；不写则用插件配置
        "notifyEvents": "end,error,abort,max-tokens,pending" // 可选；空串表示一项都不发
      }
    }
  }
}
```

`notifyEvents` 的取值：`end`（完成）、`error`（失败 / 阻塞 / 中断，三项共用一个开关）、`abort`（用户手动停止）、
`max-tokens`、`pending`（审批 / 回答 / 计划确认）。别名：`complete`→`end`、`aborted`→`abort`、
`approval|question|plan`→`pending`。

目标解析顺序：`notifyChatId` → `ownerOpenId`（连接时记录）→ 白名单首个用户 → 最近登记的聊天。

### 插件级（profile 的 patch 层）

```yaml
- id: im-connect-fork
  name: 'dsh-im-connect-fork'
  config:
    notifyNonIm: true        # 总开关，默认 true
    notifyIntervalSecs: 5    # 单会话冷却，默认 5
    notifySettleSecs: 1.2    # 收口静默期，默认 1.2；0 = 立刻发
    notifyBodyChars: 600     # 精简摘要上限，默认 600（下限 50）
    notifySubagent: false    # 子 Agent 是否也推，默认否；账号级可由 /notify subagent on 覆盖
    notifyVerbosity: brief   # brief（默认）/ detail：所有会话按详细渲染
    notifyHistoryTurns: 3    # 详细模式带最近几轮，默认 3；0 关闭
```

### 聊天命令

| 命令 | 作用 |
| --- | --- |
| `/notify` | **监听全局/指定会话**：默认监听全局（所有非 IM 会话的完成、失败、等待都推到这里）；查看当前状态：监听范围、目标、子 Agent 开关、监听名单、最近走通的通路与失败原因 |
| `/notify all` | **切换全部**（不动子 Agent 设置）：当前全开就全关；当前全关或只开了几个就全开。全开/全关后名单清空（跟随全局即可） |
| `/notify <短id>` | **只监听这个会话**：关掉全局监听并把它写进白名单；其余未单独开启的会话不再推。已经单独开启的别的会话**不受影响** |
| `/notify on` / `off` | 当前**正在响应**的会话（本聊天绑定的那个，同无参 `/detail`）单独开启 / 关闭；已接入的会话被显式开启后，除被动回复外还会额外推一份完成摘要 |
| `/notify on subagent` / `off subagent` | 当前会话的子 Agent 开关 |
| `/notify subagent`（或 `all subagent`） | 全局子 Agent 开关；`subagent on` / `subagent off` 也接受，不带 on/off 是切换（默认不监听） |
| `/notify <短id> subagent` | 该会话的子 Agent 开关（切换；也可写 `subagent on|off`）。**全局与它都开着才监听**子 Agent |
| `/notify here` | 把当前聊天设为推送目标（群聊/私聊的 id 不同，不必手抄） |
| `/notify reset` | 清除显式目标、全局开关、子 Agent 选择与会话级名单，回到默认（机器人主人 + 插件配置） |
| `/detail` | 查看账号默认与处于详细模式的会话 |
| `/detail on <短id>` / `/detail off <短id>` | 按会话升级 / 恢复精简；不带 id 时用当前聊天绑定的会话 |
| `/brief [短id]` | 等同于 `/detail off` |
| `/disconnect`（别名 `/detach`） | **暂停响应、继续监听**：普通消息（含附件）不再提交给 DSH、也不回复，已接入会话的输出仍照常送到这里；命令仍可用。`/respond on` 或 `/session`（菜单里选会话）即恢复。状态落盘（`<状态目录>/disconnected.json`，含当时工作区供 `/new` 回原目录），重启后仍有效 |
| `/respond`（别名 `/resume`） | 查看或切换本聊天的响应：`on` 恢复、`off` 暂停（等同 `/disconnect`）。**新开的会话默认暂停**，`/new`、`/workspace` 之后要先 `/respond on` 才会接话 |
| `/new` / `/workspace <路径>` | 新会话**默认不响应、不监听**：创建后先把聊天置为暂停，并提示 `/respond on`、`/notify on` |
| `/status`（暂停响应时） | 首行明确写「响应：已暂停」，不再落到「当前没有会话」 |

### 3.3 暂停响应（`/disconnect` / `/respond`）

「先回我一句，别急着提交」的显式开关，与 `/unbind` 的分工是：

| | `/disconnect` | `/unbind all` |
| --- | --- | --- |
| 普通消息提交 | 停止（命令仍可用） | 不停止——下一条普通消息会自动新建/恢复会话 |
| 会话输出推送 | **继续**（登记保留） | 停止（登记解除） |
| 恢复方式 | `/new`、`/session`、`/workspace`、菜单选会话 | 同上 |

- 断开后普通消息（文字、图片、文件）一律不提交给 DSH，也不回任何提示；命令仍可用。
- **新开的会话默认暂停**：`/new` 与 `/workspace` 建完就把聊天置为暂停（不接普通消息），
  `/session` 显式选中已有会话、`/respond on` 才会恢复。首次发消息自动建的会话仍直接回答——
  否则没有任何入口能把它打开。
- 恢复：`/respond on` 清掉标记；`/session <序号|ID>` 或菜单里选中会话同样会清掉。
- **不影响监听全局**：非 IM 会话的动态推送（`/notify`）走另一条通路，照常推送。
- 状态与当时的工作区写在 `<状态目录>/disconnected.json`，重启 DSH 后仍生效；`/new` 会回到原工作区。
- `/menu` →「选择会话」列表末尾有「断开接入」按钮，和选会话是同一个决策。

### 3.3.1 监听范围的三层状态

`/notify` 的「监听」有两个层级，缺一层都说不清「为什么这个会话没推」：

| 层级 | 存在哪里 | 缺省 | 谁能改 |
| --- | --- | --- | --- |
| 账号总闸 | `channels.json` 的 `notifyEnabled` | 开 | `/notify all`、`/notify <短id>`（会关掉它）、`/notify reset` |
| 未标记会话的默认 | `channels.json` 的 `notifyDefault` | **关**（新会话不推） | `/notify all` 一起切换 |
| 会话级开关 | `<状态目录>/notify-sessions.json` | 跟随全局 | `/notify <短id>`、`/notify on|off` |
| 会话级子 Agent | 同一个文件 | 跟随全局子 Agent | `/notify <短id> subagent`、`/notify on|off subagent` |

- **有效开关**：会话级写过就用它，否则看 `notifyDefault`（缺省关）。所以**新开的对话默认不监听**；
  要它推送，用右键菜单「监听」、`/notify on` 或 `/notify <短id>`。`/notify all` 打开的是「默认也监听」。
- **子 Agent**：账号全局开关 **且** 父会话的开关都开着才推；子 Agent 自己的 id 不进白名单，
  它跟随父会话的监听状态（`/notify <父id>` 之后子任务照推，前提是子 Agent 开关开着）。
- **已接入的会话**默认交给被动回复，不重复推；只有被显式开启（`/notify on` 或 `/notify <短id>`）
  才额外推一份完成摘要——长任务不想守着网页时用得上。
- 名单上限 200 条/账号，文件损坏会备份后回退为空（与 `channels.json` 同一套原子写）。

### 3.4 侧栏会话图标（单独监听 / 单独响应）

会话行前的品牌图标只在「单独」状态下改样式；两者都没有的会话保持默认品牌图标不变。

| 状态 | 图标 |
| --- | --- |
| 单独监听 + 单独响应 | 蓝色（`var(--dsw-alias-brand-primary)`，DSH 默认蓝） |
| 只单独监听（`/disconnect` 暂停响应后） | 白色边缘、透明填充 |
| 只单独响应（默认监听全局时的绑定会话） | 白色 |
| 都没有（未接入 / 已解绑 / 全局监听开着且无绑定） | 默认品牌图标（不变） |

判定口径（服务端 `channelSessions()` 计算，随 `/channels` 轮询下发）：

- **单独监听**：`!detached && !muted`、会话级有效开关打开，且**全局默认监听关闭**才成立——
  全开时视作没有单独监听。新会话默认是关的，所以默认不亮这个状态。
- **单独响应**：`!detached` 且该聊天未被 `/disconnect` 暂停。
- `/new` 后旧会话转入历史（detached），两个状态都不算；新会话两者都算。

客户端（`scripts/fork-identity.mjs` 的 `CLIENT_PATCHES`）把状态缓存进成员表，`sessionIconVariant()` 映射成
`both` / `listen` / `reply` / 空串，空串不加 `data-state`，即保持默认图标。

### 3.5 侧栏右键菜单（监听 / 响应）

会话行的右键菜单走宿主官方的 keyed 插槽 `contextMenu.content`（键为 `target.kind`，会话菜单是
`session`）。插槽把 `target.value.sessionId` 直接交给组件，所以菜单项操作的一定是右键命中的那个会话，
不需要从 DOM 猜 id、也不会被宿主菜单的复用影响。只在本插件接入过的会话（`channelSessionState()` 有值）
上渲染，普通会话的菜单保持原样。

| 菜单项 | 作用 | 等价命令 |
| --- | --- | --- |
| 监听：开/关 | 写会话级监听开关，立即影响推送与图标 | `/notify on` / `notify off`（当前会话） |
| 响应：开/关 | 暂停 / 恢复该聊天对普通消息的响应 | `/respond off` / `respond on` |

点击后走 `POST <API_BASE>/session-flags`（`{ sessionId, listening?, responding? }`），
响应里带回最新 `groups`，客户端复用同一套成员表刷新图标与菜单状态，不需要等下一次轮询。

## 5. 与上游的差异

| 文件 | 变更 |
| --- | --- |
| `src/engine/session-notify.ts` | 新增。回合快照、通知格式化、去重/限流、目标解析、`/notify` 契约、详细模式渲染与历史 |
| `src/engine/detail-mode.ts` | 新增。详细模式名单：按会话升级、落盘、上限与淘汰 |
| `src/channels/qq.ts` | 新增 `sendNotification()` 与 `isQqProactiveRejection()`；记录入站时间与被动回复配额；`sendText()` 增加 `reply`/`active` 路由、`keyboard` 与 `event_id`；新增 `sendChoices()`、`INTERACTION_CREATE` 回调与 intent 降级 |
| `src/engine/types.ts` | 新增 `NotificationMode`、`NotificationUnavailable`、`ChannelAdapter.sendNotification?` |
| `src/engine/gateway.ts` | 全局会话事件接入通知器；审批/提问在无绑定时只提醒；新增 `/notify` 与 `/detail`；`NotifyWiring` |
| `src/manager.ts` | 推送目标解析、账号级配置读写、通知器接线 |
| `src/index.ts` | `notifyNonIm` / `notifyIntervalSecs` / `notifySettleSecs` / `notifyBodyChars` / `notifySubagent` / `notifyVerbosity` / `notifyHistoryTurns` 插件配置 |
| `src/engine/command-messages.ts`、`chat-commands.ts` | 新增文案的中英对照与 `/help` 说明 |
| `tests/session-notify.test.mjs`、`tests/qq-notify.test.mjs` | 新增 41 个用例（含子 Agent 监听开关、等待类通知的过滤与子任务计数，+11） |
| `tests/detail-mode.test.mjs` | 详细模式名单、渲染、历史采集与 `/detail` 命令，11 个用例 |
| `tests/qq-choices.test.mjs` | 内联键盘载荷、单聊/群聊回调、回执与 `event_id` 回复，6 个用例 |
| `COVERAGE.md` | 与 tlnotify README 的逐条对照（覆盖 / 部分 / 未覆盖） |

IM 会话的投递路径、交付记录、`/delivery` 补发、话题命名等逻辑一行未改。

### 5.1 上游同步

上游每个 release 用 `git fetch upstream && git merge upstream/main` 合入。冲突集中在
`package.json`（版本与包名）与 `lib/*.map`（随仓库提交的构建产物）：前者保留 fork 自己的，
后者一律取本地版，随后 `npm run build` 会重新生成，不会留下不一致。

| 上游版本 | 合入到 | 内容 |
| --- | --- | --- |
| v1.0.18 | v1.10.4 | 区分 `max-tokens` 与用户取消：进度卡片不再一律显示 🚫已取消（有内容未全部送达时才 ❌处理失败，否则 ✅已结束），收口文案改为「本次处理已达到输出长度上限…可发送「继续」接续生成。」；`assets/icon.svg` 作为插件图标 |
| v1.0.19–1.0.35 | v1.11.0 | 分段回复（`segments.ts`，QQ 开放，账号级开关+随机间隔）；思考过程折叠（Telegram `sendThinking`）；空闲换会话；IM 会话 id 统一为 `dsh-im-session-<UUID>`（保留 `im:` legacy 解析）；交付守护（未认领回合守护、收口串行化 `KeyedSerialQueue`、`requiresDefinite`/`cardUnknown` 重试判定）；文件投递严格对齐宿主 tool-present；任务树过滤（`taskTreeSessions`）；**API 前缀迁到 `/api/michengai/<name>` 命名空间**；**移除在线更新器**（`plugin-updater.ts` 与设置页更新 UI 一并删除）；客户端 8 语言 i18n；Telegram 约 20 项修复（重试、冷却、占位清理、群触发策略、折叠思考） |
| v1.0.36–1.0.62 | v1.12.0 | **DSH 0.2.3 → 0.3.0-rc.1 适配**（peer 上界 `<0.4.0-0`、cordis 4.2 稳定化、devDeps 钉 `0.3.0-rc.1`）；飞书群发者身份/mentions 注入与思考块；会话归档探测与 `/steer` 拒绝归档会话；多账号 `channelSessions()` 按 accountId 分组 + `accountGroupLabel`；群聊准入策略 `resolveGroupAccess`；审批详情统一 `buildApprovalPrompt`（displayReason 本地化、关键参数摘要）；离线恢复/工作区启动对齐。fork 侧：`approvalPrompt` 随之走上游封装（IM 独占语义，并行文案仍在 `formatPendingNotice`）；三态字段（listening/responding/notify）移到 `SessionRecord` 并由多账号 `channelSessions()` 下发；客户端原会话状态补丁拆为 5 个小补丁适配新版 `client.js`；`isSelectableSession`/`modelCatalog()` 新 helper 与 fork 按钮定制融合 |

`max-tokens` 这个修法与本 fork 的 v1.9.0 兜底是**互补的两条出口**，同一轮只会走一条：
这一轮有 IM 进度卡片时由上游收口文案负责（卡片存在 → 兜底不介入）；没有卡片时
（例如从网页发起、会话却绑着 IM）由 fork 的兜底补一条 `[达到上限]`。

**v1.11.0 起 fork 与上游对齐、不再分歧的两处**：

1. **IM 绑定会话的审批**回到上游语义——提示只在 IM 里出（不并行原生弹窗），投递失败即 `rejected`，
   IM 提示超时即 `cancelled`。原先「原生提示与 IM 并行、谁先答算谁」只保留在**非 IM 会话**的
   bridge 路径（`bridgeRemoteApproval`：通知挂按钮 + 原生提示并行 + `holdRemoteSignal` 撤弹窗）。
   理由：上游 v1.0.19 起有整套交付守护测试（`tests/telegram-interaction-retry.test.mjs` 等）
   钉死这套语义，fork 侧分歧只有 3 条自写测试，维护成本不对等。
2. **`user-questions/request` 钩子不兜底**：该通路用 `throw` 回答宿主「IM 里问不了」，
   兜底成 `next()` 会把控制流吞掉。审批钩子仍保留 `.catch(() => next())`（审批不靠异常表达拒绝）。

**身份跟随上游变更**：`API_BASE` 改为 `/api/michengai/dsh-im-connect-fork`；在线更新器删除后
`UPDATE_ENDPOINT` 与 `scripts/fork-identity.mjs` 的更新端点规则一并移除；客户端 8 语言后
`settings.label`/`settings.title` 不再相邻，改为 4 条独立的可选改写（中英各两条）。

## 6. 安装与升级

仓库：<https://github.com/WayneFerdon/dsh-im-connect>

```bash
npm install            # 依赖
npm run build          # tsc + 客户端产物（会按 -fork 身份改写 lib/client.js）
npm test               # 构建后跑全量用例
npm pack --ignore-scripts   # 产出 dsh-im-connect-fork-<版本>.tgz
```

装进 profile（`desktop` 由 Electron 应用独占，用 CLI 的 plugin 子命令装依赖即可）：

```bash
# 从源码目录装（推荐：改完只要 npm run build，再跑一次这条刷新）
dsh plugin --profile desktop add file:C:/Users/WayneFerdon/WorkBuddy/ds-im-connect-fork/source

# 或从打包产物装（更接近发布形态）
dsh plugin --profile desktop add file:<绝对路径>/dsh-im-connect-fork-1.4.0.tgz
```

`dsh plugin add` 会把它同时写进 `package.json` 的 `dependencies` 和
`dsh.profile.bundles`，**下次启动 DSH 时生效**（bundle 是启动时组合的，不会热加载）。

- **与上游并存**：包名、插件名、状态目录、HTTP 前缀、客户端插槽 id 全部带 `-fork`（见第 0 节），
  两者可以同时出现在 `bundles` 里。设置页会出现两个条目：「IM助理」与「IM助理·Fork」。
- **同一个 QQ 机器人只能接一个**：两个插件都要收消息时必须配不同的 AppID，或只让其中一个
  `receiveEnabled: true`。
- **状态不共享**：fork 从空配置开始，不会去读上游的 `channels.json`。要把现有账号迁过来：
  `cp ~/.dsh/dsh-im-connect/channels.json ~/.dsh/dsh-im-connect-fork/`，然后在新面板里确认接收开关。
- **没有在线更新**：上游 v1.0.31 起删除了更新器（`plugin-updater.ts` 与设置页更新 UI），fork 跟随；
  升级靠替换源码目录后 `npm run build`。
- 仓库已包含构建产物 `lib/`，宿主直接加载它；改完源码务必重新 `npm run build`。
- 从源码目录安装时 pnpm 用**硬链接**把文件挂进 profile：`npm run build` 之后已安装的插件立刻是新代码，
  不必重装。只有**新增**文件（例如新模块）才需要再跑一次 `dsh plugin add`，否则 profile 里没有那个文件。

## 7. 验证

- `npm run build` 通过。
- `node --test tests/*.test.mjs`：1297 通过 / 17 失败。这 17 项在本 fork 的基线上就是失败的
  （`ApprovalBroker` 定时器、钉钉回执、Telegram 长回复、合并窗口），与本次改动无关。
- `tests/adapter-host.test.mjs` 用**真实的 `@deepseek-ai/cordis` Context**（devDep 钉在 0.2.1-rc.3）
  调 `apply()`，断言：API 前缀是 `/api/dsh-im-connect-fork`、更新端点用 fork 包名、状态目录落在
  `$DSH_HOME/dsh-im-connect-fork`、启动日志写出 `[boot] apply 完成`、没有残留上游路径。
- `tests/identity.test.mjs` 锁住服务端常量、构建脚本、`package.json`、`cordis.patch.yml` 与
  `lib/client.js` 五处身份一致；上游客户端锚点变化会让构建直接失败。

## 8. 已知边界

- **群里主动推送**通常不可用，群聊目标实际会走被动回退，因此需要群内最近有人 @ 过机器人。
- **插件重启后没有 `msg_id`**，此时只能主动推送；主动推送又被拒时通知会丢，`/notify` 会留下失败原因。
- **被动回退只在同一聊天内**。跨聊天借用别人的 `msg_id` 虽然能提高送达率，但会把网页会话的内容推进
  另一个群，属于隐私降级，这里不做。
- 通知正文是纯文本 + 轻量 markdown，不带动图表/附件；完整结果和文件仍在网页会话里。
- **通知卡片没有按钮**：`sendNotification` 只发文本；菜单/审批/提问的按钮不适用于这种一次性提醒。
  也没有「回复某条通知就回到那个网页会话」的回注——要继续聊，先用 `/sessions` 接续。
- **详细模式没有按钮**：`/detail` 是唯一入口；精简通知的元信息行会带「看细节 /detail 短id」，
  复制回来即可。升级只影响之后的通知——已发出的消息平台没有编辑接口。
- **详细模式的历史在内存**：进程重启后，第一轮通知的「最近 N 轮」是空的；名单本身不丢。
- tlnotify README 里的**通知按钮**（会话短id / 详细模式）、三层回复路由、`/mode` 会话范围、
  设置页，本 fork 都没有实现，逐条理由见 [COVERAGE.md](COVERAGE.md)。IM 会话内的菜单、审批、
  提问按钮已经补齐（见 3.2）。
