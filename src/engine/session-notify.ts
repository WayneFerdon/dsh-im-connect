/**
 * 非 IM 会话的动态通知。
 *
 * IM 里发起的会话已经有对话窗口，输出直接沿用原有的被动回复；从网页或桌面端
 * 发起的会话没有这条通路，只能在回合收口时主动推一条通知。这里负责把零散的
 * 会话事件收敛成「一个回合一条消息」，并交给渠道按主动优先、被动兜底的顺序
 * 发送。
 */
import { assistantText } from './assistant-text.js'
import type { Choice } from './choices.js'
import { replyText, withReplyLocale } from './command-locale.js'
import { DetailModeStore } from './detail-mode.js'
import { readSessionTitle } from './session-title.js'
import type { ChannelAdapter, NotificationMode } from './types.js'

/** 推送目标：账号实例 + 聊天。群聊 chatId 保留 `g:` 前缀，与 QQ 渠道一致。 */
export interface NotifyTarget {
  channelId: string
  chatId: string
  kind: 'dm' | 'group'
}

export interface ResolvedNotifyTarget {
  target: NotifyTarget
  channel: ChannelAdapter
}

/**
 * 哪些动态值得打扰用户。默认全开，可在账号配置里逐项关闭。
 *
 * 分段与 tlnotify 的 `events` 对齐：`error` 同时管「执行被阻塞」和「异常中断」，
 * 它们都是「出事了」；`maxTokens` 单独一档，因为它是可预期的截断而不是故障。
 */
export interface NotifyEvents {
  end: boolean
  error: boolean
  abort: boolean
  maxTokens: boolean
  pending: boolean
}

export const DEFAULT_NOTIFY_EVENTS: NotifyEvents = { end: true, error: true, abort: true, maxTokens: true, pending: true }

export type NotifyEventKind = keyof NotifyEvents

const EVENT_ALIASES: Record<string, NotifyEventKind> = {
  end: 'end',
  complete: 'end',
  completed: 'end',
  error: 'error',
  blocked: 'error',
  interrupted: 'error',
  abort: 'abort',
  aborted: 'abort',
  maxtokens: 'maxTokens',
  'max-tokens': 'maxTokens',
  tokens: 'maxTokens',
  pending: 'pending',
  approval: 'pending',
  question: 'pending',
  plan: 'pending',
}

/** 配置里的 `notifyEvents` 用逗号分隔；未知项忽略，空串表示一项都不发。 */
export function parseNotifyEvents(input: string | undefined): NotifyEvents {
  if (input === undefined) return { ...DEFAULT_NOTIFY_EVENTS }
  const names = new Set(input.split(/[\s,;]+/).map(item => item.trim().toLowerCase()).filter(Boolean))
  const events: NotifyEvents = { end: false, error: false, abort: false, maxTokens: false, pending: false }
  for (const name of names) {
    const key = EVENT_ALIASES[name]
    if (key) events[key] = true
  }
  return events
}

export interface NotifyFailure {
  at: number
  sessionId: string
  reason: string
}

export interface NotifyStatus {
  /** 最近一次成功推送走通的通路。 */
  mode?: NotificationMode
  lastAt?: number
  failure?: NotifyFailure
}

/** 一次工具调用的痕迹：详细模式用它列出工具构成与失败项。 */
export interface ToolTrace {
  name: string
  callId?: string
  /** undefined 表示还没看到结果（回合被中断时很常见）。 */
  ok?: boolean
  error?: string
}

/** 上一轮留下的足迹：只够回答「之前问过什么、用过什么工具」。 */
export interface TurnHistoryEntry {
  prompt?: string
  tools: string[]
}

/** 状态页里的白名单条目。 */
export interface NotifySessionView {
  sessionId: string
  title?: string
  /** 会话级开关；缺省（undefined）表示跟随账号全局。 */
  enabled?: boolean
  /** 该会话的子 Agent 开关；缺省跟随全局。 */
  subagent?: boolean
}

export interface NotifyControlStatus {
  /** 该账号所在渠道是否具备通知投递能力。 */
  supported: boolean
  /** 账号级总闸：关掉后只推白名单里的会话。 */
  enabled: boolean
  /** 未标记的会话是否默认监听（`/notify all` 打开时也是它）。 */
  defaultListening: boolean
  /** 账号级子 Agent 开关；与 tlnotify 的 `includeSubagent` 同一开关。 */
  includeSubagent: boolean
  /** 白名单里被显式开启的会话数（全局关闭时它们仍然会推）。 */
  watching: number
  target?: NotifyTarget
  sessions: NotifySessionView[]
}

/** `/notify` 的读写入口；账号状态在管理器手里，这里只声明契约。 */
export interface NotifyControl {
  status(channelId: string): NotifyControlStatus
  set(channelId: string, patch: { chatId?: string; kind?: 'dm' | 'group'; enabled?: boolean; defaultListening?: boolean; subagent?: boolean; reset?: boolean }): { ok: boolean; error?: string }
  /** `/notify all`：当前全开就全关，否则（全关或部分关）全开。不动子 Agent 状态。 */
  toggleAll(channelId: string): { ok: boolean; error?: string; listening?: boolean }
  /**
   * 会话级设置。`exclusive` 同时关掉账号全局开关——`/notify <短id>` 的「只监听这个会话」，
   * 其余没被单独开启的会话自然不再监听。
   */
  setSession(
    channelId: string,
    sessionId: string,
    patch: { enabled?: boolean; subagent?: boolean },
    options?: { title?: string; exclusive?: boolean },
  ): { ok: boolean; error?: string }
}

export interface NotifyOptions {
  /**
   * 当前的推送目标；返回 undefined 表示这个会话（或这个账号）现在不该推。
   *
   * 带 `sessionId` 时按会话级名单判断：显式关闭的不推、白名单里的照推、
   * 其余跟随账号全局开关。
   */
  resolveTarget(sessionId?: string): ResolvedNotifyTarget | undefined
  /** 会话是否已有 IM 绑定：有绑定就交给原有被动回复，不再重复推送。 */
  isImBound(sessionId: string): boolean
  /** 用户已明确解除或静音的会话：不再推送，尊重 /unbind 与 /mute 的语义。 */
  isSuppressed?(sessionId: string): boolean
  /** `/notify` 的读写入口。 */
  control?: NotifyControl
  /** 每次判定都重新读取，账号级开关改完立即生效。 */
  events?(): NotifyEvents
  /** 同一会话两次完成类通知的最小间隔，默认 5 秒。 */
  minIntervalMs?: number
  /** 收口静默期：回合结束后等这么久再发，期间开新轮就作废，默认 1.2 秒。 */
  settleMs?: number
  /** 通知正文的摘要上限，默认 600 字。 */
  bodyChars?: number
  /**
   * 是否也推子 Agent 的事件。默认 false——子 Agent 一多会刷屏。
   *
   * 给函数时按**父会话**判定：全局开关与逐会话开关都开着才推（`/notify <id> subagent`），
   * 每次判定都重读，改完立即生效。
   */
  includeSubagent?: boolean | ((parentSessionId?: string) => boolean)
  /** 详细模式名单文件；缺省只在进程内生效。 */
  detailFile?: string
  /** 名单上限，默认 100 个会话。 */
  detailLimit?: number
  /** 账号级默认：所有会话都按详细渲染（`notifyVerbosity: detail`）。 */
  defaultDetailed?: boolean
  /** 详细模式附带的最近轮数，默认 3；0 表示不带历史。 */
  historyTurns?: number
  /** 全局滑动窗口长度与条数上限，默认 60 秒 12 条。 */
  windowMs?: number
  windowLimit?: number
  /**
   * 给等待类通知挂按钮（tlnotify 的 InteractionBridge 同一手法）。
   *
   * 返回 true 表示按钮已发出、这条等待可以真的在 IM 里结算；false 表示没挂上，
   * 退回纯文字提醒。群聊与不支持按钮的渠道会返回 false。
   */
  sendInteractive?(sessionId: string, text: string, choices: Choice[], valid: () => boolean): Promise<boolean>
  /** 取语言偏好用；缺省时一律中文。 */
  host?: { get(name: string): unknown }
  now?(): number
  log(line: string): void
}

interface TurnSnapshot {
  turn?: number
  title?: string
  project?: string
  /** 项目目录：给子任务计数做归属，不参与展示。 */
  cwd?: string
  startedAt?: number
  tools: ToolTrace[]
  text?: string
  /** 这一轮用户说的话；详细模式里的「你刚才问」。 */
  prompt?: string
  /** 回合开始时会话是否已绑定 IM：绑定的会话走原有被动回复。 */
  bound: boolean
}

/** 一个子 Agent 会话的活跃记录：只用于回答「现在还有几个子任务在跑」。 */
interface SubagentTrack {
  /** 最后一次见到它的事件的时间；长期不动就当作已经结束。 */
  at: number
  /** 项目目录；子任务计数优先按它归到同一个任务。 */
  cwd?: string
}

/**
 * 子任务多久没有动静就不再计入「进行中」。
 *
 * 正常路径上 `turn/end` 会把它摘掉，这个期限只兜住宿主异常退出、事件丢失的情况——
 * 宁可少报，也不要把一个早死掉的子任务永远挂在计数里。
 */
const SUBAGENT_IDLE_TTL_MS = 30 * 60_000
/** 活跃子任务表的上限：一次任务派生几十个也不至于涨内存。 */
const MAX_SUBAGENT_TRACKS = 128

/** 通知正文里的摘要长度上限；再长也不是「一眼能看完的动态」。 */
const MAX_SUMMARY_CHARS = 600
/** 同一回合的同一类通知只发一次，防止事件重放造成重复推送。 */
const DEDUPE_TTL_MS = 6 * 60 * 60_000
/** 同一个等待请求重复提醒的最小间隔。 */
const PENDING_REPEAT_MS = 5 * 60_000

/**
 * 回合结束原因 → 通知种类。
 *
 * 与 tlnotify 的 `turnEndKind` 一致：`forked` 和未知原因不打扰用户（分支出来的
 * 会话不是一次「结束」）；`aborted` 只在原因确实是「用户手动停止」时才算，
 * 宿主关闭一类的被动中断不该冒充用户操作。
 */
export function turnEndKind(reason: unknown): TurnNoticeKind | undefined {
  if (!reason || typeof reason !== 'object') return undefined
  const record = reason as { kind?: unknown; reason?: { kind?: unknown } }
  switch (record.kind) {
    case 'completed': return 'end'
    case 'error': return 'error'
    case 'blocked': return 'blocked'
    case 'max-tokens':
    case 'maxTokens': return 'max-tokens'
    case 'interrupted': return 'interrupted'
    case 'aborted': return record.reason?.kind === 'user' ? 'abort' : undefined
    default: return undefined
  }
}

/**
 * 回合结束原因写成 `kind/cause` 一行，只用于日志。
 *
 * 被丢掉的 `turn/end` 以前完全无声，于是「运行失败怎么没通知」无从定位——
 * 与 tlnotify 给等待类留 info 日志是同一个道理。
 */
export function turnEndReasonLabel(reason: unknown): string {
  if (!reason || typeof reason !== 'object') return '未知'
  const record = reason as { kind?: unknown; reason?: { kind?: unknown } }
  const kind = typeof record.kind === 'string' && record.kind.trim() ? record.kind.trim() : '未知'
  const cause = typeof record.reason?.kind === 'string' && record.reason.kind.trim() ? `/${record.reason.kind.trim()}` : ''
  return `${kind}${cause}`
}

/** V4 把 isError 放到 message 上；旧日志仍在 tool-result 内容块上。（上游 v1.0.35 从 file-delivery 移除，fork 详细模式的工具轨迹仍需要。） */
function toolResultFailed(data: any): boolean {
  if (data?.message?.isError === true) return true
  return data?.message?.content?.[0]?.isError === true
}

function reasonText(raw: unknown): string | undefined {
  if (raw === undefined || raw === null) return undefined
  if (typeof raw === 'string') return raw.trim() || undefined
  if (typeof raw !== 'object') return String(raw)
  const record = raw as { message?: unknown; name?: unknown; kind?: unknown; reason?: unknown }
  const message = typeof record.message === 'string' ? record.message.trim() : ''
  if (message) return message
  // 宿主可能把真实原因再包一层：{ kind: 'error', reason: { kind, message } }。
  const nested = record.reason
  if (nested !== undefined) {
    const inner = reasonText(nested)
    if (inner) return inner
  }
  const name = typeof record.name === 'string' ? record.name.trim() : ''
  if (name) return name
  const kind = typeof record.kind === 'string' ? record.kind.trim() : ''
  return kind || undefined
}

function clamp(text: string, limit = MAX_SUMMARY_CHARS): string {
  const points = Array.from(text.trim())
  return points.length <= limit ? points.join('') : `${points.slice(0, limit).join('')}…`
}

/** 会话短 ID：完整 ID 在手机上会撑满一行，保留尾部足以区分。 */
export function shortSessionId(sessionId: string): string {
  const tail = sessionId.includes('-') ? sessionId.slice(sessionId.lastIndexOf('-') + 1) : sessionId
  return tail.length >= 8 ? tail : sessionId.slice(-8)
}

function formatDuration(ms: number): string {
  const seconds = Math.max(1, Math.round(ms / 1000))
  if (seconds < 60) return replyText('{0} 秒', seconds)
  const minutes = Math.floor(seconds / 60)
  const rest = seconds % 60
  return rest === 0 ? replyText('{0} 分', minutes) : replyText('{0} 分 {1} 秒', minutes, rest)
}

/** 回合收口通知的种类，与 tlnotify 的九类事件一一对应（等待类另计）。 */
export type TurnNoticeKind = 'end' | 'error' | 'blocked' | 'max-tokens' | 'interrupted' | 'abort'

/** 标题里的事件标签：一眼看出这一轮是怎么结束的。 */
export function turnNoticeLabel(kind: TurnNoticeKind): Parameters<typeof replyText>[0] {
  switch (kind) {
    case 'error': return '[失败] {0}'
    case 'blocked': return '[已阻塞] {0}'
    case 'max-tokens': return '[达到上限] {0}'
    case 'interrupted': return '[异常中断] {0}'
    case 'abort': return '[已停止] {0}'
    default: return '[完成] {0}'
  }
}

/** 只有出事的种类才需要把原因写在正文里。 */
function needsReason(kind: TurnNoticeKind): boolean {
  return kind === 'error' || kind === 'blocked' || kind === 'interrupted' || kind === 'max-tokens'
}

export interface TurnNoticeInput {
  kind: TurnNoticeKind
  sessionId: string
  title?: string
  durationMs?: number
  tools?: number
  summary?: string
  error?: string
  /** 摘要上限；缺省用 MAX_SUMMARY_CHARS。 */
  bodyChars?: number
  /** 详细模式：补上提问、工具明细与最近几轮。 */
  detailed?: boolean
  /** 这一轮用户的提问。 */
  prompt?: string
  /** 工具调用明细；详细模式用它列出工具构成与失败项。 */
  toolTraces?: ToolTrace[]
  /** 最近几轮的历史；调用方按 historyTurns 截好再传。 */
  previous?: TurnHistoryEntry[]
  /** 精简模式下是否附上「看细节 /detail 短id」；默认附。 */
  detailHint?: boolean
  /** 当前还有几个子任务在跑；0 或不给就不显示这一项。 */
  subagents?: number
}

/** 详细模式的正文上限：既然用户主动要细节，就不该还按精简的 600 字截。 */
const DETAIL_SUMMARY_CHARS = 1_200

function oneLine(text: string): string {
  return text.replace(/\s+/g, ' ').trim()
}

/** 工具构成：`bash×3、read×2`，最多列 6 种。 */
export function toolSummary(tools: readonly ToolTrace[], limit = 6): string | undefined {
  if (tools.length === 0) return undefined
  const counts = new Map<string, number>()
  for (const tool of tools) counts.set(tool.name, (counts.get(tool.name) ?? 0) + 1)
  const items = [...counts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
  const shown = items.slice(0, limit).map(([name, count]) => `${name}×${count}`)
  if (items.length > limit) shown.push(replyText('等 {0} 种', items.length))
  return shown.join('、')
}

/** 失败的工具：最多列 5 条，够判断卡在哪一步。 */
function failedToolLines(tools: readonly ToolTrace[]): string[] {
  return tools.filter(tool => tool.ok === false).slice(0, 5)
    .map(tool => `· ${tool.name}: ${clamp(tool.error || replyText('失败'), 200)}`)
}

/** 历史轮次：`· 问题 [bash×2]`，与 tlnotify 的「最近 N 轮」同一形态。 */
function appendHistory(lines: string[], previous: readonly TurnHistoryEntry[]): void {
  if (previous.length === 0) return
  lines.push('', replyText('最近 {0} 轮：', previous.length))
  for (const item of previous) {
    const question = item.prompt?.trim() ? clamp(oneLine(item.prompt), 120) : replyText('（无提问）')
    const tools = item.tools.length ? ` [${item.tools.slice(0, 4).join('、')}]` : ''
    lines.push(`· ${question}${tools}`)
  }
}

/** 回合收口通知：标题一眼看出结果，正文只带最后一段可读输出。 */
export function formatTurnNotice(input: TurnNoticeInput): string {
  const name = input.title || replyText('会话 {0}', shortSessionId(input.sessionId))
  const lines = [replyText(turnNoticeLabel(input.kind), name)]
  const error = input.error?.trim()
  if (needsReason(input.kind) && error) lines.push(replyText('原因：{0}', clamp(error, 300)))
  const summary = input.summary?.trim()
  const limit = input.detailed
    ? Math.max(input.bodyChars ?? MAX_SUMMARY_CHARS, DETAIL_SUMMARY_CHARS)
    : input.bodyChars ?? MAX_SUMMARY_CHARS
  if (summary) lines.push('', clamp(summary, limit))
  const traces = input.toolTraces ?? []
  if (input.detailed) {
    const failures = failedToolLines(traces)
    if (failures.length) lines.push('', replyText('失败的工具：'), ...failures)
    const composition = toolSummary(traces)
    if (composition) lines.push('', replyText('工具：{0}', composition))
  }
  const meta: string[] = [replyText('会话 {0}', shortSessionId(input.sessionId))]
  if (input.durationMs !== undefined) meta.push(replyText('用时 {0}', formatDuration(input.durationMs)))
  if (input.tools) meta.push(replyText('工具 {0} 次', input.tools))
  // 子任务默认不单独通知，所以它只能在主会话的通知里露个头：不写，用户会以为收口即全部结束。
  if (input.subagents && input.subagents > 0) meta.push(replyText('子任务 {0} 个进行中', input.subagents))
  // 精简是默认视野；只有这里能告诉用户「还能看更细」，所以带一行入口。
  if (!input.detailed && input.detailHint !== false) {
    meta.push(replyText('看细节 /detail {0}', shortSessionId(input.sessionId)))
  }
  lines.push('', meta.join(' · '))
  if (input.detailed) {
    if (input.prompt?.trim()) lines.push('', replyText('你刚才问：{0}', clamp(oneLine(input.prompt), 200)))
    appendHistory(lines, input.previous ?? [])
  }
  return lines.join('\n')
}

/** 等待类通知的按钮：点一下就把结论回传给宿主，不必再回文字或打开网页。 */
export interface PendingInteractive {
  choices: Choice[]
  /** 请求仍在等待时才认这个按钮；点已结算的卡片不生效。 */
  valid(): boolean
}

export interface PendingDetail {
  key?: string
  tool?: string
  reason?: string
  prompt?: string
  title?: string
  interactive?: PendingInteractive
}

export interface PendingNoticeInput {
  kind: 'approval' | 'question' | 'plan'
  sessionId: string
  title?: string
  tool?: string
  reason?: string
  prompt?: string
  /** 详细模式：补上最近几轮，帮助判断这个请求从哪来。 */
  detailed?: boolean
  previous?: TurnHistoryEntry[]
  /** 当前还有几个子任务在跑；0 或不给就不显示这一项。 */
  subagents?: number
}

/**
 * 等待类通知。
 *
 * 挂上按钮时它就是一次真正的 IM 交互（点一下即结算），收尾改成按钮提示；
 * 没挂上（群聊、渠道不支持）才退回「只提醒，决定在网页上做」。
 */
export function formatPendingNotice(input: PendingNoticeInput, withButtons = false): string {
  const name = input.title || replyText('会话 {0}', shortSessionId(input.sessionId))
  const label = input.kind === 'approval' ? '[等待审批] {0}' : input.kind === 'plan' ? '[等待计划确认] {0}' : '[等待回答] {0}'
  const lines = [replyText(label, name)]
  if (input.tool?.trim()) lines.push(replyText('工具：{0}', input.tool.trim()))
  if (input.reason?.trim()) lines.push(replyText('原因：{0}', clamp(input.reason, 300)))
  if (input.prompt?.trim()) lines.push(replyText('问题：{0}', clamp(input.prompt, 300)))
  // 等待期间子任务仍在跑：用户要判断「现在去处理，还是再等等」。
  if (input.subagents && input.subagents > 0) lines.push(replyText('子任务 {0} 个进行中', input.subagents))
  if (input.detailed) appendHistory(lines, input.previous ?? [])
  lines.push('', withButtons
    ? replyText('点击下方按钮即可处理，无需回复文字；不点时网页上的提示仍然有效。')
    : replyText('请在网页打开该会话处理；这条通知只是提醒，IM 里没有它的对话入口。'))
  return lines.join('\n')
}

/** 项目目录名：标题里带上是哪个项目，和 tlnotify 的三段式标题同一个用途。 */
export function projectNameOf(session: { header?: { cwd?: string } }): string | undefined {
  const cwd = session.header?.cwd
  if (typeof cwd !== 'string') return undefined
  const trimmed = cwd.replace(/[\\/]+$/, '')
  const base = trimmed.split(/[\\/]/).pop()?.trim()
  return base ? base : undefined
}

/** 全局会话事件的载荷；宿主不同版本可能把消息放在 `message` 或顶层 `content`。 */
interface NotifyEventData {
  turn?: unknown
  message?: {
    content?: Array<{ type?: string; text?: string }>
    source?: { kind?: string; callId?: string }
    isError?: boolean
  }
  content?: Array<{ type?: string; text?: string }>
  source?: { kind?: string; callId?: string }
  callId?: unknown
  name?: unknown
  reason?: { kind?: unknown; error?: unknown }
}

/** 一次回合里最多记这么多工具：再多的会话通知也读不出重点。 */
const MAX_TOOL_TRACES = 64
/** 已知会话与历史轮次的兜底上限，长期运行的进程不会因此涨内存。 */
const MAX_KNOWN_SESSIONS = 64
const MAX_HISTORY_SESSIONS = 64

/** 用户自己说的话才算「提问」；插件注入、IM 转发的系统消息都不算。 */
function readUserPrompt(data: NotifyEventData): string | undefined {
  const kind = data.source?.kind ?? data.message?.source?.kind
  if (kind !== undefined && kind !== 'user') return undefined
  return assistantText(data.message?.content ?? data.content, false) || undefined
}

export class SessionNotifier {
  private readonly snapshots = new Map<string, TurnSnapshot>()
  private readonly claimed = new Map<string, number>()
  private readonly lastBySession = new Map<string, number>()
  private readonly sentAt: number[] = []
  /** 静默期内押着的收口通知；会话开新轮就作废。 */
  private readonly settled = new Map<string, { timer: ReturnType<typeof setTimeout>; kind: TurnNoticeKind }>()
  /** 详细模式名单：按会话升级，落盘后重启仍生效。 */
  private readonly details: DetailModeStore
  /** 已因「不监听子 Agent」跳过过的会话：只记一次日志，别把日志刷满。 */
  private readonly skippedSubagents = new Set<string>()
  /**
   * 正在跑的子 Agent 会话。
   *
   * 与「是否推送子 Agent」是两件事：默认不推它自己的通知，但主会话收口时仍要
   * 报出「还有 N 个子任务在跑」，否则用户会以为这一轮结束就是全部结束。
   */
  private readonly subagentTracks = new Map<string, SubagentTrack>()
  /** 子 Agent → 父会话：白名单模式下子任务跟着父会话的监听状态走。 */
  private readonly subagentParents = new Map<string, string>()
  /** 最近见过的会话：`/detail <短id>` 要靠它把短 id 还原成完整 id。 */
  private readonly known = new Map<string, { title?: string; project?: string }>()
  /** 每个会话最近几轮：详细模式的「最近 N 轮」。 */
  private readonly history = new Map<string, TurnHistoryEntry[]>()
  private readonly minIntervalMs: number
  private readonly settleMs: number
  private readonly bodyChars: number
  private readonly windowMs: number
  private readonly windowLimit: number
  private readonly defaultDetailed: boolean
  private readonly historyTurns: number
  private state: NotifyStatus = {}
  private disposed = false

  constructor(private readonly options: NotifyOptions) {
    this.minIntervalMs = Math.max(0, options.minIntervalMs ?? 5_000)
    this.settleMs = Math.max(0, options.settleMs ?? 1_200)
    this.bodyChars = Math.max(50, options.bodyChars ?? MAX_SUMMARY_CHARS)
    this.windowMs = Math.max(1_000, options.windowMs ?? 60_000)
    this.windowLimit = Math.max(1, options.windowLimit ?? 12)
    this.defaultDetailed = options.defaultDetailed === true
    this.historyTurns = Math.max(0, Math.floor(options.historyTurns ?? 3))
    this.details = new DetailModeStore(options.detailFile, options.detailLimit !== undefined ? { limit: options.detailLimit } : {})
  }

  status(): NotifyStatus {
    return { ...this.state }
  }

  /**
   * 子 Agent 是否也推：全局开关与父会话的单独开关都要开着。
   *
   * 两个开关随时可能被 `/notify subagent` / `/notify <短id> subagent` 改掉，每次判定都重读。
   */
  private includeSubagentFor(parentSessionId?: string): boolean {
    const value = this.options.includeSubagent
    return (typeof value === 'function' ? value(parentSessionId) : value) === true
  }

  /** 这个开关对外也要能读：`/notify` 状态页与「为什么没通知」都要靠它。 */
  get subagentEnabled(): boolean {
    return this.includeSubagentFor()
  }

  /**
   * 这个会话现在该不该推：交给目标解析判定（会话级名单 + 账号全局开关）。
   *
   * 只问「有没有可用目标」，不真的发送；判定失败时按不推处理。
   */
  private watched(sessionId: string): boolean {
    try {
      if (this.options.resolveTarget(sessionId) !== undefined) return true
      // 子 Agent 自己的 id 不会进白名单：父会话被监听时它也照推（还要过子 Agent 开关）。
      const parent = this.subagentParents.get(sessionId)
      if (parent && this.options.resolveTarget(parent) !== undefined) return true
      // 会话被单独关掉、和「根本没有任何推送目标」都会解析失败；后者是配置问题，
      // 交给 send 记一条「没有可用的推送目标」，否则「为什么没通知」无从定位。
      return this.options.resolveTarget() === undefined
    } catch {
      return false
    }
  }

  /** 账号级默认是否已按详细渲染。 */
  get detailDefault(): boolean {
    return this.defaultDetailed
  }

  /** 这个会话是否按详细模式渲染：账号默认优先，其次看名单。 */
  isDetailed(sessionId: string): boolean {
    return this.defaultDetailed || this.details.isDetailed(sessionId)
  }

  /** `/detail on|off` 的写入入口；返回 false 表示状态本来就是那样。 */
  setDetail(sessionId: string, on: boolean): boolean {
    return this.details.setDetailed(sessionId, on)
  }

  /** `/detail` 状态页用：只列「显式升级」的会话，账号默认不算在内。 */
  listDetailed(): Array<{ id: string; title?: string }> {
    return this.details.list().map((id) => {
      const known = this.known.get(id)
      return { id, ...(known?.title ? { title: known.title } : {}) }
    })
  }

  /**
   * 把用户输入的短 id 还原成完整 id。
   *
   * 只认「已知会话」：短 id 撞车时宁可不猜——猜错会把另一个会话的细节推出去。
   * 完整 id 由调用方直接接受，不必先见过。
   */
  resolveSession(query: string): { id: string; title?: string } | undefined {
    const q = query.trim()
    if (q === '') return undefined
    const direct = this.known.get(q)
    if (direct) return { id: q, ...(direct.title ? { title: direct.title } : {}) }
    const ids = [...this.known.keys()]
    const exact = ids.filter(id => shortSessionId(id) === q)
    const pool = exact.length > 0 ? exact : ids.filter(id => id.endsWith(q))
    if (pool.length !== 1) return undefined
    const id = pool[0]!
    const known = this.known.get(id)
    return { id, ...(known?.title ? { title: known.title } : {}) }
  }

  /**
   * 跳过子 Agent 时留一行日志，每个会话只记一次。
   *
   * 一次任务十几个子 Agent、每个又推几十条事件，逐条记录会把 `gateway.log` 刷满；
   * 但「这个会话怎么完全没通知」又必须能查——所以按会话去重，一行就够定位。
   */
  private noteSkippedSubagent(id: string): void {
    if (this.skippedSubagents.has(id)) return
    this.skippedSubagents.add(id)
    if (this.skippedSubagents.size > 200) {
      const oldest = this.skippedSubagents.values().next().value
      if (oldest !== undefined) this.skippedSubagents.delete(oldest)
    }
    this.options.log(`[notify] 忽略子 Agent 会话 ${id}：子 Agent 监听已关闭（/notify subagent on 可打开）`)
  }

  /**
   * 登记一个子 Agent 会话的活跃状态。
   *
   * `turn/end` 摘掉它，其余事件当心跳刷新时间。这与「是否推送子 Agent 的通知」
   * 是两件事：默认不推它自己的动态，但主会话收口时仍要报出还有几个在跑。
   */
  private trackSubagent(id: string, session: { header?: { cwd?: string } }, event: { type?: string }): void {
    if (event.type === 'turn/end') {
      this.subagentTracks.delete(id)
      return
    }
    const cwd = session.header?.cwd
    const prev = this.subagentTracks.get(id)
    if (prev) {
      // 重新插入让它排到「最近使用」的位置，裁剪时先丢最久没动静的。
      this.subagentTracks.delete(id)
      this.subagentTracks.set(id, { at: this.now(), cwd: prev.cwd ?? cwd })
      return
    }
    this.subagentTracks.set(id, { at: this.now(), ...(cwd ? { cwd } : {}) })
    while (this.subagentTracks.size > MAX_SUBAGENT_TRACKS) {
      const oldest = this.subagentTracks.keys().next().value
      if (oldest === undefined) break
      this.subagentTracks.delete(oldest)
    }
  }

  /**
   * 当前进行中的子任务数量。
   *
   * 优先只数同一个项目（cwd）下的：并行跑两个任务时不该把别人的子任务算进来。
   * 子 Agent 会话常常拿不到 cwd，所以只有确实有记录带 cwd 时才按项目过滤，
   * 否则退回全局——宁可串报也不要一律漏报（漏报等于这个功能不存在）。
   *
   * @param cwd    主会话的项目目录；不给就数全局。
   * @param except 要排除的会话 id：正在推送的这个会话是子 Agent 时，不该把自己数进去。
   */
  activeSubagents(cwd?: string, except?: string): number {
    const now = this.now()
    for (const [id, track] of this.subagentTracks) if (now - track.at > SUBAGENT_IDLE_TTL_MS) this.subagentTracks.delete(id)
    const live = [...this.subagentTracks.entries()].filter(([id]) => id !== except)
    if (!cwd) return live.length
    if (!live.some(([, track]) => track.cwd)) return live.length
    return live.filter(([, track]) => track.cwd === cwd).length
  }

  /**
   * 消费一条全局会话事件。
   *
   * 只关心能把一个回合收敛成结论的几类事件，逐 token 的增量不参与：流式内容
   * 已经在 IM 会话里实时投递，非 IM 会话也不需要每个分片推一条。
   */
  observe(
    session: { id?: string; title?: unknown; origin?: unknown; header?: { cwd?: string; parentSession?: string } },
    event: { type?: string; data?: Record<string, unknown> },
  ): void {
    if (this.disposed) return
    const id = String(session.id ?? '')
    if (id === '') return
    if (session.origin === 'subagent') {
      // 先记账：即便不推它自己的通知，主会话收口时也要报「还有几个子任务在跑」。
      this.trackSubagent(id, session, event)
      const parent = session.header?.parentSession
      if (parent) {
        this.subagentParents.delete(id)
        this.subagentParents.set(id, parent)
        while (this.subagentParents.size > MAX_KNOWN_SESSIONS) {
          const oldest = this.subagentParents.keys().next().value
          if (oldest === undefined) break
          this.subagentParents.delete(oldest)
        }
      }
      // 子 Agent 与主会话是两件事：一次任务里可能有十几个，用户关心的是主会话。
      // 「全局 + 该子 Agent 的父会话」两个开关都开着才推。
      if (!this.includeSubagentFor(session.header?.parentSession)) {
        this.noteSkippedSubagent(id)
        return
      }
    }
    const data = (event.data ?? {}) as NotifyEventData
    this.rememberKnown(id, session)
    if (event.type === 'session/title') {
      const title = readSessionTitle(event.data)
      if (title?.title) {
        this.snapshot(id, session).title = title.title
        this.rememberKnown(id, { title: title.title })
      }
      return
    }
    if (event.type === 'turn/start') {
      // 开新轮：上一轮的「完成」已经过期，发出去只会误导。
      this.supersede(id)
      this.snapshots.set(id, {
        ...(Number.isSafeInteger(data.turn) ? { turn: data.turn as number } : {}),
        ...(typeof session.title === 'string' && session.title.trim() ? { title: session.title.trim() } : {}),
        ...(projectNameOf(session) ? { project: projectNameOf(session) } : {}),
        ...(session.header?.cwd ? { cwd: session.header.cwd } : {}),
        startedAt: this.now(),
        tools: [],
        bound: this.options.isImBound(id),
      })
      this.trimSnapshots()
      return
    }
    if (event.type === 'user/message') {
      const prompt = readUserPrompt(data)
      if (prompt) this.snapshot(id, session).prompt = prompt
      return
    }
    if (event.type === 'assistant/message') {
      const text = assistantText(data.message?.content, true)
      if (text) this.snapshot(id, session).text = text
      return
    }
    if (event.type === 'tool/call') {
      const snapshot = this.snapshot(id, session)
      if (snapshot.tools.length < MAX_TOOL_TRACES) {
        const name = typeof data.name === 'string' && data.name.trim() ? data.name.trim() : 'tool'
        const callId = typeof data.callId === 'string' ? data.callId : undefined
        snapshot.tools.push({ name, ...(callId ? { callId } : {}) })
      }
      return
    }
    if (event.type === 'tool/result') {
      const snapshot = this.snapshots.get(id)
      const callId = typeof data.callId === 'string' ? data.callId : data.message?.source?.callId
      if (!snapshot || !callId) return
      const trace = snapshot.tools.find(item => item.callId === callId)
      if (!trace) return
      trace.ok = !toolResultFailed(data)
      if (!trace.ok) {
        const error = assistantText(data.message?.content, false)
        if (error) trace.error = error
      }
      return
    }
    if (event.type === 'turn/end') this.finish(id, session, data)
  }

  /**
   * 审批、提问或计划确认在等用户处理。
   *
   * 带上 `detail.interactive` 时先试按钮：挂上了这条等待就能在 IM 里直接结算；
   * 挂不上（群聊目标、渠道不支持）才退回「只提醒，决定仍回网页做」。
   *
   * @returns 按钮是否挂上了。
   */
  async pending(
    sessionId: string,
    kind: 'approval' | 'question' | 'plan',
    detail: PendingDetail = {},
  ): Promise<boolean> {
    if (this.disposed || !this.eventSwitches().pending || sessionId === '') return false
    if (this.options.isImBound(sessionId) || this.options.isSuppressed?.(sessionId)) return false
    if (!this.watched(sessionId)) return false
    const key = `pending:${sessionId}:${kind}:${detail.key ?? ''}`
    if (!this.claim(key, PENDING_REPEAT_MS)) return false
    const snapshot = this.snapshots.get(sessionId)
    const title = detail.title || this.composeTitle(sessionId, snapshot, {})
    const detailed = this.isDetailed(sessionId)
    const subagents = this.activeSubagents(snapshot?.cwd, sessionId)
    const body = (withButtons: boolean) => this.localize(() => formatPendingNotice({
      kind, sessionId,
      ...(title ? { title } : {}),
      ...(detail.tool ? { tool: detail.tool } : {}),
      ...(detail.reason ? { reason: detail.reason } : {}),
      ...(detail.prompt ? { prompt: detail.prompt } : {}),
      ...(detailed ? { detailed: true, previous: this.historyFor(sessionId) } : {}),
      ...(subagents > 0 ? { subagents } : {}),
    }, withButtons))
    const interactive = detail.interactive
    if (interactive && this.options.sendInteractive) {
      try {
        if (await this.options.sendInteractive(sessionId, body(true), interactive.choices, interactive.valid)) return true
      } catch (error) {
        this.options.log(`[notify] ${sessionId} 的按钮通知推送失败: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
    void this.send(sessionId, body(false))
    return false
  }

  dispose(): void {
    this.disposed = true
    for (const pending of this.settled.values()) clearTimeout(pending.timer)
    this.settled.clear()
    this.snapshots.clear()
    this.claimed.clear()
    this.lastBySession.clear()
    this.sentAt.length = 0
    this.known.clear()
    this.history.clear()
    this.subagentTracks.clear()
  }

  private snapshot(id: string, session: { title?: unknown; header?: { cwd?: string } }): TurnSnapshot {
    let snapshot = this.snapshots.get(id)
    if (!snapshot) {
      snapshot = {
        ...(typeof session.title === 'string' && session.title.trim() ? { title: session.title.trim() } : {}),
        ...(projectNameOf(session) ? { project: projectNameOf(session) } : {}),
        ...(session.header?.cwd ? { cwd: session.header.cwd } : {}),
        tools: [],
        bound: this.options.isImBound(id),
      }
      this.snapshots.set(id, snapshot)
      this.trimSnapshots()
    }
    return snapshot
  }

  /** 标题三段式：`项目 · 会话名`；缺一项就退一项，都没有交给表单函数用短 id。 */
  private composeTitle(id: string, snapshot: TurnSnapshot | undefined, session: { title?: unknown }): string | undefined {
    const name = snapshot?.title || (typeof session.title === 'string' && session.title.trim() ? session.title.trim() : '')
    const project = snapshot?.project
    if (project && name) return `${project} · ${name}`
    if (project) return `${project} · ${shortSessionId(id)}`
    return name || undefined
  }

  private finish(id: string, session: { title?: unknown; header?: { cwd?: string } }, data: { turn?: unknown; reason?: unknown }): void {
    const snapshot = this.snapshots.get(id)
    this.snapshots.delete(id)
    const kind = turnEndKind(data.reason)
    // forked / 未知原因不是「结束」，推出去只会让用户以为任务做完了。
    if (!kind) {
      this.options.log(`[notify] 忽略 ${id} 的回合结束：原因 ${turnEndReasonLabel(data.reason)}（与 tlnotify 一致：forked / 未知原因不推）`)
      return
    }
    if (!snapshot) {
      this.options.log(`[notify] 忽略 ${id} 的 ${kind} 通知：没有这一轮的开始记录（插件中途加载或跨重启）`)
      return
    }
    // 回合中新建的绑定也算 IM 会话：那条路径已经投递过一次，不能再推一条。
    if (snapshot.bound || this.options.isImBound(id)) {
      // 正常完成在对话里能看到；出事的留一行——助手没输出时对话里也是空的，
      // 否则「运行失败却什么都没收到」找不到原因。
      if (kind !== 'end') this.options.log(`[notify] ${id} 已绑定 IM，${kind} 不推通知（结果应在对话里）`)
      return
    }
    // /unbind 是用户对「这个会话不要推」的明确表达，网页侧继续跑也不打扰。
    if (this.options.isSuppressed?.(id)) return
    // /notify 的会话级名单：没被监听的会话在这里就停住，不用等到发送才发现没有目标。
    if (!this.watched(id)) {
      if (kind !== 'end') this.options.log(`[notify] ${id} 不在监听范围，${kind} 不推通知（/notify 查看）`)
      return
    }
    if (!this.enabled(kind)) {
      this.options.log(`[notify] 忽略 ${id} 的 ${kind} 通知：notifyEvents 未开启这一类`)
      return
    }
    // 先取历史再记这一轮：详细模式里的「最近 N 轮」不该包含正在收口的这一轮。
    const previous = this.historyFor(id)
    this.rememberTurn(id, snapshot)
    if (!this.enabled(kind)) return
    if (!this.claim(`turn:${id}:${snapshot.turn ?? 0}:${kind}`, DEDUPE_TTL_MS)) return
    if (!this.allow(id)) {
      this.options.log(`[notify] 推送过于频繁，已跳过 ${id} 的 ${kind} 通知`)
      return
    }
    const title = this.composeTitle(id, snapshot, session)
    const error = reasonText((data.reason as { error?: unknown } | undefined)?.error)
    const detailed = this.isDetailed(id)
    // 子任务默认不单独通知，所以「还有几个在跑」只能挂在主会话的收口里。
    const subagents = this.activeSubagents(snapshot.cwd ?? session.header?.cwd, id)
    const text = this.localize(() => formatTurnNotice({
      kind,
      sessionId: id,
      ...(title ? { title } : {}),
      ...(snapshot.startedAt !== undefined ? { durationMs: Math.max(0, this.now() - snapshot.startedAt) } : {}),
      ...(snapshot.tools.length ? { tools: snapshot.tools.length } : {}),
      ...(snapshot.text ? { summary: snapshot.text } : {}),
      ...(error ? { error } : {}),
      ...(detailed ? {
        detailed: true,
        ...(snapshot.prompt ? { prompt: snapshot.prompt } : {}),
        toolTraces: snapshot.tools,
        previous,
      } : {}),
      ...(subagents > 0 ? { subagents } : {}),
      bodyChars: this.bodyChars,
    }))
    // 完成可以等一个静默期：连发几条消息时中间轮的结论会被下一轮取代。
    // 失败 / 阻塞 / 中断 / 停止不等——它们需要人看，不能被下一轮吃掉。
    if (kind === 'end') this.settle(id, text)
    else void this.send(id, text)
  }

  /** 最近几轮：只读副本，调用方不会再改到存储。 */
  private historyFor(sessionId: string): TurnHistoryEntry[] {
    if (this.historyTurns === 0) return []
    return [...(this.history.get(sessionId) ?? [])]
  }

  /** 记下这一轮的提问与工具名；只保留最近 `historyTurns` 轮。 */
  private rememberTurn(sessionId: string, snapshot: TurnSnapshot): void {
    if (this.historyTurns === 0) return
    const tools = snapshot.tools.map(tool => tool.name)
    if (!snapshot.prompt && tools.length === 0) return
    const entries = this.history.get(sessionId) ?? []
    entries.push({ ...(snapshot.prompt ? { prompt: snapshot.prompt } : {}), tools })
    while (entries.length > this.historyTurns) entries.shift()
    // 重新插入让它排在「最近使用」的位置，裁剪时先丢最久没动静的会话。
    this.history.delete(sessionId)
    this.history.set(sessionId, entries)
    while (this.history.size > MAX_HISTORY_SESSIONS) {
      const oldest = this.history.keys().next().value
      if (oldest === undefined) break
      this.history.delete(oldest)
    }
  }

  /** 记住会话的标题与项目名：`/detail <短id>` 与状态页都要用。 */
  private rememberKnown(id: string, session: { title?: unknown; header?: { cwd?: string } }): void {
    const title = typeof session.title === 'string' && session.title.trim() ? session.title.trim() : undefined
    const project = projectNameOf(session)
    const prev = this.known.get(id)
    const entry: { title?: string; project?: string } = { ...prev }
    if (title) entry.title = title
    if (project) entry.project = project
    this.known.delete(id)
    this.known.set(id, entry)
    while (this.known.size > MAX_KNOWN_SESSIONS) {
      const oldest = this.known.keys().next().value
      if (oldest === undefined) break
      this.known.delete(oldest)
    }
  }

  /** 押住一条完成通知；期间开新轮就作废，避免「每轮都弹一下」。 */
  private settle(id: string, text: string): void {
    this.clearSettled(id)
    // 静默期关掉时直接发：再挂一个 0ms 定时器只会让调用方多等一轮事件循环。
    if (this.settleMs === 0) {
      void this.send(id, text)
      return
    }
    const timer = setTimeout(() => {
      this.settled.delete(id)
      void this.send(id, text)
    }, this.settleMs)
    timer.unref?.()
    this.settled.set(id, { timer, kind: 'end' })
  }

  private supersede(id: string): void {
    const pending = this.settled.get(id)
    if (!pending) return
    clearTimeout(pending.timer)
    this.settled.delete(id)
    if (pending.kind === 'end') this.options.log(`[notify] ${id} 开了新轮，丢弃待发的完成通知`)
  }

  private clearSettled(id: string): void {
    const pending = this.settled.get(id)
    if (!pending) return
    clearTimeout(pending.timer)
    this.settled.delete(id)
  }

  /** 结束原因归到哪个开关：blocked / interrupted 都算「出事了」。 */
  private enabled(kind: TurnNoticeKind): boolean {
    const events = this.eventSwitches()
    if (kind === 'max-tokens') return events.maxTokens
    if (kind === 'abort') return events.abort
    if (kind === 'end') return events.end
    return events.error
  }

  private async send(sessionId: string, text: string): Promise<void> {
    if (this.disposed) return
    const parent = this.subagentParents.get(sessionId)
    const resolved = this.options.resolveTarget(sessionId)
      ?? (parent ? this.options.resolveTarget(parent) : undefined)
    const send = resolved?.channel.sendNotification
    if (!resolved || !send) {
      this.state = { ...this.state, failure: { at: this.now(), sessionId, reason: replyText('当前没有可用的推送目标') } }
      this.options.log('[notify] 没有可用的推送目标，已跳过')
      return
    }
    const now = this.now()
    this.sentAt.push(now)
    this.lastBySession.set(sessionId, now)
    try {
      const mode = await send.call(resolved.channel, resolved.target.chatId, text)
      this.state = { mode, lastAt: now }
      this.options.log(`[notify] 已推送 ${sessionId}（${mode === 'active' ? '主动推送' : '被动回复'}）`)
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error)
      this.state = { ...this.state, failure: { at: now, sessionId, reason } }
      this.options.log(`[notify] 推送失败 ${sessionId}: ${reason}`)
    }
  }

  /** 同类事件在 TTL 内只认一次；不同回合、不同结论各自独立。 */
  private claim(key: string, ttl: number): boolean {
    const now = this.now()
    for (const [existing, at] of this.claimed) if (now - at > DEDUPE_TTL_MS) this.claimed.delete(existing)
    const previous = this.claimed.get(key)
    if (previous !== undefined && now - previous < ttl) return false
    this.claimed.set(key, now)
    if (this.claimed.size > 512) {
      const oldest = this.claimed.keys().next().value
      if (oldest !== undefined) this.claimed.delete(oldest)
    }
    return true
  }

  /** 会话级冷却 + 全局滑动窗口：批量跑任务时不要把手机刷成瀑布。 */
  private allow(sessionId: string): boolean {
    const now = this.now()
    if (now - (this.lastBySession.get(sessionId) ?? 0) < this.minIntervalMs) return false
    while (this.sentAt.length && now - (this.sentAt[0] ?? 0) > this.windowMs) this.sentAt.shift()
    return this.sentAt.length < this.windowLimit
  }

  /** 快照只在内存里，任务结束就清；上限兜住长期不结束的会话。 */
  private trimSnapshots(): void {
    while (this.snapshots.size > 256) {
      const oldest = this.snapshots.keys().next().value
      if (oldest === undefined) return
      this.snapshots.delete(oldest)
    }
  }

  private now(): number {
    return this.options.now?.() ?? Date.now()
  }

  /** 账号级开关可能刚被 `/notify off` 改掉，每次判定都重新读。 */
  private eventSwitches(): NotifyEvents {
    try {
      return this.options.events?.() ?? DEFAULT_NOTIFY_EVENTS
    } catch {
      return DEFAULT_NOTIFY_EVENTS
    }
  }

  private localize<T>(run: () => T): T {
    return this.options.host ? withReplyLocale(this.options.host, run) : run()
  }
}
