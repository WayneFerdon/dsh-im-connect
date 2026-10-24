# 与 tlnotify README 的逐条对照

对照对象：`dsh-plugin-tlnotify` 的 [README](https://github.com/ltl0312/my-dsh-plugins/blob/main/packages/tlnotify/README.md)（本机 v1.0.0 安装副本，699 行）。
结论口径：**覆盖**＝本 fork 有等价或更强的实现；**部分**＝能力在但形态不同／有约束；**未覆盖**＝本 fork 不做，理由见文末。

## 结论摘要

| 分类 | 覆盖 | 部分 | 未覆盖 |
| --- | --- | --- | --- |
| 推送机制（用户这次要的） | 6 | 1 | 0 |
| 通知内容与事件 | 8 | 0 | 0 |
| 会话范围与多机器人 | 0 | 2 | 3 |
| IM 侧交互（按钮 / 回注 / 命令） | 4 | 2 | 4 |
| 配置与界面 | 3 | 2 | 2 |

**一句话**：README 里「怎么把动态推出去」的部分已经覆盖；「推出去之后怎么在 IM 里操作」的部分基本没覆盖，这是本 fork 刻意划的边界。详细模式（#19 #22 #26）已按会话补齐；IM 会话内的菜单/审批/提问按钮（#3 #13）也已补齐，通知卡片仍只有文字。

## 一、核心特性

| # | tlnotify README | 本 fork | 说明 |
| --- | --- | --- | --- |
| 1 | 一个通道看全部会话；标题三段式 `DSH · 项目 · 短id · 事件` | 覆盖（等价） | 标题是 `[事件] 项目 · 会话名`，短 id 在正文元信息行。事件标签从末尾移到行首，因为 QQ 列表页只显示首行；有会话标题时优先用标题（比短 id 更可读），无标题才退短 id |
| 2 | 九类事件 | 覆盖 | 六类收口（完成 / 失败 / 已阻塞 / 达到上限 / 异常中断 / 已停止）＋三类等待（审批 / 回答 / 计划确认）。`forked` 与未知原因**不推**，与 tlnotify 一致 |
| 3 | 能点按钮（允许/拒绝、选项、批准计划、会话短id、详细模式） | 覆盖（IM 交互） | `/menu`、会话/模型/预设选择、审批、提问都发 QQ 内联键盘；点击走 `INTERACTION_CREATE`，旧版/桌面端回退文字编号。**通知卡片**仍无按钮：会话短id / 详细模式用 `/detail` 与标题里的短 id 替代 |
| 4 | 能定向回复（三层路由 → 兜底 → 回显「已发给 X」） | 未覆盖 | 非 IM 会话没有回注通道。IM 会话仍由本插件原有的会话绑定路由。替代路径：`/sessions` 选中该会话接续（变成 IM 会话），之后正常对话 |
| 5 | 零公网依赖（WebSocket 长连接） | 覆盖（原本具备） | QQ 渠道本来就是出站 WebSocket + HTTPS，主动与被动推送都不需要公网入口 |
| 6 | 每台机器人各自订阅（all / single / filter） | 部分 | 有账号级开关（`notifyEnabled`），但推送固定用第一个可用账号，没有 per-bot 的会话范围与白名单 |
| 7 | 不刷屏：完成门控、`会话:seq` 去重、正文聚合、长文本分片 | 覆盖 | 1.2 秒静默期 + 开新轮作废 + 按 `会话:回合:结论` 去重 + 单会话 5 秒冷却 + 全局 60 秒 12 条 + 正文上限。**差异**：通知截到单片以内，不做多片（分片会让「整条重发」出现半截重复） |
| 8 | 重启不丢（路由表 / 范围 / 详细模式落盘） | 覆盖（详细模式名单） | 详细模式名单写 `notify-detail.json`，重启仍生效。路由表本来就不存在（没有回注路由）；去重表在内存，重启瞬间可能对同一回合再推一次，窗口极小 |

## 二、QQ 通道

| # | tlnotify README | 本 fork | 说明 |
| --- | --- | --- | --- |
| 9 | 主动 + 被动双通路 | 覆盖 | 主动推送（无 `msg_id`）失败时回退同聊天的被动回复窗口；IM 会话保持被动优先 |
| 10 | 主动消息被拒的识别与提示 | 覆盖 | 只认官方错误码 11244 / 22009 与明确措辞（普通 403、超时、断网不降级）；`/notify` 显示最近失败原因 |
| 11 | 被动窗口与次数上限 | 覆盖（更保守） | tlnotify 用 60 分钟 / 4 次；本 fork 用 4.5 分钟 / 4 次（官方窗口是 5 分钟）。窗口外直接判「不可用」，不发一条注定被拒的请求 |
| 12 | 纯文本 / 原生 Markdown 互斥载荷 + 回退 | 部分 | 沿用 im-connect 既有行为：默认 Markdown，50055/50056/50057 自动回退纯文本；没有「纯文本优先」的开关 |
| 13 | 按钮键盘（`action.type=1`、`visited_label`、`unsupport_tips`） | 覆盖 | `action.type=1` 回调按钮、`permission.type=2`、同 `group_id` 点后变灰；最多 5 行、每行最多 5 个（共 25），行宽按最宽按钮文本自适应，label ≤20 字符。`INTERACTION_CREATE` 先 `PUT /interactions/{id}` 回执，再按 `actionToken` 走 ChoiceStore。按钮文本＝「序号 + 信息」，卡片正文不再列编号；能用命令回复的导航卡片不编号，避免抢占数字聊天 |
| 14 | 引用回复（`ref_msg_idx` / `msg_elements`） | 未覆盖 | 本插件的 QQ 渠道能**读**引用内容并拼进提问，但不用于「按引用把回复路由回某个网页会话」 |
| 15 | 扫码绑定目标 id | 覆盖（本来就有） | im-connect 的 QQ 账号扫码绑定 + `ownerOpenId` 自动记录；`/notify here` 还能把当前聊天直接设为目标 |
| 16 | `sessionFilter` 会话白名单 | 未覆盖 | 同 #6 |

## 三、配置

| # | tlnotify README | 本 fork | 说明 |
| --- | --- | --- | --- |
| 17 | `events`: onTurnEnd / onError / onAborted / onPending / onMaxTokens / includeSubagent | 覆盖 | `notifyEvents` 支持 `end,error,abort,max-tokens,pending`（blocked/interrupted 跟随 error，与 tlnotify 相同）；`notifySubagent` 默认 false |
| 18 | `content.includeMetadata`（耗时 / 工具数 / token） | 覆盖（固定） | 固定带「用时 / 工具次数」；详细模式再加「工具：bash×3」与失败项。token 数没有纳入，通知只强调结果与耗时 |
| 19 | `content.includeUserPrompt` | 覆盖（详细模式） | 升级为详细模式的会话在正文带「你刚才问：…」；默认不显示（tlnotify 的默认值也是 false） |
| 20 | `content.maxBodyChars`（默认 1800，200–20000） | 覆盖 | `notifyBodyChars`，默认 600，下限 50。比 tlnotify 小，因为 QQ 单条上限 2000 码点且通知要一眼看完 |
| 21 | `routing`: allowPrefix / fallback / tableTtlDays / echoTarget | 未覆盖 | 没有回注路由，这四项无对应物 |
| 22 | `session` / `global` 渲染（详细模式、历史轮次、内容开关） | 覆盖（按会话） | 默认精简（标题 + 摘要 + 元信息）；`/detail` 按会话升级，带提问、最近 N 轮、工具构成与失败项，摘要上限放宽到 1200 字。账号级 `notifyVerbosity: detail` 相当于 tlnotify 的 `normal` |
| 23 | 配置权威性与热生效（`config.json`） | 部分 | 插件级 `notifyNonIm` / `notifyIntervalSecs` / `notifySettleSecs` / `notifyBodyChars` / `notifySubagent` / `notifyVerbosity` / `notifyHistoryTurns` 走 profile patch；账号级 `notifyChatId` / `notifyEnabled` / `notifyEvents` 走 `channels.json`。`/notify` 与 `/detail` 改完立即生效，只有插件级配置需要重载 |

## 四、设置页（GUI）

| # | tlnotify README | 本 fork | 说明 |
| --- | --- | --- | --- |
| 24 | 设置 →「通知助手」整页（状态栏、通道卡片、向导、扫码、测试连接、密钥脱敏） | 未覆盖 | 本仓库只提交了构建好的 `client.js`，**没有客户端源码**，无法加设置页；配置改用 `/notify` 与 JSON |

## 五、IM 命令与等待作答

| # | tlnotify README | 本 fork | 说明 |
| --- | --- | --- | --- |
| 25 | `/mode`、`/mode global`、`/mode session` | 未覆盖 | 没有 per-bot 会话范围，见 #6 |
| 26 | `detail` / `undetail` 详细模式 | 覆盖（命令替代按钮） | `/detail`、`/detail on`、`/detail off`、`/brief`，名单落盘、上限 100、重启不丢。通知卡片没有键盘，精简正文的元信息行带「看细节 /detail 短id」，复制回来即可 |
| 27 | `stop` 中止当前会话 | 覆盖（本来就有） | im-connect 的 `/stop`，作用于当前绑定的会话 |
| 28 | `<短id> 你的话` 显式定向投递 | 未覆盖 | 见 #4 |
| 29 | 等待作答：文字作答 / 多选 / 计划确认 / 抢答「攥住」 | 部分 | 审批已与 tlnotify 一致：原生提示照常弹出、IM 并行可答、谁先答用谁（见 FORK.md 第 1 节）；提问与计划确认仍由 IM 接管（编号/文字作答），**非 IM 会话一律不接管**，只推提醒并写明「请在网页处理」 |
| 30 | 结算按会话找最新等待请求；抢答窗口 50 秒 | 部分 | IM 会话由 im-connect 的 ApprovalBroker / QuestionBroker 负责；非 IM 会话不参与结算，因此也不存在「抢答丢失」问题 |

## 六、文件与状态

| # | tlnotify README | 本 fork | 说明 |
| --- | --- | --- | --- |
| 31 | `config.json` / `state.json` / `plugin.log`（1 MiB 轮转） | 部分 | `channels.json` + `sessions.json` + `gateway.log`（按大小轮转）。没有 `state.json`，因为没有要落盘的路由表 |

## 七、刻意不覆盖的项与理由

1. **通知卡片上的按钮（#3 #26）**：菜单/审批/提问的按钮已补齐；但通知本身不是一次交互，加「会话短id / 详细模式」按钮需要维护一套跨会话路由，收益不如 `/detail` 命令直接。QQ 键盘也只在较新手机端渲染，旧版/桌面端会显示 `unsupport_tips`，仍需保留文字回退。
2. **定向回复 / 回注（#4 #14 #28）**：往一个网页会话里注入消息，等于让 IM 的任意一句话都能驱动本机 Agent，需要会话归属、工作区 ACL、并发与幂等一整套约束。im-connect 的既有模型是「先绑再聊」（`/sessions` → 接续），本 fork 没有绕开这个模型。tlnotify 敢做，是因为它本来就只服务「通知回话」这一条窄路径。
3. **每台机器人各自订阅（#6 #16 #25）**：im-connect 的账号模型是「一个账号一套助理配置」，不是「多个订阅者共享一份事件流」。硬套 per-bot 白名单会与账号级 `cwd` / 权限语义打架。当前取第一个可用账号，账号级可整体关闭。
4. **设置页（#24）**：仓库里只有构建产物，没有 UI 源码；新增界面只能靠反向改 bundle，不可维护。
5. **详细模式默认关闭（#22 #26）**：带历史与工具明细会让通知变长，与「一眼看完」冲突，所以默认仍是精简；
   需要时按会话 `/detail` 升级，或 `notifyVerbosity: detail` 全局打开。历史只保留最近 `notifyHistoryTurns` 轮，
   且不落盘——重启后第一轮通知没有「最近 N 轮」。

## 八、如果要继续补齐，性价比排序

| 优先 | 事项 | 代价 | 说明 |
| --- | --- | --- | --- |
| 1 | 账号级 `notifySessions` 白名单（只推指定会话/项目） | 小 | 纯过滤，不触碰回注 |
| 2 | 多 QQ 账号逐台订阅（每台各自范围与开关） | 中 | 需要给每账号独立的通知器状态 |
| 3 | 通知底部附「回复该消息可在网页继续」的操作指引 | 小 | 纯文案，缓解 #4 的落差 |
| 4 | IM 回注（`<短id> 你的话` → 该网页会话） | 大 | 需要会话归属、ACL、并发与幂等；建议先只支持「已通过 `/sessions` 接续」的会话 |
| 5 | 设置页面板 | 大 | 需要客户端源码或反向工程 bundle |
