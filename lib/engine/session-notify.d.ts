import type { Choice } from './choices.js';
import { replyText } from './command-locale.js';
import type { ChannelAdapter, NotificationMode } from './types.js';
/** 推送目标：账号实例 + 聊天。群聊 chatId 保留 `g:` 前缀，与 QQ 渠道一致。 */
export interface NotifyTarget {
    channelId: string;
    chatId: string;
    kind: 'dm' | 'group';
}
export interface ResolvedNotifyTarget {
    target: NotifyTarget;
    channel: ChannelAdapter;
}
/**
 * 哪些动态值得打扰用户。默认全开，可在账号配置里逐项关闭。
 *
 * 分段与 tlnotify 的 `events` 对齐：`error` 同时管「执行被阻塞」和「异常中断」，
 * 它们都是「出事了」；`maxTokens` 单独一档，因为它是可预期的截断而不是故障。
 */
export interface NotifyEvents {
    end: boolean;
    error: boolean;
    abort: boolean;
    maxTokens: boolean;
    pending: boolean;
}
export declare const DEFAULT_NOTIFY_EVENTS: NotifyEvents;
export type NotifyEventKind = keyof NotifyEvents;
/** 配置里的 `notifyEvents` 用逗号分隔；未知项忽略，空串表示一项都不发。 */
export declare function parseNotifyEvents(input: string | undefined): NotifyEvents;
export interface NotifyFailure {
    at: number;
    sessionId: string;
    reason: string;
}
export interface NotifyStatus {
    /** 最近一次成功推送走通的通路。 */
    mode?: NotificationMode;
    lastAt?: number;
    failure?: NotifyFailure;
}
/** 一次工具调用的痕迹：详细模式用它列出工具构成与失败项。 */
export interface ToolTrace {
    name: string;
    callId?: string;
    /** undefined 表示还没看到结果（回合被中断时很常见）。 */
    ok?: boolean;
    error?: string;
}
/** 上一轮留下的足迹：只够回答「之前问过什么、用过什么工具」。 */
export interface TurnHistoryEntry {
    prompt?: string;
    tools: string[];
}
/** 状态页里的白名单条目。 */
export interface NotifySessionView {
    sessionId: string;
    title?: string;
    /** 会话级开关；缺省（undefined）表示跟随账号全局。 */
    enabled?: boolean;
    /** 该会话的子 Agent 开关；缺省跟随全局。 */
    subagent?: boolean;
}
export interface NotifyControlStatus {
    /** 该账号所在渠道是否具备通知投递能力。 */
    supported: boolean;
    /** 账号级总闸：关掉后只推白名单里的会话。 */
    enabled: boolean;
    /** 未标记的会话是否默认监听（`/notify all` 打开时也是它）。 */
    defaultListening: boolean;
    /** 账号级子 Agent 开关；与 tlnotify 的 `includeSubagent` 同一开关。 */
    includeSubagent: boolean;
    /** 白名单里被显式开启的会话数（全局关闭时它们仍然会推）。 */
    watching: number;
    target?: NotifyTarget;
    sessions: NotifySessionView[];
}
/** `/notify` 的读写入口；账号状态在管理器手里，这里只声明契约。 */
export interface NotifyControl {
    status(channelId: string): NotifyControlStatus;
    set(channelId: string, patch: {
        chatId?: string;
        kind?: 'dm' | 'group';
        enabled?: boolean;
        defaultListening?: boolean;
        subagent?: boolean;
        reset?: boolean;
    }): {
        ok: boolean;
        error?: string;
    };
    /** `/notify all`：当前全开就全关，否则（全关或部分关）全开。不动子 Agent 状态。 */
    toggleAll(channelId: string): {
        ok: boolean;
        error?: string;
        listening?: boolean;
    };
    /**
     * 会话级设置。`exclusive` 同时关掉账号全局开关——`/notify <短id>` 的「只监听这个会话」，
     * 其余没被单独开启的会话自然不再监听。
     */
    setSession(channelId: string, sessionId: string, patch: {
        enabled?: boolean;
        subagent?: boolean;
    }, options?: {
        title?: string;
        exclusive?: boolean;
    }): {
        ok: boolean;
        error?: string;
    };
}
export interface NotifyOptions {
    /**
     * 当前的推送目标；返回 undefined 表示这个会话（或这个账号）现在不该推。
     *
     * 带 `sessionId` 时按会话级名单判断：显式关闭的不推、白名单里的照推、
     * 其余跟随账号全局开关。
     */
    resolveTarget(sessionId?: string): ResolvedNotifyTarget | undefined;
    /** 会话是否已有 IM 绑定：有绑定就交给原有被动回复，不再重复推送。 */
    isImBound(sessionId: string): boolean;
    /** 用户已明确解除或静音的会话：不再推送，尊重 /unbind 与 /mute 的语义。 */
    isSuppressed?(sessionId: string): boolean;
    /** `/notify` 的读写入口。 */
    control?: NotifyControl;
    /** 每次判定都重新读取，账号级开关改完立即生效。 */
    events?(): NotifyEvents;
    /** 同一会话两次完成类通知的最小间隔，默认 5 秒。 */
    minIntervalMs?: number;
    /** 收口静默期：回合结束后等这么久再发，期间开新轮就作废，默认 1.2 秒。 */
    settleMs?: number;
    /** 通知正文的摘要上限，默认 600 字。 */
    bodyChars?: number;
    /**
     * 是否也推子 Agent 的事件。默认 false——子 Agent 一多会刷屏。
     *
     * 给函数时按**父会话**判定：全局开关与逐会话开关都开着才推（`/notify <id> subagent`），
     * 每次判定都重读，改完立即生效。
     */
    includeSubagent?: boolean | ((parentSessionId?: string) => boolean);
    /** 详细模式名单文件；缺省只在进程内生效。 */
    detailFile?: string;
    /** 名单上限，默认 100 个会话。 */
    detailLimit?: number;
    /** 账号级默认：所有会话都按详细渲染（`notifyVerbosity: detail`）。 */
    defaultDetailed?: boolean;
    /** 详细模式附带的最近轮数，默认 3；0 表示不带历史。 */
    historyTurns?: number;
    /** 全局滑动窗口长度与条数上限，默认 60 秒 12 条。 */
    windowMs?: number;
    windowLimit?: number;
    /**
     * 给等待类通知挂按钮（tlnotify 的 InteractionBridge 同一手法）。
     *
     * 返回 true 表示按钮已发出、这条等待可以真的在 IM 里结算；false 表示没挂上，
     * 退回纯文字提醒。群聊与不支持按钮的渠道会返回 false。
     */
    sendInteractive?(sessionId: string, text: string, choices: Choice[], valid: () => boolean): Promise<boolean>;
    /** 取语言偏好用；缺省时一律中文。 */
    host?: {
        get(name: string): unknown;
    };
    now?(): number;
    log(line: string): void;
}
/**
 * 回合结束原因 → 通知种类。
 *
 * 与 tlnotify 的 `turnEndKind` 一致：`forked` 和未知原因不打扰用户（分支出来的
 * 会话不是一次「结束」）；`aborted` 只在原因确实是「用户手动停止」时才算，
 * 宿主关闭一类的被动中断不该冒充用户操作。
 */
export declare function turnEndKind(reason: unknown): TurnNoticeKind | undefined;
/**
 * 回合结束原因写成 `kind/cause` 一行，只用于日志。
 *
 * 被丢掉的 `turn/end` 以前完全无声，于是「运行失败怎么没通知」无从定位——
 * 与 tlnotify 给等待类留 info 日志是同一个道理。
 */
export declare function turnEndReasonLabel(reason: unknown): string;
/** 会话短 ID：完整 ID 在手机上会撑满一行，保留尾部足以区分。 */
export declare function shortSessionId(sessionId: string): string;
/** 回合收口通知的种类，与 tlnotify 的九类事件一一对应（等待类另计）。 */
export type TurnNoticeKind = 'end' | 'error' | 'blocked' | 'max-tokens' | 'interrupted' | 'abort';
/** 标题里的事件标签：一眼看出这一轮是怎么结束的。 */
export declare function turnNoticeLabel(kind: TurnNoticeKind): Parameters<typeof replyText>[0];
export interface TurnNoticeInput {
    kind: TurnNoticeKind;
    sessionId: string;
    title?: string;
    durationMs?: number;
    tools?: number;
    summary?: string;
    error?: string;
    /** 摘要上限；缺省用 MAX_SUMMARY_CHARS。 */
    bodyChars?: number;
    /** 详细模式：补上提问、工具明细与最近几轮。 */
    detailed?: boolean;
    /** 这一轮用户的提问。 */
    prompt?: string;
    /** 工具调用明细；详细模式用它列出工具构成与失败项。 */
    toolTraces?: ToolTrace[];
    /** 最近几轮的历史；调用方按 historyTurns 截好再传。 */
    previous?: TurnHistoryEntry[];
    /** 精简模式下是否附上「看细节 /detail 短id」；默认附。 */
    detailHint?: boolean;
    /** 当前还有几个子任务在跑；0 或不给就不显示这一项。 */
    subagents?: number;
}
/** 工具构成：`bash×3、read×2`，最多列 6 种。 */
export declare function toolSummary(tools: readonly ToolTrace[], limit?: number): string | undefined;
/** 回合收口通知：标题一眼看出结果，正文只带最后一段可读输出。 */
export declare function formatTurnNotice(input: TurnNoticeInput): string;
/** 等待类通知的按钮：点一下就把结论回传给宿主，不必再回文字或打开网页。 */
export interface PendingInteractive {
    choices: Choice[];
    /** 请求仍在等待时才认这个按钮；点已结算的卡片不生效。 */
    valid(): boolean;
}
export interface PendingDetail {
    key?: string;
    tool?: string;
    reason?: string;
    prompt?: string;
    title?: string;
    interactive?: PendingInteractive;
}
export interface PendingNoticeInput {
    kind: 'approval' | 'question' | 'plan';
    sessionId: string;
    title?: string;
    tool?: string;
    reason?: string;
    prompt?: string;
    /** 详细模式：补上最近几轮，帮助判断这个请求从哪来。 */
    detailed?: boolean;
    previous?: TurnHistoryEntry[];
    /** 当前还有几个子任务在跑；0 或不给就不显示这一项。 */
    subagents?: number;
}
/**
 * 等待类通知。
 *
 * 挂上按钮时它就是一次真正的 IM 交互（点一下即结算），收尾改成按钮提示；
 * 没挂上（群聊、渠道不支持）才退回「只提醒，决定在网页上做」。
 */
export declare function formatPendingNotice(input: PendingNoticeInput, withButtons?: boolean): string;
/** 项目目录名：标题里带上是哪个项目，和 tlnotify 的三段式标题同一个用途。 */
export declare function projectNameOf(session: {
    header?: {
        cwd?: string;
    };
}): string | undefined;
export declare class SessionNotifier {
    private readonly options;
    private readonly snapshots;
    private readonly claimed;
    private readonly lastBySession;
    private readonly sentAt;
    /** 静默期内押着的收口通知；会话开新轮就作废。 */
    private readonly settled;
    /** 详细模式名单：按会话升级，落盘后重启仍生效。 */
    private readonly details;
    /** 已因「不监听子 Agent」跳过过的会话：只记一次日志，别把日志刷满。 */
    private readonly skippedSubagents;
    /**
     * 正在跑的子 Agent 会话。
     *
     * 与「是否推送子 Agent」是两件事：默认不推它自己的通知，但主会话收口时仍要
     * 报出「还有 N 个子任务在跑」，否则用户会以为这一轮结束就是全部结束。
     */
    private readonly subagentTracks;
    /** 子 Agent → 父会话：白名单模式下子任务跟着父会话的监听状态走。 */
    private readonly subagentParents;
    /** 最近见过的会话：`/detail <短id>` 要靠它把短 id 还原成完整 id。 */
    private readonly known;
    /** 每个会话最近几轮：详细模式的「最近 N 轮」。 */
    private readonly history;
    private readonly minIntervalMs;
    private readonly settleMs;
    private readonly bodyChars;
    private readonly windowMs;
    private readonly windowLimit;
    private readonly defaultDetailed;
    private readonly historyTurns;
    private state;
    private disposed;
    constructor(options: NotifyOptions);
    status(): NotifyStatus;
    /**
     * 子 Agent 是否也推：全局开关与父会话的单独开关都要开着。
     *
     * 两个开关随时可能被 `/notify subagent` / `/notify <短id> subagent` 改掉，每次判定都重读。
     */
    private includeSubagentFor;
    /** 这个开关对外也要能读：`/notify` 状态页与「为什么没通知」都要靠它。 */
    get subagentEnabled(): boolean;
    /**
     * 这个会话现在该不该推：交给目标解析判定（会话级名单 + 账号全局开关）。
     *
     * 只问「有没有可用目标」，不真的发送；判定失败时按不推处理。
     */
    private watched;
    /** 账号级默认是否已按详细渲染。 */
    get detailDefault(): boolean;
    /** 这个会话是否按详细模式渲染：账号默认优先，其次看名单。 */
    isDetailed(sessionId: string): boolean;
    /** `/detail on|off` 的写入入口；返回 false 表示状态本来就是那样。 */
    setDetail(sessionId: string, on: boolean): boolean;
    /** `/detail` 状态页用：只列「显式升级」的会话，账号默认不算在内。 */
    listDetailed(): Array<{
        id: string;
        title?: string;
    }>;
    /**
     * 把用户输入的短 id 还原成完整 id。
     *
     * 只认「已知会话」：短 id 撞车时宁可不猜——猜错会把另一个会话的细节推出去。
     * 完整 id 由调用方直接接受，不必先见过。
     */
    resolveSession(query: string): {
        id: string;
        title?: string;
    } | undefined;
    /**
     * 跳过子 Agent 时留一行日志，每个会话只记一次。
     *
     * 一次任务十几个子 Agent、每个又推几十条事件，逐条记录会把 `gateway.log` 刷满；
     * 但「这个会话怎么完全没通知」又必须能查——所以按会话去重，一行就够定位。
     */
    private noteSkippedSubagent;
    /**
     * 登记一个子 Agent 会话的活跃状态。
     *
     * `turn/end` 摘掉它，其余事件当心跳刷新时间。这与「是否推送子 Agent 的通知」
     * 是两件事：默认不推它自己的动态，但主会话收口时仍要报出还有几个在跑。
     */
    private trackSubagent;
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
    activeSubagents(cwd?: string, except?: string): number;
    /**
     * 消费一条全局会话事件。
     *
     * 只关心能把一个回合收敛成结论的几类事件，逐 token 的增量不参与：流式内容
     * 已经在 IM 会话里实时投递，非 IM 会话也不需要每个分片推一条。
     */
    observe(session: {
        id?: string;
        title?: unknown;
        origin?: unknown;
        header?: {
            cwd?: string;
            parentSession?: string;
        };
    }, event: {
        type?: string;
        data?: Record<string, unknown>;
    }): void;
    /**
     * 审批、提问或计划确认在等用户处理。
     *
     * 带上 `detail.interactive` 时先试按钮：挂上了这条等待就能在 IM 里直接结算；
     * 挂不上（群聊目标、渠道不支持）才退回「只提醒，决定仍回网页做」。
     *
     * @returns 按钮是否挂上了。
     */
    pending(sessionId: string, kind: 'approval' | 'question' | 'plan', detail?: PendingDetail): Promise<boolean>;
    dispose(): void;
    private snapshot;
    /** 标题三段式：`项目 · 会话名`；缺一项就退一项，都没有交给表单函数用短 id。 */
    private composeTitle;
    private finish;
    /** 最近几轮：只读副本，调用方不会再改到存储。 */
    private historyFor;
    /** 记下这一轮的提问与工具名；只保留最近 `historyTurns` 轮。 */
    private rememberTurn;
    /** 记住会话的标题与项目名：`/detail <短id>` 与状态页都要用。 */
    private rememberKnown;
    /** 押住一条完成通知；期间开新轮就作废，避免「每轮都弹一下」。 */
    private settle;
    private supersede;
    private clearSettled;
    /** 结束原因归到哪个开关：blocked / interrupted 都算「出事了」。 */
    private enabled;
    private send;
    /** 同类事件在 TTL 内只认一次；不同回合、不同结论各自独立。 */
    private claim;
    /** 会话级冷却 + 全局滑动窗口：批量跑任务时不要把手机刷成瀑布。 */
    private allow;
    /** 快照只在内存里，任务结束就清；上限兜住长期不结束的会话。 */
    private trimSnapshots;
    private now;
    /** 账号级开关可能刚被 `/notify off` 改掉，每次判定都重新读。 */
    private eventSwitches;
    private localize;
}
//# sourceMappingURL=session-notify.d.ts.map