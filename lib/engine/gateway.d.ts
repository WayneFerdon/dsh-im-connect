import { type CommandPermissions } from './command-permissions.js';
import type { Context } from '@deepseek-ai/cordis';
import { SeenStore } from './seen-store.js';
import { SessionMapStore } from './session-store.js';
import { type ChatKind } from './session-id.js';
import { type NotifyControl, type NotifyEvents, type ResolvedNotifyTarget } from './session-notify.js';
import type { ChannelAdapter, EngineConfig, ImMessage } from './types.js';
/** 一次回复投递的收口状态，由 {@link Gateway.deliver} 就地填写。 */
export interface DeliveryOutcome {
    /** 是否全部送达；任一出现失败即为 false。 */
    ok: boolean;
    /** 本次是否产生了正文内容。 */
    content?: boolean;
    /**
     * 一片都没送到，且每次失败都是平台明确拒绝 —— 可安全自动补发。
     * 只在这里为 true；任何一次结果不明的失败都会让它保持 false。
     */
    definite?: boolean;
}
/**
 * 是否有明确证据证明本次发送未落地。
 *
 * {@link DeliveryUnavailable} 只用于适配器证明连接建立前失败、请求尚未提交。
 * 另一类是渠道显式抛出的 {@link DeliveryRejected}（例如微信
 * `/ilink/bot/sendmessage ret=-2 … prepare failed`、HTTP 429/503）：
 * 这类响应说明请求到达平台但未被受理，重发不会让用户收到两条。
 *
 * 不按「是不是普通 Error」推断：渠道里的普通错误还可能来自本地校验、
 * 上传或媒体处理，也可能是平台已部分处理后的 5xx。超时与网络中断下
 * 请求可能已经落地。这些都保持「送达未知」，只由用户用 `/delivery retry` 决定。
 */
export declare function isDefiniteSendFailure(error: unknown): boolean;
/**
 * 非 IM 会话通知的接线。目标解析交给管理器（账号配置在它手里），
 * 会话归属判定留在引擎内部，避免两边对「有没有 IM 绑定」理解不一致。
 */
export interface NotifyWiring {
    /** 带会话时按 `/notify` 的会话级名单判定；不带时只看账号全局开关。 */
    resolveTarget(sessionId?: string): ResolvedNotifyTarget | undefined;
    control?: NotifyControl;
    events?(): NotifyEvents;
    minIntervalMs?: number;
    settleMs?: number;
    bodyChars?: number;
    /** 子 Agent 是否也推；给函数时按父会话判定，每次重读，改完立即生效。 */
    includeSubagent?: boolean | ((parentSessionId?: string) => boolean);
    /** 该会话被 `/notify` 显式开启：已接入 IM 的会话据此额外推一份摘要。 */
    isExplicitlyWatched?(sessionId: string): boolean;
    /** 详细模式名单文件；缺省只在进程内生效。 */
    detailFile?: string;
    /** 账号级默认：所有会话按详细渲染。 */
    defaultDetailed?: boolean;
    /** 详细模式附带的最近轮数。 */
    historyTurns?: number;
}
export declare class ImEngine {
    private readonly ctx;
    private readonly store;
    private readonly seen;
    private readonly config;
    private readonly log;
    private readonly onUnauthorized?;
    private readonly resolveConfig;
    private readonly resolvePrivateAccess;
    private readonly resolveCommandPermissions;
    private readonly sendRetryDelaysMs;
    private readonly resolveGroupAccess;
    private readonly deferred;
    private deferredTimer?;
    private recovering;
    private recoveryCursor;
    private readonly recoveryScope;
    private readonly observedTurns;
    private readonly channels;
    private readonly router;
    private readonly broker;
    private readonly questions;
    private readonly merger;
    private readonly extraAllow;
    private readonly sessionActors;
    private readonly chatActors;
    private readonly interactionMessageIds;
    private readonly questionActors;
    private readonly questionDeliveries;
    private readonly questionPromptDelivered;
    private readonly queues;
    private readonly interactionQueues;
    private readonly streams;
    private readonly thinking;
    /** 每个聊天当前回合的中间态计数：思考字数、工具步数、正文是否已开流。 */
    private readonly streamHints;
    private readonly disposeEvents;
    private readonly wrappedUserQuestionServices;
    /** 归档集合读不到时只告警一次，避免每条消息刷日志。 */
    private archivedUnknownWarned;
    private legacyServiceTimer?;
    private disposed;
    private readonly questionSelections;
    private readonly choices;
    private readonly progress;
    private readonly mergedMessages;
    private readonly fileDelivery;
    private readonly chatCommands;
    private readonly commandScopes;
    private readonly inputScopes;
    /** 显式声明 NO_REPLY 静默协议的回合，收口时不追加任何通知。 */
    private readonly silentTurns;
    private recordSilentTurn;
    /** 话题名回写状态：默认一个话题只命名一次。 */
    private readonly topicTitles;
    private readonly topicWrites;
    private readonly notifier?;
    private readonly notifyControl?;
    /** 子 Agent 监听开关；给函数时按父会话判定，`/notify subagent` 改完立即生效。 */
    private readonly notifyIncludeSubagent?;
    /** 通知目标解析：bridge 的「网页先答」收口要在原推送目标上补一句已结算。 */
    private readonly notifyResolve?;
    private readonly replyFinalization;
    /**
     * @param sendRetryDelaysMs 分片发送退避表；测试可传 `[0]` 关闭等待。
     * @param topicTitleFile 话题名状态文件；缺省只在进程内去重。
     */
    constructor(ctx: Context, store: SessionMapStore, seen: SeenStore, config: EngineConfig, log: (line: string) => void, onUnauthorized?: ((channelId: string, msg: ImMessage) => string) | undefined, resolveConfig?: (channelId: string) => EngineConfig, resolvePrivateAccess?: (channelId: string) => 'approved' | 'all', resolveCommandPermissions?: (channelId: string) => CommandPermissions, deliveryFile?: string, sendRetryDelaysMs?: readonly number[], topicTitleFile?: string, resolveGroupAccess?: (channelId: string) => 'all' | 'approved' | 'disabled', notify?: NotifyWiring, disconnectFile?: string);
    renameSession(sessionId: string, title: string): boolean;
    removeSession(sessionId: string): Promise<boolean>;
    cleanupMissingSession(sessionId: string): Promise<boolean>;
    ensureSession(sessionId: string): Promise<boolean>;
    setModel(provider: string, model: string, reasoningEffort?: string): void;
    setCwd(cwd: string): void;
    setPermission(permission: string): void;
    recoverMappedSessions(): Promise<void>;
    attachMappedSessions(active: () => boolean): Promise<void>;
    register(channel: ChannelAdapter): void;
    unregister(channelId: string): void;
    addAllowed(channelId: string, userId: string): void;
    reloadChannel(channelId: string, options?: {
        resetSessions?: boolean;
    }): Promise<void>;
    clearAllowed(channelId: string): void;
    dispose(): void;
    private enqueue;
    private userAllowed;
    private cancelSessionInteractions;
    private isAuthorized;
    private accessDecision;
    /** 归档集合来自宿主全局 archive 集；读不到注册表时按“未归档”处理，只告警一次。 */
    private isArchivedSession;
    private isActorAuthorized;
    private rejectUnauthorized;
    private handleInbound;
    private validDelivery;
    private recoverDelivery;
    private recoverDeliveries;
    private deliveryCommand;
    /**
     * `/notify`：监听范围与推送目标。
     *
     * 「监听」＝这个会话的动态要不要推到这里。参数按「范围 + 子命令」组合：
     * - 无参：状态
     * - `all`：全部开/关（全开→全关；全关或部分关→全开），不动子 Agent 开关
     * - `短id`：只监听这个会话——关掉全局，把它写进白名单（已单独开启的别的会话保持）
     * - `subagent` / `all subagent`：全局子 Agent 开关
     * - `短id subagent`：这个会话的子 Agent 开关（全局与它都开着才推）
     * - `on|off [subagent]`：当前正在响应的会话
     * - `here` / `reset`：推送目标
     */
    private notifyCommand;
    /**
     * `/detail`：按会话切换通知的详细程度。
     *
     * 与 tlnotify 的 `detail` / `detail off` 同一语义，只是没有按钮——入口是命令。
     * 不传会话时优先用当前聊天绑定的会话；网页会话则用通知里的短 id。
     */
    private detailCommand;
    private handleCommand;
    private takeMergedMessages;
    private composeMergedMessage;
    /** 合并投递失败时就地记日志并通知用户，避免拖垮定时器或吞掉后续新发言人消息。 */
    private injectMergedSafely;
    /**
     * 距上一条消息超过阈值时换会话：隔了很久回来，通常不是同一件事。
     *
     * 旧会话仍在运行时不换，避免把长任务的补充指令切进新上下文；换完在聊天里说明一次，
     * 旧会话仍可用 `/sessions` 找回。
     */
    private rotateIdleSession;
    /** 会话是否仍在运行；查不到状态时按运行中处理，宁可延续上下文也不切断任务。 */
    private sessionRunning;
    private inject;
    private cancelInputs;
    /** 该聊天是否已用 `/disconnect` 暂停响应（管理 API 给侧栏图标用）。 */
    isChatDisconnected(channelId: string, kind: ChatKind, chatId: string): boolean;
    /** 侧栏右键 / 命令用：开/关某个聊天的响应（等同 `/respond on|off`）。 */
    setChatResponding(channelId: string, kind: ChatKind, chatId: string, responding: boolean): number;
    /** 子 Agent 是否也推：与 `observe` 里的过滤同一套判定，等待类通知也照它。 */
    private watchSubagent;
    /** 子 Agent 的父会话 id：宿主把它放在 session.header.parentSession 上。 */
    private parentSessionOf;
    /** 请求是否来自子 Agent 的会话。 */
    private isSubagentRequest;
    /** 宿主会话对象上可能带标题；拿不到就让通知退回会话短 ID。 */
    private sessionTitleOf;
    private approvalVerdict;
    /**
     * @param tokenSession 按钮卡片登记的会话：通知路径上的审批没有绑定，只能按它结算。
     */
    private answerApproval;
    /**
     * 把一张按钮卡片推到通知目标上（非 IM 会话的等待类请求）。
     *
     * 只在**私聊**里挂：群聊拿不到点击者身份，按钮一挂上等于人人可批。
     * 返回 false 时调用方退回纯文字提醒。
     */
    private pushNotifyChoices;
    private onApproval;
    private handleApproval;
    /**
     * 非 IM 会话的审批（提权、工具调用）：通知上挂按钮，点了就在 IM 里结算。
     *
     * 与 tlnotify 的 `InteractionBridge` 同一手法——网页上的原生提示照常挂着，
     * 谁先答算谁；按钮没送出去（群聊目标、渠道不支持）才退回「只提醒」。
     */
    private bridgeRemoteApproval;
    private recoverQuestionActor;
    private onUserQuestions;
    /**
     * DSH 0.1.1-rc.2 exposes a mutable provider behind a stable service.ask.
     * Decorate the service so later provider registrations remain visible through
     * the original service implementation, while non-IM sessions keep its path.
     */
    private scheduleLegacyUserQuestionService;
    private installLegacyUserQuestionService;
    /**
     * 同一会话的人机交互严格串行。队首只有在用户回复、AbortSignal 或会话销毁时释放；
     * 审批等待有上限。到期由插件按取消答复宿主，不和网页审批抢决定；宿主信号或会话销毁仍优先，且不发超时通知。
     */
    private runInteraction;
    private approvalPrompt;
    /**
     * 跑一段宿主钩子，出错只记日志、不向上抛。
     *
     * 这些钩子（会话事件、收件箱、增量流、会话销毁）只服务通知与进度显示，
     * 出错绝不该影响正在跑的那一轮——宿主会把钩子抛出的异常算成「本轮运行失败」，
     * 用户看到的只是一句 `Cannot read properties of undefined (reading 'length')`，
     * 既不知道是我们，也没法继续任务。日志里带截断的堆栈，下次才查得动。
     */
    private guard;
    private logHookFailure;
    private onSessionEvent;
    /** 取流后因会话失效等原因放弃收口时，清掉只有状态、没有正文的占位。 */
    private discardEmptyTake;
    private processSessionEvent;
    /**
     * 把会话标题写成话题名。
     *
     * 默认策略只写一次（`once`）：新话题里第一条非 fallback 标题写进去就固定，
     * 之后的标题变化不再跟随 —— 既避开 editForumTopic 的频控，也避免话题名频繁跳动。
     * `/rename` 走 explicit 参数强制同步一次，这是人工换名的入口。
     */
    private syncTopicName;
    private writeTopicName;
    /** 查询或切换当前话题的锁定状态；不创建会话，也不立即发起平台改名。 */
    private topicNameCommand;
    /** 命名策略；默认 once。 */
    private topicMode;
    /** 话题被改名：自己写入的回显忽略，人工改名则锁定。私聊话题不会推送此事件。 */
    private observeTopicEdit;
    /** /rename 之后把新标题同步到话题名（显式操作，不受 once 限制）。 */
    renameTopicNow(sessionId: string, title: string): Promise<void>;
    /** 正常交付与空回复回合保持安静；仅异常失败结果追加必要文字提示。 */
    private notifyCompletion;
    /** 逐片发送；返回是否至少送达过一片，供调用方决定是否标记已投递。 */
    private deliver;
    /**
     * 打开分段回复后按标记切消息。
     *
     * 渠道未开放、账号没开启、正文里没有标记、或标记全在围栏代码块里时，
     * 返回原文一条，后续仍走原有投递路径，行为与发布前一致。
     */
    private segmentBubbles;
    /** 逐条发送切好的分段消息，条与条之间随机留间隔；中途失败立即停，不整条重发。 */
    private deliverSegments;
    /** 分段回复的第一条也要等一个随机间隔；等待被 dispose 中止时返回 false。 */
    private pauseBeforeSegment;
    /**
     * 给系统提示用的分段说明：只对本插件已绑定、且渠道已开放的会话生效，
     * 未绑定或该账号没开启分段回复时返回空串，提示词与发布前一致。
     */
    segmentInstructionForSession(sessionId: string): string;
    /**
     * 飞书/Lark 群聊发送者元信息系统提示：只对已绑定飞书或 Lark 群聊的会话注入。
     */
    groupContextInstructionForSession(sessionId: string): string;
    /**
     * 发送一个分片，平台明确拒绝时按 {@link SEND_RETRY_DELAYS_MS} 退避重试。
     * 结果不明的失败（超时、网络中断）立即返回：请求可能已经送达。
     * 等待超过 `deadline` 就放弃，让整条回复的重试开销有上界。
     */
    private sendChunk;
    private formatQuestion;
    private questionDeliveryText;
    private canDeliverGroupInteraction;
    private deliverQuestionInteraction;
    private announceApprovalTimedOut;
    /** 宿主原生提示先答了：把 IM 里那张还挂着的卡片收掉，别让用户白点。 */
    private announceSettledInWeb;
    private announceInteractionCancelled;
    /** 同一条提示失败后再发一次。微信正文和问题撞车时，第一次会失败，排空后的重试仍可在聊天里回答。 */
    private retryInteraction;
    /** 交互提示必须完整送达；任一分片失败或取消就不能继续在 IM 中收集决定。 */
    private deliverInteraction;
}
//# sourceMappingURL=gateway.d.ts.map