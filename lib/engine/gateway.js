import { DeferredDelivery, DeliveryRejected, DeliveryUnavailable } from './deferred-delivery.js';
import { readLiveSessionHistory, hasSessionHistoryCapability } from './session-history.js';
import { ChoiceSendError } from './choice-delivery.js';
import { sleepWithSignal } from './abort.js';
import { ThinkingDisplayTracker, normalizeThinkingDisplay } from './thinking-display.js';
import { assistantText, isSilentReplyText } from './assistant-text.js';
import { readDeliveryHistory } from './delivery-history.js';
import { FileInputError, filePromptParts } from './file-input.js';
import { ChoiceStore } from './choices.js';
import { MessageProgress, ProgressTracker } from './message-progress.js';
import { notice, replyText, withReplyLocale } from './command-locale.js';
import { FileDelivery } from './file-delivery.js';
import { ChatCommands } from './chat-commands.js';
import { canExecuteCommand, normalizeCommandPermissions } from './command-permissions.js';
import { ImageInputError, imageInputFailure, imagePromptPart } from './image-input.js';
import { APPROVAL_WAIT_MS, ApprovalBroker, buildApprovalPrompt } from './approval.js';
import { SessionMerger } from './merge.js';
import { KeyedSerialQueue } from './keyed-queue.js';
import { SessionRouter } from './router.js';
import { initialSessionTitle, readSessionTitle } from './session-title.js';
import { feishuGroupSenderInstruction, mergeGroupContexts, prependGroupContext } from './group-context.js';
import { readSessionHistory } from './session-history.js';
import { TopicTitleStore, clampTopicName } from './topic-title.js';
import { ChatDisconnectStore } from './chat-disconnect.js';
import { archiveStateOf } from './session-archive.js';
import { decideAccess } from './access.js';
import { splitText } from './split.js';
import { describeToolCall, formatThinkingChars, formatToolDuration } from './status-line.js';
import { channelSupportsSegmentReply } from '../channels/meta.js';
import { DEFAULT_SEGMENT_DELAY_MAX_SECS, DEFAULT_SEGMENT_DELAY_MIN_SECS, DEFAULT_SEGMENT_MARKER, randomSegmentDelay, segmentInstruction, splitSegments, } from './segments.js';
import { ReplyStreamHub, isAssistantTextDelta } from './reply-stream.js';
import { SessionNotifier, shortSessionId } from './session-notify.js';
import { QuestionBroker, formatUserQuestion, validUserQuestion, } from './question.js';
/** 分片发送的退避表（毫秒）：第一次立即，随后 1s/3s/8s/20s，累计约 32s。 */
const SEND_RETRY_DELAYS_MS = [0, 1_000, 3_000, 8_000, 20_000];
/**
 * 一条回复（含它的所有分片）允许用于等待重试的总时长。
 * 退避是按分片走的，没有这个上限时一条多分片回复能把回合拖到几分钟。
 */
const SEND_RETRY_BUDGET_MS = 30_000;
/** 空闲阈值写进提示语：整小时按小时说，零头按分钟说。 */
function formatIdleLimit(ms) {
    return ms >= 3_600_000 && ms % 3_600_000 === 0
        ? replyText('{0} 小时', String(Math.round(ms / 3_600_000)))
        : replyText('{0} 分钟', String(Math.max(1, Math.round(ms / 60_000))));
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
export function isDefiniteSendFailure(error) {
    return error instanceof DeliveryRejected || error instanceof DeliveryUnavailable;
}
const USER_QUESTION_WRAPPER = Symbol('dsh-im-connect.user-question-wrapper');
/**
 * IM 会话里回合以「出事了」收口、却一条都没投出去时的兜底。
 *
 * 这一轮不是从 IM 发起的（没有进度卡片接管）时尤其重要：助手没输出正文、通知通路又因为
 * 会话已绑定而不发，结果是用户既没收到对话消息也没收到通知，「运行失败」看起来像没被监听到。
 * `aborted` 不在内——那多半就是用户在 QQ 里发的 `/stop`，命令本身已经回过话了。
 */
const IM_TURN_FAILURE_KINDS = ['error', 'blocked', 'interrupted', 'max-tokens'];
const IM_TURN_FAILURE_HEAD = {
    error: '[失败] 助手没有生成回复。',
    blocked: '[已阻塞] 助手没有生成回复。',
    interrupted: '[异常中断] 助手没有生成回复。',
    'max-tokens': '[达到上限] 输出被截断，回复「继续」可接着输出。',
};
function imTurnFailure(reason) {
    const kind = reason?.kind;
    if (kind === 'max-tokens' || kind === 'maxTokens')
        return 'max-tokens';
    return IM_TURN_FAILURE_KINDS.includes(kind) ? kind : undefined;
}
function imTurnFailureDetail(reason) {
    const text = (raw) => {
        if (typeof raw === 'string')
            return raw.trim();
        if (!raw || typeof raw !== 'object')
            return '';
        const message = raw.message;
        return typeof message === 'string' ? message.trim() : '';
    };
    const direct = text(reason?.error) || text(reason?.reason);
    const points = Array.from(direct);
    return points.length <= 200 ? direct : `${points.slice(0, 200).join('')}…`;
}
/**
 * 把 `request.signal` 换成自己的控制器。
 *
 * 用途只有一个：IM 先给出结论时，`abort` 它就能让宿主那条**原生提示**退场，
 * 而不是在网页上留一个点了也没用的弹窗。与 tlnotify 的 `holdRemoteEvent` 同一手法。
 *
 * 赋值可能失败（signal 是只读字段时），此时退化成「不撤提示」——宁可多留一个弹窗，
 * 也不能让审批流程挂住。
 */
function holdRemoteSignal(request) {
    const lifetime = new AbortController();
    const original = request.signal;
    if (original !== undefined) {
        if (original.aborted)
            lifetime.abort(original.reason);
        else
            original.addEventListener('abort', () => lifetime.abort(original.reason), { once: true });
    }
    try {
        request.signal = lifetime.signal;
    }
    catch {
        return () => undefined;
    }
    return () => lifetime.abort(new Error('dsh-im-connect: 该审批已在 IM 里结算'));
}
export class ImEngine {
    ctx;
    store;
    seen;
    config;
    log;
    onUnauthorized;
    resolveConfig;
    resolvePrivateAccess;
    resolveCommandPermissions;
    sendRetryDelaysMs;
    resolveGroupAccess;
    deferred;
    deferredTimer;
    recovering = false;
    recoveryCursor = 0;
    recoveryScope = new AbortController();
    observedTurns = new Map();
    channels = new Map();
    router;
    broker = new ApprovalBroker();
    questions = new QuestionBroker();
    merger;
    extraAllow = new Map();
    sessionActors = new Map();
    chatActors = new Map();
    interactionMessageIds = new Map();
    questionActors = new Map();
    questionDeliveries = new Map();
    questionPromptDelivered = new Set();
    queues = new Map();
    interactionQueues = new Map();
    streams = new ReplyStreamHub();
    thinking = new ThinkingDisplayTracker(error => {
        this.log(`[im-thinking] 思考过程投递失败: ${error instanceof Error ? error.name : 'Error'}`);
    });
    /** 每个聊天当前回合的中间态计数：思考字数、工具步数、正文是否已开流。 */
    streamHints = new Map();
    disposeEvents = [];
    wrappedUserQuestionServices = new WeakSet();
    /** 归档集合读不到时只告警一次，避免每条消息刷日志。 */
    archivedUnknownWarned = false;
    legacyServiceTimer;
    disposed = false;
    questionSelections = new Map();
    choices;
    progress = new ProgressTracker(result => {
        void this.notifyCompletion(result).catch(() => this.log('[im-progress] 完成通知发送失败，不重试任务'));
    }, (sessionId, turn, delivered, rejected) => {
        try {
            this.deferred.complete(sessionId, turn, delivered, rejected);
        }
        catch {
            this.log('[im-delivery] 交付确认落盘失败，保留未知状态');
        }
    });
    mergedMessages = new Map();
    fileDelivery;
    chatCommands;
    commandScopes = new Map();
    inputScopes = new Map();
    /** 显式声明 NO_REPLY 静默协议的回合，收口时不追加任何通知。 */
    silentTurns = new Set();
    recordSilentTurn(sessionId, turn) {
        if (turn === undefined)
            return;
        if (this.silentTurns.size >= 1024) {
            const oldest = this.silentTurns.values().next().value;
            if (oldest)
                this.silentTurns.delete(oldest);
        }
        this.silentTurns.add(`${sessionId}:${turn}`);
    }
    /** 话题名回写状态：默认一个话题只命名一次。 */
    topicTitles;
    topicWrites = new KeyedSerialQueue();
    notifier;
    notifyControl;
    /** 子 Agent 监听开关；给函数时按父会话判定，`/notify subagent` 改完立即生效。 */
    notifyIncludeSubagent;
    /** 通知目标解析：bridge 的「网页先答」收口要在原推送目标上补一句已结算。 */
    notifyResolve;
    // Host observers are fire-and-forget: final delivery must finish before turn cleanup.
    replyFinalization = new KeyedSerialQueue();
    /**
     * @param sendRetryDelaysMs 分片发送退避表；测试可传 `[0]` 关闭等待。
     * @param topicTitleFile 话题名状态文件；缺省只在进程内去重。
     */
    constructor(ctx, store, seen, config, log, onUnauthorized, resolveConfig = () => config, resolvePrivateAccess = () => 'approved', resolveCommandPermissions = () => normalizeCommandPermissions(undefined), deliveryFile, sendRetryDelaysMs = SEND_RETRY_DELAYS_MS, topicTitleFile, resolveGroupAccess = () => 'all', notify, disconnectFile) {
        this.ctx = ctx;
        this.store = store;
        this.seen = seen;
        this.config = config;
        this.log = log;
        this.onUnauthorized = onUnauthorized;
        this.resolveConfig = resolveConfig;
        this.resolvePrivateAccess = resolvePrivateAccess;
        this.resolveCommandPermissions = resolveCommandPermissions;
        this.sendRetryDelaysMs = sendRetryDelaysMs;
        this.resolveGroupAccess = resolveGroupAccess;
        this.topicTitles = new TopicTitleStore(topicTitleFile);
        this.notifyControl = notify?.control;
        this.notifyResolve = notify ? (sessionId) => notify.resolveTarget(sessionId) : undefined;
        this.notifyIncludeSubagent = notify?.includeSubagent;
        if (notify) {
            this.notifier = new SessionNotifier({
                resolveTarget: (sessionId) => notify.resolveTarget(sessionId),
                // 已接入的会话交给被动回复；但 `/notify <短id>` 或 `/notify on` 显式要过通知时，
                // 额外推一份摘要（长任务不想守着网页看）。
                isImBound: sessionId => this.router.bindingForSession(sessionId) !== undefined
                    && notify.isExplicitlyWatched?.(sessionId) !== true,
                // 解除绑定（/unbind）过的会话保留历史，但用户已表态不要推送。
                isSuppressed: sessionId => this.store.findSession(sessionId)?.detached === true,
                // 等待类通知挂按钮：点了就在 IM 里结算，不用回文字也不用打开网页。
                sendInteractive: (sessionId, text, choices, valid) => this.pushNotifyChoices(() => notify.resolveTarget(sessionId), sessionId, text, choices, valid),
                host: this.ctx,
                log: line => this.log(line),
                ...(notify.events ? { events: () => notify.events() } : {}),
                ...(notify.minIntervalMs !== undefined ? { minIntervalMs: notify.minIntervalMs } : {}),
                ...(notify.settleMs !== undefined ? { settleMs: notify.settleMs } : {}),
                ...(notify.bodyChars !== undefined ? { bodyChars: notify.bodyChars } : {}),
                ...(notify.includeSubagent !== undefined ? { includeSubagent: notify.includeSubagent } : {}),
                ...(notify.detailFile ? { detailFile: notify.detailFile } : {}),
                ...(notify.defaultDetailed !== undefined ? { defaultDetailed: notify.defaultDetailed } : {}),
                ...(notify.historyTurns !== undefined ? { historyTurns: notify.historyTurns } : {}),
            });
        }
        this.deferred = new DeferredDelivery(deliveryFile);
        if (deliveryFile) {
            this.deferredTimer = setInterval(() => { void this.recoverDeliveries(); }, 30_000);
            this.deferredTimer.unref();
        }
        this.choices = new ChoiceStore(log);
        // DSH 的真实 agents 类型比路由器所需的最小会话契约更严格，在此处完成边界适配。
        this.router = new SessionRouter(ctx, store, config, log, resolveConfig, {
            onDeliveryStopped: binding => {
                this.streams.reset(`${binding.channelId}:${binding.chatId}`, binding.sessionId);
                this.thinking.cancelSession(binding.sessionId);
            },
            disconnect: new ChatDisconnectStore(disconnectFile),
        });
        this.fileDelivery = new FileDelivery(ctx, log);
        this.chatCommands = new ChatCommands(ctx, this.router, id => this.questions.has(id) || this.broker.has(id), (id, msg) => { if (msg.userId)
            this.sessionActors.set(id, msg.userId); }, (channel, msg, text, choices, session, allowNumber = true) => this.choices.show(channel, msg, text, choices, session, undefined, allowNumber ? undefined : replyText('点击按钮或发送对应命令；按钮 15 分钟内有效，普通文字继续聊天。'), allowNumber), (sessionId, title) => { void this.renameTopicNow(sessionId, title); }, (channel, msg, action) => this.topicNameCommand(channel, msg, action));
        this.merger = new SessionMerger((config.mergeTimeoutSecs || 5) * 1000, (key, text) => {
            const sep = key.indexOf(':');
            const channelId = key.slice(0, sep);
            const rest = key.slice(sep + 1);
            const channel = this.channels.get(channelId);
            if (!channel)
                return;
            const fallback = { chatId: rest.split(':').slice(1).join(':') || rest, text, kind: rest.startsWith('group:') ? 'group' : 'dm' };
            const sources = this.takeMergedMessages(key, fallback);
            const merged = this.composeMergedMessage(fallback, sources);
            // 合并窗口回调不在任何请求链路里，必须自兜底，否则 rejection 无人接
            void this.injectMergedSafely(channel, merged, sources);
        });
        const on = this.ctx.on;
        if (typeof on === 'function') {
            for (const kind of ['inserted', 'claimed', 'discarded']) {
                this.disposeEvents.push(on(`agent/inbox/${kind}`, (...args) => {
                    this.guard(`agent/inbox/${kind}`, () => {
                        const payload = args[0];
                        if (!payload)
                            return;
                        if (kind === 'claimed' && Number.isSafeInteger(payload.turn)) {
                            const id = String(payload.agent?.session?.id ?? payload.agent?.id ?? '');
                            this.deferred.claim(id, payload.turn, payload.message?.source?.rpcId ?? payload.message?.id ?? '');
                        }
                        this.progress.inbox(kind, payload);
                    });
                }, { global: true }));
            }
            this.disposeEvents.push(on('session/event', (...args) => {
                this.guard('session/event', () => this.onSessionEvent(args[0], args[1]));
            }, { global: true }));
            // 新版宿主将增量移出持久化事件；复用同一投递入口的绑定、准入与冷回合检查。
            this.disposeEvents.push(on('agent/assistant-stream', (...args) => {
                this.guard('agent/assistant-stream', () => {
                    const payload = args[0];
                    const chunk = payload?.frame?.chunk;
                    if (!payload?.agent?.session?.id || payload.frame?.type !== 'chunk'
                        || !(isAssistantTextDelta(chunk) || (chunk?.type === 'reasoning-delta' && typeof chunk.text === 'string' && chunk.text.length > 0)))
                        return;
                    return this.onSessionEvent(payload.agent.session, { type: 'assistant/chunk', data: { chunk: payload.frame.chunk } });
                });
            }, { global: true }));
            this.disposeEvents.push(on('session/disposed', (...args) => {
                this.guard('session/disposed', () => {
                    const id = String(args[0]?.id ?? '');
                    if (id === '')
                        return;
                    this.cancelSessionInteractions(id);
                    return this.router.onHostDisposed(id);
                });
            }, { global: true }));
            // 删除流程先卸载再移除日志；完成通知后重新校验，避免留下可见但打不开的索引。
            this.disposeEvents.push(on('api-session/removed', (...args) => {
                const id = args[0];
                if (typeof id !== 'string' || id === '')
                    return;
                return this.cleanupMissingSession(id).catch(error => {
                    this.log(`[im-session] 清理已删除会话索引失败: ${error instanceof Error ? error.message : String(error)}`);
                });
            }, { global: true }));
            // 审批与提问是我们插进去的一条并行通路：它自己出错时把决定权交回宿主，
            // 而不是抛出去——抛出去的结果是整轮「运行失败」，用户连网页上的原生提示都看不到。
            this.disposeEvents.push(on('approval/request', (...args) => {
                const req = args[0];
                const next = args[1];
                return this.onApproval(req, next).catch((error) => {
                    this.logHookFailure('approval/request', error);
                    return next();
                });
            }, { global: true, prepend: true }));
            // 提问通路不同：`throw` 是它对宿主的正式回答（「无法在当前聊天展示这个问题」），
            // 兜底成 next() 会把控制流吞掉——上游测试「结构化问题提示发送失败时直接报错」盯的正是这条。
            this.disposeEvents.push(on('user-questions/request', (...args) => {
                const req = args[0];
                const next = args[1];
                return this.onUserQuestions(req, next);
            }, { global: true, prepend: true }));
            this.disposeEvents.push(on('internal/service', (...args) => {
                this.guard('internal/service', () => {
                    if (args[0] === 'userQuestions' && this.installLegacyUserQuestionService(args[1])) {
                        if (this.legacyServiceTimer)
                            clearTimeout(this.legacyServiceTimer);
                        this.legacyServiceTimer = undefined;
                    }
                });
            }, { global: true }));
        }
        if (!this.installLegacyUserQuestionService())
            this.scheduleLegacyUserQuestionService();
    }
    renameSession(sessionId, title) {
        return this.router.rename(sessionId, title);
    }
    async removeSession(sessionId) {
        return this.router.remove(sessionId);
    }
    async cleanupMissingSession(sessionId) {
        const removed = await this.router.cleanupMissing(sessionId);
        if (removed)
            this.cancelSessionInteractions(sessionId);
        return removed;
    }
    async ensureSession(sessionId) {
        return this.router.ensure(sessionId);
    }
    setModel(provider, model, reasoningEffort) {
        this.config.provider = provider;
        this.config.model = model;
        this.config.reasoningEffort = reasoningEffort;
        for (const channelId of this.inputScopes.keys())
            this.cancelInputs(channelId);
        void this.router.disposeAll();
    }
    setCwd(cwd) {
        this.config.cwd = cwd;
        for (const channelId of this.inputScopes.keys())
            this.cancelInputs(channelId);
        void this.router.disposeAll();
    }
    setPermission(permission) {
        this.config.permissionPreset = permission;
        for (const channelId of this.inputScopes.keys())
            this.cancelInputs(channelId);
        void this.router.disposeAll();
    }
    recoverMappedSessions() {
        return this.router.recoverMappedSessions(() => !this.disposed);
    }
    attachMappedSessions(active) {
        return this.router.attachMappedSessions(() => !this.disposed && active());
    }
    register(channel) {
        this.channels.set(channel.id, channel);
        channel.setMessageHandler((msg) => this.enqueue(channel.id, msg));
        channel.setTopicEditHandler?.((chatId, name) => this.observeTopicEdit(channel.id, chatId, name));
    }
    unregister(channelId) {
        this.cancelInputs(channelId);
        this.channels.delete(channelId);
    }
    addAllowed(channelId, userId) {
        const id = userId.trim();
        if (!id)
            return;
        let set = this.extraAllow.get(channelId);
        if (!set) {
            set = new Set();
            this.extraAllow.set(channelId, set);
        }
        set.add(id);
    }
    async reloadChannel(channelId, options = {}) {
        this.cancelInputs(channelId);
        for (const sessionId of this.router.sessionIdsForChannel(channelId)) {
            this.cancelSessionInteractions(sessionId, new Error('账号配置已更新'));
        }
        if (options.resetSessions)
            await this.router.resetChannelSessions(channelId);
        else
            await this.router.disposeChannel(channelId);
    }
    clearAllowed(channelId) {
        this.extraAllow.delete(channelId);
    }
    dispose() {
        this.disposed = true;
        this.thinking.dispose();
        this.notifier?.dispose();
        if (this.deferredTimer)
            clearInterval(this.deferredTimer);
        this.recoveryScope.abort();
        this.choices.clear();
        this.progress.cancel();
        this.mergedMessages.clear();
        this.interactionMessageIds.clear();
        this.chatCommands.clear();
        for (const scope of this.commandScopes.values())
            scope.abort();
        this.commandScopes.clear();
        for (const channelId of this.inputScopes.keys())
            this.cancelInputs(channelId);
        if (this.legacyServiceTimer)
            clearTimeout(this.legacyServiceTimer);
        for (const off of this.disposeEvents)
            off();
        this.fileDelivery.dispose();
        this.broker.dispose();
        this.questions.dispose();
        this.merger.dispose();
        void this.router.disposeAll();
    }
    enqueue(channelId, msg) {
        const key = `${channelId}:${msg.chatId}`;
        // 宿主命令可能等待交互；停止和审批回答不能排在该命令后面造成死锁。
        const binding = this.router.lookup(channelId, msg.kind === 'group' ? 'group' : 'dm', msg.chatId);
        if (this.commandScopes.has(key) && (/^\/stop(?:\s|$)/i.test(msg.text.trim()) || (binding && (this.questions.has(binding.sessionId) || this.broker.has(binding.sessionId)) && !msg.text.trim().startsWith('/')))) {
            void this.handleInbound(channelId, msg);
            return;
        }
        const prev = this.queues.get(key) ?? Promise.resolve();
        const current = prev.catch(() => undefined).then(() => this.handleInbound(channelId, msg));
        this.queues.set(key, current);
        void current.finally(() => {
            if (this.queues.get(key) === current)
                this.queues.delete(key);
        });
    }
    userAllowed(channelId, userId) {
        if (!userId)
            return false;
        return this.extraAllow.get(channelId)?.has(userId) === true;
    }
    cancelSessionInteractions(sessionId, reason) {
        this.thinking.cancelSession(sessionId);
        this.progress.cancel(undefined, sessionId);
        this.deferred.release(sessionId);
        this.observedTurns.delete(sessionId);
        this.broker.cancel(sessionId);
        this.questionSelections.delete(sessionId);
        this.questions.cancel(sessionId, reason);
        this.sessionActors.delete(sessionId);
        this.interactionMessageIds.delete(sessionId);
        this.questionActors.delete(sessionId);
        this.questionDeliveries.delete(sessionId);
        this.questionPromptDelivered.delete(sessionId);
    }
    isAuthorized(channelId, channel, msg) {
        if (msg.userId && this.resolvePrivateAccess(channelId) === 'all')
            return true;
        const local = channel.authorizes?.(msg.userId ?? '');
        if (local === false)
            return false;
        if (local === true)
            return true;
        return this.userAllowed(channelId, msg.userId);
    }
    accessDecision(channelId, channel, msg, addressed = msg.addressed) {
        return decideAccess({
            userAllowed: msg.kind === 'group' ? this.userAllowed(channelId, msg.userId) : this.isAuthorized(channelId, channel, msg),
            kind: msg.kind === 'group' ? 'group' : 'dm',
            addressed,
            groupAccess: this.resolveGroupAccess(channelId),
        });
    }
    /** 归档集合来自宿主全局 archive 集；读不到注册表时按“未归档”处理，只告警一次。 */
    isArchivedSession(sessionId) {
        const state = archiveStateOf(this.ctx, sessionId);
        if (state === 'unknown' && !this.archivedUnknownWarned) {
            this.archivedUnknownWarned = true;
            this.log('[im-archive] 暂时读不到 workspaceRegistry.archivedSessionIds，归档判定按未归档放行');
        }
        return state === 'archived';
    }
    isActorAuthorized(channelId, channel, msg) {
        if (channel.authorizes?.(msg.userId ?? '') === false)
            return false;
        if (msg.kind === 'group') {
            const policy = this.resolveGroupAccess(channelId);
            if (policy === 'disabled')
                return false;
            if (policy === 'approved')
                return this.userAllowed(channelId, msg.userId);
            return true;
        }
        return this.isAuthorized(channelId, channel, msg);
    }
    async rejectUnauthorized(channelId, channel, msg) {
        this.log(`[${channelId}] 拒绝未授权用户 ${msg.userId || '(无 userId)'}`);
        const hint = withReplyLocale(this.ctx, () => this.onUnauthorized?.(channelId, msg) ?? replyText('未授权：请管理员在设置 → IM助理 中批准你的访问。'));
        if (msg.kind !== 'group') {
            await channel.send(msg.chatId, hint).catch(() => undefined);
        }
    }
    async handleInbound(channelId, msg) {
        const channel = this.channels.get(channelId);
        if (!channel)
            return;
        try {
            if (msg.messageId && this.seen.has(`${channelId}:${msg.messageId}`))
                return;
            if (msg.messageId)
                this.seen.add(`${channelId}:${msg.messageId}`);
            const decision = this.accessDecision(channelId, channel, msg);
            if (decision === 'ignore')
                return;
            if (decision === 'deny') {
                if (!msg.media?.length && await this.answerApproval(channelId, msg, this.approvalVerdict(msg.text)))
                    return;
                await this.rejectUnauthorized(channelId, channel, msg);
                return;
            }
            if (msg.userId)
                this.chatActors.set(`${channelId}:${msg.kind === 'group' ? 'group' : 'dm'}:${msg.chatId}`, msg.userId);
            if (!/^\/delivery(?:\s|$)/i.test(msg.text.trim()))
                void this.recoverDeliveries(channel, msg);
            let text = msg.text.trim();
            const kind = msg.kind === 'group' ? 'group' : 'dm';
            const binding = this.router.lookup(channelId, kind, msg.chatId);
            // 按钮回调自带卡片：卡片登记的是发起等待的那个会话，优先于当前聊天的绑定。
            // 通知路径的审批来自未绑定的会话，而这个聊天本身另有绑定（例如私聊绑了别的
            // 会话），拿绑定会话去校验会把点击判成「不属于当前操作」而作废。
            const tokenSession = msg.actionToken ? this.choices.sessionOf(msg.actionToken) : undefined;
            const selected = this.choices.resolve(channelId, msg, tokenSession ?? binding?.sessionId, !binding || (!this.questions.has(binding.sessionId) && !this.broker.has(binding.sessionId)));
            if (selected === '') {
                await this.deliver(channel, msg.chatId, withReplyLocale(this.ctx, () => replyText('选项已失效或不属于当前操作，请重新打开 /menu。')));
                return;
            }
            if (selected?.startsWith('#question:') && binding) {
                const current = this.questions.current(binding.sessionId);
                if (!current)
                    return;
                this.interactionMessageIds.set(binding.sessionId, msg.messageId);
                const index = Number(selected.slice('#question:'.length));
                const values = this.questionSelections.get(binding.sessionId) ?? new Set();
                if (values.has(index))
                    values.delete(index);
                else
                    values.add(index);
                this.questionSelections.set(binding.sessionId, values);
                await this.deliverQuestionInteraction(binding.sessionId, channel, msg.chatId, { question: current.question, index: current.index, total: current.total, options: { requiresMention: kind === 'group', selected: values } }, this.questions.signal(binding.sessionId));
                return;
            }
            if (selected !== undefined) {
                text = selected;
                msg = { ...msg, text, actionToken: undefined };
            }
            if (text.startsWith('/') && !msg.media?.length) {
                if (!canExecuteCommand(this.resolveCommandPermissions(channelId), kind, msg.userId)) {
                    await this.deliver(channel, msg.chatId, withReplyLocale(this.ctx, () => replyText('当前聊天未开启命令权限，可以继续正常对话。')));
                    return;
                }
                const command = text.split(/\s+/, 1)[0]?.toLowerCase();
                const mergeKey = `${channelId}:${kind}:${msg.chatId}`;
                if (command === '/stop') {
                    this.merger.cancel(mergeKey);
                    this.mergedMessages.delete(mergeKey);
                }
                else if (this.merger.has(mergeKey)) {
                    await this.deliver(channel, msg.chatId, withReplyLocale(this.ctx, () => replyText('上一条消息正在合并，尚未执行本次命令。等待提交后再发 {0}。', command || '/help')));
                    return;
                }
                if ((command === '/new' || command === '/clear')
                    && binding
                    && (this.questions.has(binding.sessionId) || this.broker.has(binding.sessionId))) {
                    await this.deliver(channel, msg.chatId, withReplyLocale(this.ctx, () => replyText('请先完成当前问题或审批，再执行 /{0}。', command.slice(1))));
                    return;
                }
                const reply = await this.handleCommand(channel, msg);
                this.router.touch(channel.id, kind, msg.chatId);
                if (reply)
                    await this.deliver(channel, msg.chatId, reply);
                return;
            }
            if (binding && this.questions.has(binding.sessionId)) {
                const questionActor = this.questionActors.has(binding.sessionId) ? this.questionActors.get(binding.sessionId) : this.sessionActors.get(binding.sessionId);
                let isAuthorizedActor = false;
                if (questionActor) {
                    isAuthorizedActor = (msg.userId === questionActor);
                }
                else {
                    const candidates = new Set();
                    const sessionActor = this.sessionActors.get(binding.sessionId);
                    if (sessionActor)
                        candidates.add(sessionActor);
                    if (kind === 'group') {
                        for (const entry of this.deferred.list(channel.id)) {
                            if (entry.sessionId === binding.sessionId && entry.message.kind === 'group' && entry.message.chatId === msg.chatId && entry.message.userId && !['sent', 'rejected', 'expired'].includes(entry.status)) {
                                candidates.add(entry.message.userId);
                            }
                        }
                    }
                    isAuthorizedActor = candidates.size === 0 || (!!msg.userId && candidates.has(msg.userId));
                }
                if (!isAuthorizedActor) {
                    await this.deliver(channel, msg.chatId, notice(this.ctx, '只有发起当前任务的用户可以回答这个问题。'));
                    return;
                }
                if (!text || (msg.media?.length ?? 0) > 0) {
                    await this.deliver(channel, msg.chatId, notice(this.ctx, '请用文字回答当前问题。'));
                    return;
                }
                if (this.questions.isReady(binding.sessionId))
                    this.interactionMessageIds.set(binding.sessionId, msg.messageId);
                const result = this.questions.answer(binding.sessionId, text);
                if (result.handled) {
                    this.questionSelections.delete(binding.sessionId);
                    if (result.waitingPresentation) {
                        await this.deliver(channel, msg.chatId, notice(this.ctx, '问题详情仍在发送，请稍后再回答。'));
                        return;
                    }
                    if (result.next) {
                        const nextQuestion = result.next;
                        const signal = this.questions.signal(binding.sessionId);
                        const delivery = await this.retryInteraction(channel, () => this.deliverQuestionInteraction(binding.sessionId, channel, msg.chatId, {
                            question: nextQuestion.question,
                            index: nextQuestion.index,
                            total: nextQuestion.total,
                            options: { requiresMention: kind === 'group' },
                        }, signal));
                        if (delivery.status === 'aborted') {
                            this.questions.cancel(binding.sessionId, signal?.reason ?? new DOMException('Aborted', 'AbortError'));
                        }
                        else if (delivery.status === 'failed') {
                            this.questions.cancel(binding.sessionId, new Error('下一个交互问题发送失败'));
                        }
                        else
                            this.questions.activate(binding.sessionId);
                    }
                    return;
                }
            }
            if (!msg.media?.length && await this.answerApproval(channelId, msg, this.approvalVerdict(text), tokenSession))
                return;
            if (binding && this.broker.has(binding.sessionId) && !msg.media?.length) {
                await this.deliver(channel, msg.chatId, notice(this.ctx, '还有未完成的审批，请回复批准或拒绝，或点按钮。'));
                return;
            }
            // 断开接入（/disconnect）：普通消息一律不提交给 DSH，也不回复——用户已明确表态先别理。
            // 命令仍然放行，/new 或选择会话会在 bind/create 时清掉这个状态。
            if (this.router.isDisconnected(channelId, kind, msg.chatId)) {
                this.log(`[${channelId}] 聊天 ${msg.chatId} 已断开接入，忽略入站消息（/new 或选择会话后恢复）`);
                return;
            }
            if (msg.media && msg.media.length > 0) {
                await this.inject(channel, msg);
                return;
            }
            if (!text)
                return;
            if (channel.skipMerge) {
                await this.inject(channel, { ...msg, text });
                return;
            }
            const mergeKey = `${channelId}:${msg.kind === 'group' ? 'group' : 'dm'}:${msg.chatId}`;
            if (msg.kind === 'group' && this.merger.has(mergeKey)) {
                const pendingSources = this.mergedMessages.get(mergeKey);
                const pendingUserId = pendingSources?.[pendingSources.length - 1]?.userId?.trim() || '';
                const currentUserId = msg.userId?.trim() || '';
                if (pendingUserId !== currentUserId) {
                    const flushedText = this.merger.flush(mergeKey);
                    const prevSources = this.takeMergedMessages(mergeKey, { chatId: msg.chatId, kind: 'group', text: flushedText ?? '' });
                    if (flushedText) {
                        const flushedMsg = this.composeMergedMessage({ chatId: msg.chatId, kind: 'group', text: flushedText }, prevSources);
                        await this.injectMergedSafely(channel, flushedMsg, prevSources);
                    }
                }
            }
            this.mergedMessages.set(mergeKey, [...(this.mergedMessages.get(mergeKey) ?? []), msg]);
            const merged = this.merger.ingest(mergeKey, text);
            if (merged.kind === 'flushed' && merged.text) {
                const sources = this.takeMergedMessages(mergeKey, msg);
                const groupContext = mergeGroupContexts(sources);
                await this.inject(channel, { ...msg, text: merged.text, ...(groupContext ? { groupContext } : {}) }, sources);
            }
        }
        catch (error) {
            this.log(`[${channelId}] 处理失败: ${error instanceof Error ? error.message : String(error)}`);
            await channel.send(msg.chatId, error instanceof FileInputError ? error.message : msg.media?.some(media => media.kind === 'file') ? withReplyLocale(this.ctx, () => replyText('文件输入失败，整条消息未提交。请检查文件大小和格式后重新发送，或在网页 Chat 上传。')) : msg.media?.some(media => media.kind === 'image') ? withReplyLocale(this.ctx, () => imageInputFailure(error)) : notice(this.ctx, '消息处理失败，请查看本机日志。')).catch(() => undefined);
        }
    }
    validDelivery(entry) {
        const channel = this.channels.get(entry.channelId);
        if (this.disposed || !channel)
            return false;
        const binding = this.router.lookup(entry.channelId, entry.message.kind ?? 'dm', entry.message.chatId);
        return binding?.sessionId === entry.sessionId && (entry.turn === undefined || !this.progress.hasNewerTurn(entry.sessionId, entry.turn))
            && this.accessDecision(entry.channelId, channel, entry.message, true) === 'allow';
    }
    async recoverDelivery(entry, fresh = false, explicit = false) {
        return this.deferred.recover(entry.id, async (current) => {
            const signal = AbortSignal.any([this.recoveryScope.signal, AbortSignal.timeout(30_000)]);
            const result = await readDeliveryHistory(this.ctx, current.sessionId, current.id, signal, this.channels.get(current.channelId)?.skipInterimText);
            if (!result)
                return undefined;
            return withReplyLocale(this.ctx, () => ({ turn: result.turn, text: [result.text ? replyText('补发此前任务的结果（不会重新执行任务）：') : '', result.text,
                    result.kind === 'completed' ? replyText('此前任务已完成。文件请在原会话查看。') : result.kind === 'error' ? replyText('此前任务失败，已生成的内容保留。') : replyText('此前任务已停止，已生成的内容保留。')].filter(Boolean).join('\n\n') }));
        }, current => this.validDelivery(current), async (current, text) => {
            const channel = this.channels.get(current.channelId);
            if (!channel || (!fresh && !channel.canDeliverDeferred?.()))
                throw new DeliveryUnavailable();
            await channel.send(current.message.chatId, text);
        }, text => splitText(text, Math.max(1, (this.channels.get(entry.channelId)?.maxMessageLength ?? 2000) - 32)), explicit);
    }
    async recoverDeliveries(channel, message) {
        if (this.recovering || this.disposed)
            return;
        this.recovering = true;
        try {
            const pending = this.deferred.list(channel?.id, message).filter(entry => ['waiting', 'ready'].includes(entry.status));
            const start = message ? 0 : this.recoveryCursor % Math.max(1, pending.length);
            const batch = [...pending.slice(start), ...pending.slice(0, start)].slice(0, 20);
            this.recoveryCursor = start + batch.length;
            for (const entry of batch) {
                if (this.disposed)
                    break;
                try {
                    await this.recoverDelivery(entry, !!message);
                }
                catch (error) {
                    this.log(`[im-delivery] 单条记录暂时无法恢复: ${error instanceof Error ? error.name : 'Error'}`);
                }
            }
        }
        catch (error) {
            this.log(`[im-delivery] 补发检查失败: ${error instanceof Error ? error.name : 'Error'}`);
        }
        finally {
            this.recovering = false;
        }
    }
    async deliveryCommand(channel, message) {
        return withReplyLocale(this.ctx, async () => {
            const args = message.text.trim().split(/\s+/).slice(1);
            const entries = this.deferred.list(channel.id, message);
            if (args.length) {
                const entry = entries.find(item => item.id === args[1]);
                if (args.length !== 2 || args[0] !== 'retry' || !entry)
                    return replyText('用法：/delivery；补发指定结果：/delivery retry 记录ID。记录仅属于当前聊天和发起人。');
                if (!this.validDelivery(entry))
                    return replyText('无法补发：请先恢复原会话绑定及访问权限。不会发送到其他会话。');
                const result = await this.recoverDelivery(entry, true, true);
                if (result)
                    return replyText('暂未找到可补发的结果，本次未发送，自动补发状态未改变。可稍后重试，或在网页查看原会话。');
            }
            const current = this.deferred.list(channel.id, message).slice(-10).reverse();
            if (!current.length)
                return replyText('没有近期交付记录。直接发送消息开始任务；查看最近记录：/history。');
            const states = {
                rejected: replyText('未提交任务，不需要补发'), waiting: replyText('等待原任务结果'), ready: replyText('等待渠道可发送'), sending: replyText('正在补发'), sent: replyText('已发送'),
                unknown: replyText('送达未知，自动补发已暂停'), blocked: replyText('绑定或权限已变化，补发已暂停'), expired: replyText('已过期，请在网页查看原会话'),
            };
            return [replyText('最近交付记录（最多 10 条，保留 7 天）：'), ...current.map(entry => `${entry.id} — ${states[entry.status]}`), '',
                replyText('补发：/delivery retry 记录ID。送达未知的结果可能重复；只补发文字，不重新执行任务，文件请在网页查看。')].join('\n');
        });
    }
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
    notifyCommand(channel, message) {
        return withReplyLocale(this.ctx, () => {
            const control = this.notifyControl;
            const status = control?.status(channel.id);
            if (!control || !status?.supported)
                return replyText('当前账号不支持非 IM 会话推送。');
            const runtime = this.notifier?.status();
            const usage = replyText('用法：/notify 查看；/notify all 全部开/关；/notify 短id 只监听该会话；/notify on|off [subagent] 当前会话；/notify subagent 或 短id subagent 子 Agent 开关；/notify here 设推送目标；/notify reset 恢复默认。');
            const parts = message.text.trim().split(/\s+/).slice(1);
            const action = (parts[0] ?? '').toLowerCase();
            const extra = (parts[1] ?? '').toLowerCase();
            const third = (parts[2] ?? '').toLowerCase();
            // 只有 `<范围> subagent on|off` 才允许第三个词；其余一律当用法错误。
            if (parts.length > 3 || (third && (extra !== 'subagent' || (third !== 'on' && third !== 'off'))))
                return usage;
            const explicit = third === '' ? undefined : third === 'on';
            if (!action) {
                const target = status.target
                    ? `${status.target.kind === 'group' ? replyText('群聊') : replyText('单聊')} ${status.target.chatId}`
                    : replyText('未设置');
                const muted = status.sessions.filter(item => item.enabled === false).length;
                const listening = status.defaultListening
                    ? (muted > 0 ? replyText('已开启（{0} 个会话单独关闭）', muted) : replyText('已开启（全部会话）'))
                    : status.watching > 0 ? replyText('已开启（白名单 {0} 个）', status.watching) : replyText('已关闭');
                const lines = [
                    replyText('监听：{0}', listening),
                    replyText('推送目标：{0}', target),
                    replyText('子 Agent：{0}', status.includeSubagent ? replyText('全局已监听') : replyText('全局不监听')),
                ];
                const current = this.router.lookup(channel.id, message.kind ?? 'dm', message.chatId);
                if (current) {
                    const own = status.sessions.find(item => item.sessionId === current.sessionId);
                    const state = own?.enabled === true ? replyText('已单独开启')
                        : own?.enabled === false ? replyText('已单独关闭') : replyText('跟随全局');
                    lines.push(replyText('本会话：{0}', state));
                    if (own?.subagent !== undefined) {
                        lines.push(replyText('本会话子 Agent：{0}', own.subagent ? replyText('已开启') : replyText('已关闭')));
                    }
                }
                if (status.sessions.length > 0) {
                    lines.push(replyText('监听名单：'));
                    for (const item of status.sessions) {
                        const flags = [
                            item.enabled === false ? replyText('已关闭') : '',
                            item.subagent === false ? replyText('子 Agent 关') : '',
                        ].filter(Boolean);
                        const title = item.title ? ` ${item.title.replace(/\s+/g, ' ').trim()}` : '';
                        lines.push(`· ${shortSessionId(item.sessionId)}${title}${flags.length > 0 ? `（${flags.join('、')}）` : ''}`);
                    }
                }
                if (runtime?.mode)
                    lines.push(replyText('最近投递：{0}', runtime.mode === 'active' ? replyText('主动推送') : replyText('被动回复')));
                if (runtime?.failure)
                    lines.push(replyText('最近失败：{0}', runtime.failure.reason));
                return [...lines, '', usage].join('\n');
            }
            const fail = (error) => replyText('操作失败：{0}', error ?? replyText('请查看本机日志。'));
            const titleOf = (sessionId) => {
                const record = this.store.findSession(sessionId);
                return record?.title?.trim() || undefined;
            };
            const label = (sessionId, title) => title ? `${title}（${shortSessionId(sessionId)}）` : shortSessionId(sessionId);
            if (action === 'here') {
                if (extra)
                    return usage;
                // 设了目标就顺手打开默认监听：否则「目标已设置」却什么都不推。
                const result = control.set(channel.id, { chatId: message.chatId, kind: message.kind === 'group' ? 'group' : 'dm', enabled: true, defaultListening: true });
                if (!result.ok)
                    return fail(result.error);
                return replyText('已把当前聊天设为非 IM 会话的推送目标。');
            }
            if (action === 'reset') {
                if (extra)
                    return usage;
                const result = control.set(channel.id, { reset: true });
                if (!result.ok)
                    return fail(result.error);
                return replyText('已恢复默认推送目标与监听范围。');
            }
            if (action === 'all' && extra !== 'subagent') {
                if (extra)
                    return usage;
                const result = control.toggleAll(channel.id);
                if (!result.ok)
                    return fail(result.error);
                return result.listening
                    ? replyText('已监听全部会话：所有非 IM 会话的完成、失败与等待都会推到这里。')
                    : replyText('已停止监听全部会话：之后不再推送；用 /notify 短id 可以只开一个。');
            }
            if (action === 'subagent' || (action === 'all' && extra === 'subagent')) {
                // `/notify subagent on|off` 与 `/notify subagent`（切换）两种写法都认。
                if (action === 'subagent' && extra && extra !== 'on' && extra !== 'off')
                    return usage;
                const want = action === 'subagent'
                    ? (extra === '' ? !status.includeSubagent : extra === 'on')
                    : (explicit ?? !status.includeSubagent);
                const result = control.set(channel.id, { subagent: want });
                if (!result.ok)
                    return fail(result.error);
                return want
                    ? replyText('已监听子 Agent：全局开关已打开；某个会话不想听，可用 /notify 短id subagent 单独关掉。')
                    : replyText('已停止监听子 Agent：全局开关已关闭。');
            }
            const current = this.router.lookup(channel.id, message.kind ?? 'dm', message.chatId);
            if (action === 'on' || action === 'off') {
                const want = action === 'on';
                if (!current)
                    return replyText('这条聊天还没有接入会话；用 /notify 短id 指定会话，或 /notify all 监听全部。');
                const title = titleOf(current.sessionId);
                if (extra === 'subagent') {
                    const result = control.setSession(channel.id, current.sessionId, { subagent: want }, title ? { title } : {});
                    if (!result.ok)
                        return fail(result.error);
                    return want
                        ? replyText('已开启当前会话的子 Agent 监听：还需要全局子 Agent 开关开着才会推。')
                        : replyText('已关闭当前会话的子 Agent 监听：它的子任务不再推送。');
                }
                if (extra)
                    return usage;
                const result = control.setSession(channel.id, current.sessionId, { enabled: want }, title ? { title } : {});
                if (!result.ok)
                    return fail(result.error);
                return want
                    ? replyText('已监听当前会话（{0}）：它的完成、失败与等待也会推到这里。', label(current.sessionId, title))
                    : replyText('已停止监听当前会话（{0}）。', label(current.sessionId, title));
            }
            if (extra && extra !== 'subagent')
                return usage;
            const query = parts[0];
            // 短 id 先问 notifier 的已知会话，再退回状态页里列出的名单——名单里的短 id 必须能用。
            const known = this.notifier?.resolveSession(query);
            const exact = known ? [] : status.sessions.filter(item => shortSessionId(item.sessionId) === query);
            const tail = known || exact.length > 0 ? [] : status.sessions.filter(item => item.sessionId.endsWith(query));
            const listed = exact.length === 1 ? exact[0] : tail.length === 1 ? tail[0] : undefined;
            const resolved = known ?? (listed ? { id: listed.sessionId, ...(listed.title ? { title: listed.title } : {}) } : undefined);
            const sessionId = resolved?.id ?? (query.length >= 12 ? query : undefined);
            if (!sessionId)
                return replyText('没有找到会话 {0}；用 /notify 查看已监听名单，或改用 all / on / off。', parts[0]);
            const title = resolved?.title ?? titleOf(sessionId);
            if (extra === 'subagent') {
                const own = status.sessions.find(item => item.sessionId === sessionId)?.subagent;
                const want = explicit ?? own === false;
                const result = control.setSession(channel.id, sessionId, { subagent: want }, title ? { title } : {});
                if (!result.ok)
                    return fail(result.error);
                return want
                    ? replyText('已开启该会话的子 Agent 监听（{0}）：还需要全局子 Agent 开关开着才会推。', label(sessionId, title))
                    : replyText('已关闭该会话的子 Agent 监听（{0}）：它的子任务不再推送。', label(sessionId, title));
            }
            const result = control.setSession(channel.id, sessionId, { enabled: true }, { ...(title ? { title } : {}), exclusive: true });
            if (!result.ok)
                return fail(result.error);
            return replyText('已只监听该会话（{0}）：全局监听已关闭，其余未单独开启的会话不再推送。', label(sessionId, title));
        });
    }
    /**
     * `/detail`：按会话切换通知的详细程度。
     *
     * 与 tlnotify 的 `detail` / `detail off` 同一语义，只是没有按钮——入口是命令。
     * 不传会话时优先用当前聊天绑定的会话；网页会话则用通知里的短 id。
     */
    detailCommand(channel, message) {
        return withReplyLocale(this.ctx, () => {
            const notifier = this.notifier;
            if (!notifier)
                return replyText('当前账号没有接入非 IM 会话推送，详细模式不可用。');
            const usage = replyText('用法：/detail 查看状态；/detail on [短id] 升级；/detail off [短id] 恢复精简；/brief 等同于 /detail off。');
            const text = message.text.trim();
            const brief = /^\/brief(?:\s|$)/i.test(text);
            const parts = text.split(/\s+/).slice(1);
            const head = (parts[0] ?? '').toLowerCase();
            if (!brief && (!head || head === '?' || head === 'status')) {
                const lines = [replyText('账号默认：{0}', notifier.detailDefault ? replyText('详细') : replyText('精简'))];
                const details = notifier.listDetailed();
                if (details.length === 0)
                    lines.push(replyText('当前没有会话处于详细模式。'));
                else {
                    lines.push(replyText('详细模式的会话：'));
                    for (const item of details)
                        lines.push(`· ${shortSessionId(item.id)}${item.title ? ` ${item.title}` : ''}`);
                }
                return [...lines, '', usage].join('\n');
            }
            const on = brief || head === 'off' || head === 'brief' ? false : head === 'on' ? true : undefined;
            // `/detail <短id>` 直接当作升级；`/detail on <短id>` 才把第二个词当 id。
            const query = on === undefined || brief ? parts[0] ?? '' : parts[1] ?? '';
            if (on === false && notifier.detailDefault) {
                return replyText('账号默认已按详细渲染；单会话恢复精简不会改变这一点。');
            }
            if (!query) {
                // 已接续的会话，回复本来就是完整的；对它开详细模式没有任何可见效果。
                const bound = this.router.lookup(channel.id, message.kind ?? 'dm', message.chatId);
                if (bound)
                    return replyText('这条聊天已接续会话，回复本来就是完整的；详细模式只作用于网页会话，请用 /detail on 短id 指定。');
            }
            let target = query ? notifier.resolveSession(query) : undefined;
            // 完整 id 不必先见过：用户可能是从网页复制的。
            if (!target && query.length >= 12)
                target = { id: query };
            if (!target) {
                return query
                    ? replyText('没有找到会话 {0}。发送 /detail 查看可用会话。', query)
                    : replyText('这条聊天还没有接续会话；请用 /detail on 短id 指定网页会话。');
            }
            const wantDetailed = on ?? true;
            const changed = notifier.setDetail(target.id, wantDetailed);
            const label = target.title ? `${target.title}（${shortSessionId(target.id)}）` : shortSessionId(target.id);
            if (!changed) {
                return wantDetailed ? replyText('会话 {0} 已经是详细模式。', label) : replyText('会话 {0} 已经是精简模式。', label);
            }
            return wantDetailed
                ? replyText('已把会话 {0} 升级为详细模式：之后的通知会带上你的提问、最近几轮和工具明细。', label)
                : replyText('已把会话 {0} 恢复精简。', label);
        });
    }
    async handleCommand(channel, msg) {
        const key = `${channel.id}:${msg.chatId}`;
        if (/^\/stop(?:\s|$)/i.test(msg.text.trim()))
            this.commandScopes.get(key)?.abort();
        const scope = new AbortController();
        this.commandScopes.set(key, scope);
        try {
            if (/^\/delivery(?:\s|$)/i.test(msg.text.trim()))
                return await this.deliveryCommand(channel, msg);
            if (/^\/notify(?:\s|$)/i.test(msg.text.trim()))
                return this.notifyCommand(channel, msg);
            // 详细模式与 tlnotify 的 detail / detail off 同一个语义，入口换成显式命令。
            if (/^\/(?:detail|brief)(?:\s|$)/i.test(msg.text.trim()))
                return this.detailCommand(channel, msg);
            return await this.chatCommands.execute(channel, msg, scope.signal);
        }
        catch (error) {
            this.log(`[${channel.id}] 命令失败: ${error instanceof Error ? error.message : String(error)}`);
            return withReplyLocale(this.ctx, () => scope.signal.aborted ? replyText('命令已取消。查看当前状态：/status') : replyText('命令执行失败：{0}\n\n查看用法：/help；确认当前会话：/status', error instanceof Error ? error.message : replyText('请查看本机日志。')));
        }
        finally {
            if (this.commandScopes.get(key) === scope)
                this.commandScopes.delete(key);
        }
    }
    takeMergedMessages(key, fallback) {
        const messages = this.mergedMessages.get(key) ?? [fallback];
        this.mergedMessages.delete(key);
        return messages;
    }
    composeMergedMessage(fallback, sources) {
        const latest = sources[sources.length - 1];
        const groupContext = mergeGroupContexts(sources) ?? fallback.groupContext;
        return {
            ...fallback,
            userId: latest?.userId ?? fallback.userId,
            username: latest?.username ?? fallback.username,
            addressed: latest?.addressed ?? fallback.addressed,
            messageId: latest?.messageId ?? fallback.messageId,
            platformMessageId: latest?.platformMessageId ?? fallback.platformMessageId,
            ...(groupContext ? { groupContext } : {}),
        };
    }
    /** 合并投递失败时就地记日志并通知用户，避免拖垮定时器或吞掉后续新发言人消息。 */
    async injectMergedSafely(channel, merged, sources) {
        await this.inject(channel, merged, sources).catch((error) => {
            const detail = error instanceof Error ? error.message : String(error);
            this.log(`[${channel.id}] 合并投递失败: ${detail}`);
            channel.send(merged.chatId, notice(this.ctx, '消息处理失败，请查看本机日志。')).catch(() => undefined);
        });
    }
    /**
     * 距上一条消息超过阈值时换会话：隔了很久回来，通常不是同一件事。
     *
     * 旧会话仍在运行时不换，避免把长任务的补充指令切进新上下文；换完在聊天里说明一次，
     * 旧会话仍可用 `/sessions` 找回。
     */
    async rotateIdleSession(channel, kind, msg, title, limitMs) {
        const previous = this.router.lookup(channel.id, kind, msg.chatId);
        if (!previous || this.router.idleMs(channel.id, kind, msg.chatId) <= limitMs)
            return;
        if (await this.sessionRunning(previous.sessionId))
            return;
        const rotated = await this.router.rotateIfIdle(channel.id, kind, msg.chatId, title, limitMs);
        if (!rotated)
            return;
        this.log(`[${channel.id}] 空闲超过 ${formatIdleLimit(limitMs)}，已开启新会话`);
        await this.deliver(channel, msg.chatId, replyText('距上一条消息已超过 {0}，已开启新会话；旧会话可用 /sessions 找回。', formatIdleLimit(limitMs)));
    }
    /** 会话是否仍在运行；查不到状态时按运行中处理，宁可延续上下文也不切断任务。 */
    async sessionRunning(sessionId) {
        try {
            const controller = this.ctx.get('sessionController');
            const rows = await controller?.list?.({});
            if (!rows?.items)
                return true;
            const row = rows.items.find(item => item.sessionId === sessionId);
            return row ? row.running !== false : false;
        }
        catch (error) {
            this.log(`[router] 无法确认 ${sessionId} 是否在运行，保留原会话: ${error instanceof Error ? error.message : String(error)}`);
            return true;
        }
    }
    async inject(channel, msg, sources = [msg]) {
        if (this.disposed || this.channels.get(channel.id) !== channel)
            return;
        if (sources.some(source => source.kind === 'group' && this.accessDecision(channel.id, channel, source, true) !== 'allow'))
            return;
        let scope = this.inputScopes.get(channel.id);
        if (!scope)
            this.inputScopes.set(channel.id, scope = new AbortController());
        const { signal } = scope;
        // 账号级发送方式：steer 作为补充指令进入下一步边界，不再显示「排队中」。
        const sendMode = this.resolveConfig(channel.id).sendMode === 'steer' ? 'steer' : 'queue';
        const items = sources.map(source => new MessageProgress(channel, source, this.ctx, this.log, sendMode === 'steer' ? 'processing' : 'queued'));
        let accepted = false;
        let submitted = false;
        let requestId;
        let reject = () => { for (const item of items)
            item.finish('error'); };
        try {
            const kind = msg.kind === 'group' ? 'group' : 'dm';
            const initialTitle = initialSessionTitle(msg.text) || initialSessionTitle(msg.media?.find(item => item.name)?.name || '');
            const fallbackTitle = kind === 'dm' ? (msg.username || msg.chatId) : msg.chatId;
            const title = initialTitle || fallbackTitle;
            const idleLimitMs = Math.max(0, (this.resolveConfig(channel.id).sessionIdleMinutes ?? 0) * 60_000);
            if (idleLimitMs > 0 && !signal.aborted)
                await this.rotateIdleSession(channel, kind, msg, title, idleLimitMs);
            // 已归档（含被 rewind 替代）的会话再提交只会换到一个没有正文的 blocked 回合，这里先给出可操作提示。
            const bound = this.router.lookup(channel.id, kind, msg.chatId);
            if (bound && this.isArchivedSession(bound.sessionId)) {
                this.log(`[${channel.id}] 会话 ${bound.sessionId} 已归档，未提交消息`);
                await this.deliver(channel, msg.chatId, notice(this.ctx, '当前会话已归档或被回退替代，消息没有提交。请发送 /sessions 选择其他会话，或发送 /new 开始新会话；也可以在网页恢复该会话后重试。'));
                return;
            }
            const binding = await this.router.getOrCreate(channel.id, kind, msg.chatId, title);
            this.router.touch(channel.id, kind, msg.chatId);
            if (initialTitle)
                this.router.setTitle(binding.sessionId, initialTitle, 'message');
            const content = [];
            const groupContext = kind === 'group' ? (mergeGroupContexts(sources) ?? msg.groupContext) : undefined;
            const promptText = prependGroupContext(msg.text, groupContext, (msg.media?.length ?? 0) > 0);
            if (promptText)
                content.push({ type: 'text', text: promptText });
            for (const media of msg.media ?? []) {
                if (media.kind === 'image')
                    content.push(await imagePromptPart(media));
                else if (media.kind === 'voice-text' && media.text)
                    content.push({ type: 'text', text: `[语音] ${media.text}` });
                else if (media.kind !== 'file' && media.path)
                    content.push({ type: 'text', text: `[附件 ${media.name ?? media.kind}] ${media.path}` });
            }
            const files = msg.media?.filter(media => media.kind === 'file') ?? [];
            if (files.length)
                content.push(...await withReplyLocale(this.ctx, () => filePromptParts(this.ctx, binding.sessionId, files, signal)));
            if (signal.aborted || content.length === 0)
                return;
            if (msg.userId)
                this.sessionActors.set(binding.sessionId, msg.userId);
            this.interactionMessageIds.set(binding.sessionId, msg.messageId);
            this.streams.reset(`${channel.id}:${msg.chatId}`);
            if (signal.aborted)
                return;
            requestId = crypto.randomUUID();
            this.deferred.begin(requestId, binding.sessionId, channel.id, { ...msg, userId: msg.userId ?? sources[0]?.userId });
            reject = this.progress.begin(binding.sessionId, requestId, items);
            if (content.some(part => part.type === 'image' || part.type === 'file')) {
                // Use Chat's public admission entry: session-local model selection, shared
                // model-switch serialization, and durable attachment validation/storage.
                // Optional lookup preserves text-only operation on older Hosts. Keep
                // strict lookup so a pending or unloading provider is never invoked.
                const controller = this.ctx.get('sessionController');
                if (!controller?.prompt)
                    throw new ImageInputError('当前 Host 不支持 Chat 图片输入，请升级 DeepSeek Harness。');
                submitted = true;
                await controller.prompt({ requestId, sessionId: binding.sessionId, mode: sendMode, content }, signal);
            }
            else {
                submitted = true;
                this.router.followup(binding, {
                    id: requestId,
                    role: 'user',
                    content,
                    source: { kind: 'user', rpcId: requestId },
                }, sendMode);
            }
            accepted = true;
            this.log(`[${channel.id}] 已注入 ${binding.sessionId}`);
        }
        catch (error) {
            try {
                if (requestId)
                    this.deferred.reject(requestId, !submitted);
            }
            catch {
                this.log('[im-delivery] 注入失败记录落盘失败，已暂停本进程恢复');
            }
            try {
                reject();
            }
            catch {
                this.log('[im-progress] 注入失败后的进度清理失败');
            }
            throw error;
        }
        finally {
            if (!accepted)
                for (const item of items)
                    item.finish('cancelled');
        }
    }
    cancelInputs(channelId) {
        this.thinking.cancelChannel(channelId);
        if (!this.disposed)
            this.deferred.block(channelId);
        this.choices.clear(channelId);
        this.progress.cancel(channelId);
        for (const key of this.mergedMessages.keys())
            if (key.startsWith(channelId + ':')) {
                this.mergedMessages.delete(key);
                this.merger.cancel(key);
            }
        for (const [key, scope] of this.commandScopes)
            if (key.startsWith(channelId + ':'))
                scope.abort();
        this.inputScopes.get(channelId)?.abort();
        this.inputScopes.delete(channelId);
    }
    /** 该聊天是否已用 `/disconnect` 暂停响应（管理 API 给侧栏图标用）。 */
    isChatDisconnected(channelId, kind, chatId) {
        return this.router.isDisconnected(channelId, kind, chatId);
    }
    /** 侧栏右键 / 命令用：开/关某个聊天的响应（等同 `/respond on|off`）。 */
    setChatResponding(channelId, kind, chatId, responding) {
        return responding
            ? this.router.resumeChat(channelId, kind, chatId)
            : this.router.disconnectChat(channelId, kind, chatId);
    }
    /** 子 Agent 是否也推：与 `observe` 里的过滤同一套判定，等待类通知也照它。 */
    watchSubagent(parentSessionId) {
        const value = this.notifyIncludeSubagent;
        return (typeof value === 'function' ? value(parentSessionId) : value) === true;
    }
    /** 子 Agent 的父会话 id：宿主把它放在 session.header.parentSession 上。 */
    parentSessionOf(req) {
        const header = req.agent?.session?.header;
        return typeof header?.parentSession === 'string' && header.parentSession ? header.parentSession : undefined;
    }
    /** 请求是否来自子 Agent 的会话。 */
    isSubagentRequest(req) {
        return req.agent?.session?.origin === 'subagent';
    }
    /** 宿主会话对象上可能带标题；拿不到就让通知退回会话短 ID。 */
    sessionTitleOf(agent) {
        const title = agent?.session?.title;
        return typeof title === 'string' && title.trim() ? title.trim() : undefined;
    }
    approvalVerdict(text) {
        const match = (val) => {
            if (['批准', '同意', 'yes', 'y', 'allow'].includes(val))
                return true;
            if (['拒绝', '不同意', 'no', 'n', 'reject', 'deny'].includes(val))
                return false;
            return undefined;
        };
        const direct = match(text.trim().toLowerCase());
        if (direct !== undefined)
            return direct;
        // 防御性剥离可能的 mention 占位符、@ 前缀及伴随标点（如 "@_user_1 批准"、"@bot 批准"、"<@123> 同意"、"@bot: yes"）
        const stripped = text
            .replace(/<@!?\S+?>/g, '')
            .replace(/@\S+\s+/g, '')
            .replace(/@([a-zA-Z0-9_.-]+|所有人|全体成员|机器人)/gi, '')
            .replace(/^[：:,，\s]+/, '')
            .replace(/[ \t]+/g, ' ')
            .trim()
            .toLowerCase();
        return match(stripped);
    }
    /**
     * @param tokenSession 按钮卡片登记的会话：通知路径上的审批没有绑定，只能按它结算。
     */
    async answerApproval(channelId, msg, allow, tokenSession) {
        if (allow === undefined || msg.media?.length)
            return false;
        const binding = this.router.lookup(channelId, msg.kind === 'group' ? 'group' : 'dm', msg.chatId);
        const sessionId = tokenSession ?? binding?.sessionId;
        if (!sessionId)
            return false;
        if (!this.broker.has(sessionId))
            return false;
        // 非绑定会话（通知路径）只在私聊里认：群聊拿不到点击者，不能人人可批。
        const remote = sessionId !== binding?.sessionId;
        if (remote && msg.kind === 'group')
            return false;
        // 群聊里只让发起当前任务的人批准，其他成员即使能发言也不能替其决定。
        if (!remote && msg.kind === 'group') {
            const actor = this.sessionActors.get(sessionId);
            if (actor && msg.userId && msg.userId !== actor) {
                await this.channels.get(channelId)?.send(msg.chatId, notice(this.ctx, '只有发起当前任务的用户可以批准或拒绝。')).catch(() => undefined);
                return true;
            }
        }
        if (!this.broker.isReady(sessionId)) {
            await this.channels.get(channelId)?.send(msg.chatId, notice(this.ctx, '审批详情仍在发送，请稍后再回复。')).catch(() => undefined);
            return true;
        }
        if (!remote)
            this.interactionMessageIds.set(sessionId, msg.messageId);
        const ok = this.broker.answer(sessionId, allow);
        if (ok) {
            if (msg.userId && !this.sessionActors.has(sessionId)) {
                this.sessionActors.set(sessionId, msg.userId);
            }
            await this.channels.get(channelId)?.send(msg.chatId, withReplyLocale(this.ctx, () => allow ? replyText('已批准。') : replyText('已拒绝。')));
        }
        return ok;
    }
    /**
     * 把一张按钮卡片推到通知目标上（非 IM 会话的等待类请求）。
     *
     * 只在**私聊**里挂：群聊拿不到点击者身份，按钮一挂上等于人人可批。
     * 返回 false 时调用方退回纯文字提醒。
     */
    async pushNotifyChoices(resolve, sessionId, text, choices, valid) {
        const resolved = resolve();
        const channel = resolved?.channel;
        if (!resolved || !channel?.sendChoices || resolved.target.kind !== 'dm')
            return false;
        // 私聊的 chatId 就是对方 openId：卡片与点击用同一个身份，回调才对得上。
        const msg = { chatId: resolved.target.chatId, userId: resolved.target.chatId, kind: 'dm', text: '' };
        try {
            const result = await withReplyLocale(this.ctx, () => this.choices.show(channel, msg, text, choices, sessionId, valid, replyText('点击下方按钮即可处理，无需回复文字。'), false));
            return result === '';
        }
        catch (error) {
            this.log(`[notify] ${sessionId} 的按钮通知发送失败: ${error instanceof Error ? error.message : String(error)}`);
            return false;
        }
    }
    async onApproval(req, next) {
        const id = String(req.agent?.session?.id ?? req.agent?.id ?? req.session?.id ?? '');
        const resume = this.progress.waiting(id, true);
        try {
            return await this.handleApproval(req, next);
        }
        finally {
            resume();
        }
    }
    async handleApproval(req, next) {
        const currentContract = req.agent !== undefined;
        const rawSessionId = req.agent?.session?.id ?? req.agent?.id ?? req.session?.id;
        const sessionId = rawSessionId ? String(rawSessionId) : '';
        // 非 IM 会话：fork 的桥接——通知挂按钮、原生提示并行，谁先答算谁（见 bridgeRemoteApproval）。
        if (!sessionId || !this.router.bindingForSession(sessionId)) {
            return await this.bridgeRemoteApproval(req, sessionId, next, currentContract);
        }
        // IM 绑定会话：与上游同一语义——提示只在 IM 里出，投递不出去就拒绝，
        // 不再把宿主的原生提示放出来并行（上游 v1.0.19 起有整套交付守护测试盯着这条）。
        const refused = currentContract ? 'rejected' : { behavior: 'reject' };
        const cancelled = currentContract ? 'cancelled' : { behavior: 'reject' };
        if (req.signal?.aborted)
            return cancelled;
        return await this.runInteraction(sessionId, async () => {
            if (this.disposed || req.signal?.aborted)
                return cancelled;
            const binding = this.router.bindingForSession(sessionId);
            const channel = binding ? this.channels.get(binding.channelId) : undefined;
            if (!binding || !channel)
                return refused;
            // 只记录真实发言人；不能拿 chatId 冒充用户，否则群聊会把发起者判成外人。
            const recovered = !this.sessionActors.has(sessionId) && req.agent?.session
                ? this.recoverQuestionActor(sessionId, req.agent.session).actor
                : undefined;
            const knownActor = this.sessionActors.get(sessionId)
                ?? this.chatActors.get(`${binding.channelId}:${binding.kind}:${binding.chatId}`)
                ?? recovered
                ?? (binding.kind === 'dm' ? binding.chatId : undefined);
            if (knownActor)
                this.sessionActors.set(sessionId, knownActor);
            const prompt = await withReplyLocale(this.ctx, () => this.approvalPrompt(req));
            const wait = this.broker.wait(sessionId, APPROVAL_WAIT_MS, req.signal);
            if (!wait)
                return refused;
            const ticket = this.broker.token(sessionId);
            const delivery = await this.retryInteraction(channel, () => this.deliverInteraction(channel, binding.chatId, prompt, req.signal, {
                sessionId, message: {
                    chatId: binding.chatId,
                    userId: knownActor ?? (binding.kind === 'dm' ? binding.chatId : undefined),
                    kind: binding.kind,
                    text: '',
                    messageId: this.interactionMessageIds.get(sessionId),
                },
                choices: withReplyLocale(this.ctx, () => [{ label: replyText('批准一次'), value: 'allow' }, { label: replyText('拒绝'), value: 'reject' }]),
                valid: () => this.broker.token(sessionId) === ticket && this.broker.isReady(sessionId),
            }));
            if (delivery.status === 'aborted' || req.signal?.aborted) {
                this.broker.cancel(sessionId);
                if (delivery.deliveredAny)
                    await this.announceInteractionCancelled(channel, binding.chatId, '审批');
                return cancelled;
            }
            if (delivery.status === 'failed') {
                this.broker.cancel(sessionId);
                return refused;
            }
            this.broker.activate(sessionId);
            const verdict = await wait;
            if (req.signal?.aborted) {
                if (delivery.deliveredAny)
                    await this.announceInteractionCancelled(channel, binding.chatId, '审批');
                return cancelled;
            }
            if (verdict === 'allow')
                return currentContract ? 'allowed-once' : { behavior: 'allow' };
            if (verdict === 'reject')
                return currentContract ? 'rejected' : { behavior: 'reject' };
            if (verdict === 'timeout' && delivery.deliveredAny && !this.disposed) {
                await this.announceApprovalTimedOut(channel, binding.chatId);
            }
            return cancelled;
        }, req.signal, () => cancelled);
    }
    /**
     * 非 IM 会话的审批（提权、工具调用）：通知上挂按钮，点了就在 IM 里结算。
     *
     * 与 tlnotify 的 `InteractionBridge` 同一手法——网页上的原生提示照常挂着，
     * 谁先答算谁；按钮没送出去（群聊目标、渠道不支持）才退回「只提醒」。
     */
    async bridgeRemoteApproval(req, sessionId, next, currentContract) {
        if (!sessionId)
            return next();
        // 子 Agent 的等待同样不推：一次任务十几个子 Agent 排队要权限，刷屏的正是它们。
        // 关掉监听就把决定权原样交回网页，与「非 IM 会话只提醒」之前的做法一致。
        if (this.isSubagentRequest(req) && !this.watchSubagent(this.parentSessionOf(req))) {
            this.log(`[notify] 忽略子 Agent 会话 ${sessionId} 的等待审批：子 Agent 监听已关闭（/notify subagent on 可打开）`);
            return next();
        }
        const cancelled = currentContract ? 'cancelled' : { behavior: 'reject' };
        if (req.signal?.aborted)
            return cancelled;
        const hostSignal = req.signal;
        const releaseHostPrompt = holdRemoteSignal(req);
        const hostSettled = Promise.resolve().then(() => next()).then(value => ({ from: 'host', value }));
        // IM 先答时没人再等宿主那条 promise：提前吞掉拒绝，避免 unhandledRejection。
        hostSettled.catch(() => undefined);
        const hostValue = () => hostSettled.then(result => result.value);
        const task = async () => {
            if (this.disposed || req.signal?.aborted)
                return cancelled;
            const wait = this.broker.wait(sessionId, APPROVAL_WAIT_MS, req.signal);
            const ticket = this.broker.token(sessionId);
            const title = this.sessionTitleOf(req.agent);
            const choices = withReplyLocale(this.ctx, () => [{ label: replyText('批准一次'), value: 'allow' }, { label: replyText('拒绝'), value: 'reject' }]);
            const delivered = wait && this.notifier ? await this.notifier.pending(sessionId, 'approval', {
                ...(req.callId ? { key: req.callId } : {}),
                ...(req.toolName ? { tool: req.toolName } : {}),
                ...(req.reason ? { reason: req.reason } : {}),
                ...(title ? { title } : {}),
                interactive: { choices, valid: () => this.broker.token(sessionId) === ticket && this.broker.isReady(sessionId) },
            }) : false;
            // 按钮没挂上：这条等待在 IM 里答不了，交回原生提示。
            if (!wait || !delivered) {
                if (wait)
                    this.broker.cancel(sessionId);
                return await hostValue();
            }
            this.broker.activate(sessionId);
            this.log(`[notify] ${sessionId} 的审批已挂按钮，等待 IM 结算`);
            const winner = await Promise.race([
                hostSettled,
                wait.then(verdict => ({ from: 'im', verdict })),
            ]);
            if (winner.from === 'host') {
                this.broker.cancel(sessionId);
                // 网页上先答了：QQ 里那张按钮卡片还挂着，补一句已结算，别让人白点。
                if (delivered) {
                    const resolved = this.notifyResolve?.(sessionId);
                    const target = resolved?.target;
                    if (target && resolved.channel)
                        await this.announceSettledInWeb(resolved.channel, target.chatId, '审批').catch(() => undefined);
                }
                return winner.value;
            }
            if (winner.verdict === 'allow') {
                releaseHostPrompt();
                return currentContract ? 'allowed-once' : { behavior: 'allow' };
            }
            if (winner.verdict === 'reject') {
                releaseHostPrompt();
                return currentContract ? 'rejected' : { behavior: 'reject' };
            }
            // 超时或 IM 等待被取消：原生提示还在，继续等它。
            return await hostValue();
        };
        try {
            return await this.runInteraction(sessionId, task, hostSignal, () => cancelled);
        }
        finally {
            try {
                req.signal = hostSignal;
            }
            catch { /* 只读字段，本来就没换成功 */ }
        }
    }
    recoverQuestionActor(sessionId, session) {
        if (!hasSessionHistoryCapability(session))
            return { hasHistory: false };
        try {
            const events = readLiveSessionHistory(session);
            if (!events)
                return { hasHistory: true };
            let turn;
            let ids = new Set();
            for (const event of events) {
                if (event.type === 'turn/start') {
                    turn = Number.isSafeInteger(event.data?.turn) ? event.data.turn : undefined;
                    ids = new Set();
                }
                else if (event.type === 'turn/end' && event.data?.turn === turn) {
                    turn = undefined;
                    ids.clear();
                }
                else if (turn !== undefined && event.type === 'user/message') {
                    if (typeof event.data?.id === 'string')
                        ids.add(event.data.id);
                    if (typeof event.data?.source?.rpcId === 'string')
                        ids.add(event.data.source.rpcId);
                }
            }
            if (turn === undefined || !ids.size)
                return { hasHistory: true };
            const binding = this.router.bindingForSession(sessionId);
            if (!binding)
                return { hasHistory: true };
            const channel = this.channels.get(binding.channelId);
            if (!channel)
                return { hasHistory: true };
            const actors = new Set(this.deferred.list(binding.channelId).filter(entry => ids.has(entry.id) && entry.sessionId === sessionId && entry.message.kind === binding.kind
                && entry.message.chatId === binding.chatId && !!entry.message.userId
                && (entry.turn === undefined || entry.turn === turn)
                && !['sent', 'rejected', 'expired'].includes(entry.status)
                && this.isActorAuthorized(binding.channelId, channel, entry.message) && this.validDelivery(entry)).map(entry => entry.message.userId));
            return { hasHistory: true, actor: actors.size === 1 ? actors.values().next().value : undefined };
        }
        catch {
            return { hasHistory: true };
        }
    }
    async onUserQuestions(req, next) {
        const rawSessionId = req.agent?.session?.id ?? req.agent?.id;
        const sessionId = rawSessionId ? String(rawSessionId) : '';
        // 同理：非 IM 会话的问题只在 IM 里提醒，回答仍回网页做。
        if (!sessionId || !this.router.bindingForSession(sessionId)) {
            // 子 Agent 的提问也不推：与审批、回合收口同一个开关。
            if (sessionId && !(this.isSubagentRequest(req) && !this.watchSubagent(this.parentSessionOf(req)))) {
                const first = Array.isArray(req.questions)
                    ? req.questions[0]
                    : undefined;
                const prompt = typeof first?.question === 'string' ? first.question : undefined;
                const title = this.sessionTitleOf(req.agent);
                // 计划确认也走提问通道，但它是「批不批这个计划」，不该和普通提问混为一谈。
                const kind = first?.intent?.kind === 'plan' ? 'plan' : 'question';
                this.notifier?.pending(sessionId, kind, {
                    ...(prompt ? { prompt } : {}),
                    ...(title ? { title } : {}),
                });
            }
            return next();
        }
        const questions = req.questions;
        if (!Array.isArray(questions)
            || questions.length === 0
            || questions.some((question) => !validUserQuestion(question))) {
            throw new Error('无法在当前聊天展示这个问题');
        }
        if (req.signal?.aborted) {
            throw req.signal.reason ?? new DOMException('Aborted', 'AbortError');
        }
        const initialBinding = this.router.bindingForSession(sessionId);
        const recovered = this.recoverQuestionActor(sessionId, req.agent?.session);
        const actor = recovered.hasHistory
            ? (recovered.actor ?? (initialBinding?.kind === 'dm' ? initialBinding.chatId : undefined))
            : this.sessionActors.get(sessionId) ?? (initialBinding ? this.chatActors.get(`${initialBinding.channelId}:${initialBinding.kind}:${initialBinding.chatId}`) : undefined) ?? (initialBinding?.kind === 'dm' ? initialBinding.chatId : undefined);
        if (actor)
            this.sessionActors.set(sessionId, actor);
        const typedQuestions = questions;
        return await this.runInteraction(sessionId, async () => {
            if (this.disposed || req.signal?.aborted) {
                throw req.signal?.reason ?? new DOMException('Aborted', 'AbortError');
            }
            const binding = this.router.bindingForSession(sessionId);
            const channel = binding ? this.channels.get(binding.channelId) : undefined;
            if (!binding || !channel)
                throw new Error('当前聊天已断开，无法在原聊天提问');
            const wait = this.questions.begin(sessionId, typedQuestions, req.signal);
            if (!wait)
                throw new Error('当前聊天已有未完成的问题');
            // Abort can reject while the prompt send is still in flight; attach the
            // observer now, then await the same promise after presentation completes.
            void wait.catch(() => undefined);
            this.questionActors.set(sessionId, actor);
            const resume = this.progress.waiting(sessionId, true);
            try {
                const delivery = await this.retryInteraction(channel, () => this.deliverQuestionInteraction(sessionId, channel, binding.chatId, {
                    question: typedQuestions[0],
                    index: 0,
                    total: typedQuestions.length,
                    options: { requiresMention: binding.kind === 'group' },
                }, req.signal));
                if (delivery.status === 'aborted' || req.signal?.aborted) {
                    throw req.signal?.reason ?? new DOMException('Aborted', 'AbortError');
                }
                if (delivery.status === 'failed') {
                    this.questions.cancel(sessionId, new Error('交互问题未能发送到原聊天'));
                    throw new Error('交互问题未能发送到原聊天');
                }
                this.questions.activate(sessionId);
                return await wait;
            }
            catch (error) {
                if (req.signal?.aborted) {
                    await this.questionDeliveries.get(sessionId)?.catch(() => undefined);
                    if (this.questionPromptDelivered.has(sessionId)) {
                        await this.announceInteractionCancelled(channel, binding.chatId, '问题');
                    }
                }
                throw error;
            }
            finally {
                resume();
                this.questionSelections.delete(sessionId);
                this.questionActors.delete(sessionId);
                this.questionPromptDelivered.delete(sessionId);
            }
        }, req.signal, () => {
            throw req.signal?.reason ?? new DOMException('Aborted', 'AbortError');
        });
    }
    /**
     * DSH 0.1.1-rc.2 exposes a mutable provider behind a stable service.ask.
     * Decorate the service so later provider registrations remain visible through
     * the original service implementation, while non-IM sessions keep its path.
     */
    scheduleLegacyUserQuestionService() {
        let attempt = 0;
        const retry = () => {
            if (this.disposed)
                return;
            const delay = Math.min(25 * 2 ** attempt, 2_000);
            this.legacyServiceTimer = setTimeout(() => {
                this.legacyServiceTimer = undefined;
                if (this.installLegacyUserQuestionService())
                    return;
                attempt += 1;
                if (attempt === 8)
                    this.log('[interaction] 暂未发现 userQuestions service，保留 waterfall 并继续监听');
                retry();
            }, delay);
            this.legacyServiceTimer.unref?.();
        };
        retry();
    }
    installLegacyUserQuestionService(candidate) {
        if (this.disposed)
            return false;
        if (candidate === undefined) {
            try {
                candidate = this.ctx.get?.('userQuestions', false);
            }
            catch {
                return false;
            }
        }
        if (!candidate || typeof candidate !== 'object')
            return false;
        const service = candidate;
        const currentDescriptor = Reflect.getOwnPropertyDescriptor(service, 'ask');
        const currentAsk = currentDescriptor?.value;
        if (this.wrappedUserQuestionServices.has(service) || currentAsk?.[USER_QUESTION_WRAPPER] === this)
            return true;
        if (typeof service.ask !== 'function')
            return false;
        const originalAsk = service.ask;
        const originalDescriptor = currentDescriptor;
        const wrappedAsk = (request) => this.onUserQuestions(request, () => originalAsk.call(service, request));
        Object.defineProperty(wrappedAsk, USER_QUESTION_WRAPPER, { value: this });
        try {
            service.ask = wrappedAsk;
        }
        catch {
            return false;
        }
        if (Reflect.getOwnPropertyDescriptor(service, 'ask')?.value !== wrappedAsk)
            return false;
        this.wrappedUserQuestionServices.add(service);
        this.log('[interaction] 已接管 userQuestions service 的 IM 会话');
        this.disposeEvents.push(() => {
            if (Reflect.getOwnPropertyDescriptor(service, 'ask')?.value !== wrappedAsk)
                return;
            if (originalDescriptor)
                Reflect.defineProperty(service, 'ask', originalDescriptor);
            else
                Reflect.deleteProperty(service, 'ask');
        });
        return true;
    }
    /**
     * 同一会话的人机交互严格串行。队首只有在用户回复、AbortSignal 或会话销毁时释放；
     * 审批等待有上限。到期由插件按取消答复宿主，不和网页审批抢决定；宿主信号或会话销毁仍优先，且不发超时通知。
     */
    runInteraction(sessionId, task, signal, onAbort) {
        const previous = this.interactionQueues.get(sessionId) ?? Promise.resolve();
        let abortedBeforeStart = false;
        let started = false;
        const scheduled = previous.catch(() => undefined).then(() => {
            started = true;
            if (abortedBeforeStart)
                return undefined;
            return task();
        });
        const tail = scheduled.then(() => undefined, () => undefined);
        this.interactionQueues.set(sessionId, tail);
        void tail.then(() => {
            if (this.interactionQueues.get(sessionId) === tail)
                this.interactionQueues.delete(sessionId);
        });
        if (!signal || !onAbort)
            return scheduled;
        return new Promise((resolve, reject) => {
            let settled = false;
            const finish = (callback) => {
                if (settled)
                    return;
                settled = true;
                signal.removeEventListener('abort', abort);
                callback();
            };
            const abort = () => {
                if (!started)
                    abortedBeforeStart = true;
                Promise.resolve().then(onAbort).then((value) => finish(() => resolve(value)), (error) => finish(() => reject(error)));
            };
            signal.addEventListener('abort', abort, { once: true });
            scheduled.then((value) => finish(() => resolve(value)), (error) => finish(() => reject(error)));
            if (signal.aborted)
                abort();
        });
    }
    async approvalPrompt(req) {
        // IM 绑定会话走上游语义（v1.11.0 裁决），审批详情也用上游的统一封装：
        // displayReason 本地化、关键参数摘要、原因排在工具/参数之前。
        // fork 的并行审批文案在 formatPendingNotice（非 IM 会话的通知路径）里，不受影响。
        const toolName = req.toolName?.trim() || '工具操作';
        const callId = req.callId?.trim();
        const session = req.agent?.session;
        const events = callId ? await readSessionHistory(this.ctx, session) ?? [] : [];
        const event = callId ? events.findLast((item) => {
            if (item.type === 'tool/call')
                return item.data?.callId === callId;
            if (item.type === 'tool/code-dispatch-start' || item.type === 'tool/ptc-dispatch-start')
                return item.data?.subCallId === callId;
            return false;
        }) : undefined;
        const argumentsAvailable = event !== undefined && (!event?.data?.name || event.data.name === toolName);
        return buildApprovalPrompt({
            toolName,
            reason: req.reason,
            displayReason: req.displayReason,
            arguments: event?.data?.arguments,
            argumentsAvailable,
            waitMinutes: APPROVAL_WAIT_MS / 60_000,
        });
    }
    /**
     * 跑一段宿主钩子，出错只记日志、不向上抛。
     *
     * 这些钩子（会话事件、收件箱、增量流、会话销毁）只服务通知与进度显示，
     * 出错绝不该影响正在跑的那一轮——宿主会把钩子抛出的异常算成「本轮运行失败」，
     * 用户看到的只是一句 `Cannot read properties of undefined (reading 'length')`，
     * 既不知道是我们，也没法继续任务。日志里带截断的堆栈，下次才查得动。
     */
    guard(label, run) {
        try {
            const result = run();
            if (result instanceof Promise)
                result.catch(error => this.logHookFailure(label, error));
        }
        catch (error) {
            this.logHookFailure(label, error);
        }
    }
    logHookFailure(label, error) {
        const detail = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
        const stack = error instanceof Error && error.stack
            ? ` | ${error.stack.split('\n').slice(1, 5).map(line => line.trim()).join(' <- ')}`
            : '';
        this.log(`[hook] ${label} 处理失败（已忽略，不影响本轮）：${detail}${stack}`);
    }
    onSessionEvent(session, event) {
        const id = String(session.id ?? '');
        // 非 IM 会话的动态在这里收口；已有 IM 绑定的会话继续走下面的被动回复。
        this.notifier?.observe(session, event);
        if (event.type === 'turn/start' && Number.isSafeInteger(event.data?.turn)) {
            if (!this.disposed)
                void this.router.onTurnStarted(id, () => !this.disposed).catch(error => {
                    this.log(`[im-session] 首轮挂载工作区失败: ${error instanceof Error ? error.message : String(error)}`);
                });
            const previous = this.observedTurns.get(id);
            if (previous === undefined || event.data.turn >= previous) {
                if (this.observedTurns.size >= 1024)
                    this.observedTurns.delete(this.observedTurns.keys().next().value);
                this.observedTurns.set(id, event.data.turn);
            }
        }
        if (event.type === 'user/message' && this.observedTurns.has(id))
            this.deferred.claim(id, this.observedTurns.get(id), event.data?.source?.rpcId ?? event.data?.id ?? '');
        const turn = event.data?.turn ?? this.observedTurns.get(id);
        const binding = this.router.bindingForSession(id);
        const channel = binding && this.channels.get(binding.channelId);
        // 中间态按回合清零：冷回合和被准入拦下的回合都走不到 turn/end 里的清理，
        // 上一回合的思考字数会让新回合的首个「思考中」迟迟不出现。
        if (event.type === 'turn/start' && binding)
            this.streamHints.delete(`${binding.channelId}:${binding.chatId}`);
        const statusEvent = !!channel?.beginReply && channel.replyStatus === true && ['tool/call', 'tool/result'].includes(event.type ?? '');
        const deliveryEvent = statusEvent || ['assistant/chunk', 'assistant/message', 'turn/end'].includes(event.type ?? '');
        if (deliveryEvent && this.deferred.coldTurn(id, turn)) {
            this.thinking.cancelTurn(id, turn);
            return Promise.resolve();
        }
        const tracked = this.deferred.turnEntries(id, turn);
        const unavailable = !!channel?.canDeliverDeferred && !channel.canDeliverDeferred();
        const invalid = tracked.some(entry => entry.status === 'blocked' || !this.validDelivery(entry));
        if (invalid)
            for (const entry of tracked)
                if (entry.status !== 'sent')
                    this.deferred.patch(entry.id, { status: 'blocked' });
        const skip = (unavailable || invalid) && deliveryEvent;
        if (skip)
            this.thinking.cancelTurn(id, turn);
        if (!binding || !channel || this.router.isMuted(id))
            this.thinking.cancelSession(id);
        if (skip && statusEvent && binding)
            this.streams.discard(`${binding.channelId}:${binding.chatId}`, id);
        const trackedEnd = event.type === 'turn/end' && this.progress.hasTurn(id, event.data?.turn);
        // Register the optional thinking final before progress closes its delivery list.
        // Otherwise normal settlement makes the still-pending final look like a cold turn.
        if (event.type !== 'turn/end')
            this.progress.event(id, event);
        const outcome = { ok: !skip, content: false };
        const deferEnd = event.type === 'turn/end' && this.replyFinalization.keys().includes(id);
        const process = async () => {
            if (event.type === 'assistant/message' && event.surfaceOp === 'append' && !invalid
                && binding && channel && !this.router.isMuted(id)) {
                const content = event.data?.message?.content;
                // Tool-call narration is not an authoritative final body to replay after a crash.
                const text = Array.isArray(content) && content.some(part => part?.type === 'tool-call')
                    ? undefined : assistantText(content, channel.skipInterimText);
                if (text)
                    this.deferred.preserveText(id, turn, text);
            }
            if (!skip)
                await this.processSessionEvent(session, event, outcome, trackedEnd);
        };
        let work;
        if (event.type === 'assistant/message') {
            // Start now, registering content before a synchronous turn/end; queue only its barrier.
            const delivery = process();
            // Observe rejection immediately, even when a previous finalization is still pending.
            void delivery.catch(() => undefined);
            work = this.replyFinalization.run(id, () => delivery);
        }
        else if (event.type === 'turn/end') {
            work = this.replyFinalization.run(id, () => {
                const currentTurn = this.observedTurns.get(id);
                // A queued old cleanup must not discard a newer turn's stream or thinking display.
                const newerTurn = turn !== undefined && currentTurn !== undefined && currentTurn > turn;
                const ending = newerTurn ? Promise.resolve() : process();
                // process() synchronously registers thinking-final delivery before closing progress.
                this.progress.event(id, event);
                return ending;
            });
        }
        else {
            work = process();
        }
        if (event.type === 'assistant/message' && event.surfaceOp === 'append') {
            this.progress.delivery(id, event.data?.turn, work.then(() => !outcome.ok ? (outcome.definite ? 'rejected' : false) : outcome.content ? true : undefined, () => false));
        }
        const handled = work.catch(error => { this.log(`[im-progress] 会话回复失败: ${error instanceof Error ? error.name : 'Error'}`); });
        // Delivery owns settlement; never hold the event producer behind a slow platform request.
        return deferEnd ? Promise.resolve() : handled;
    }
    /** 取流后因会话失效等原因放弃收口时，清掉只有状态、没有正文的占位。 */
    async discardEmptyTake(taken) {
        if (taken.stream && !taken.text)
            await taken.stream.discard?.().catch(() => undefined);
    }
    async processSessionEvent(session, event, outcome, trackedEnd = false) {
        const sessionId = session.id ? String(session.id) : '';
        if (!this.router.bindingForSession(sessionId))
            return;
        if (event.type === 'session/title') {
            const title = readSessionTitle(event.data);
            if (title) {
                this.router.setTitle(sessionId, title.title, title.source);
                // 首条消息的 fallback 标题就是原文（如「在么」），拿它当话题名太糙；
                // 真正命名留给紧随其后的 provider 标题。
                if (event.data?.source?.kind !== 'fallback') {
                    void this.syncTopicName(sessionId, title.title);
                }
            }
            return;
        }
        // 静音会话：保留登记与标题同步，但不向聊天投递任何输出事件。
        if (this.router.isMuted(sessionId))
            return;
        const binding = this.router.bindingForSession(sessionId);
        const channel = binding ? this.channels.get(binding.channelId) : undefined;
        if (!binding || !channel)
            return;
        const streamKey = `${binding.channelId}:${binding.chatId}`;
        const stillDeliverable = () => {
            const current = this.router.bindingForSession(sessionId);
            return !this.disposed && current?.channelId === binding.channelId && current.chatId === binding.chatId
                && !this.router.isMuted(sessionId) && this.channels.get(binding.channelId) === channel;
        };
        const chunk = event.data?.chunk;
        const markAttempt = () => this.deferred.liveStart(sessionId, event.data?.turn ?? this.observedTurns.get(sessionId));
        // 中间态（思考 / 工具进度）只推给显式声明支持的渠道，其他渠道保持原样。
        const statusStream = channel.beginReply !== undefined && channel.replyStatus === true;
        const startStream = () => channel.beginReply(binding.chatId, this.streams.statusOf(streamKey)).catch(() => undefined);
        const pushStatus = (line) => {
            if (!statusStream)
                return;
            void this.streams.onStatus(streamKey, line, startStream, sessionId).catch((error) => {
                this.log(`[${channel.id}] 状态行更新失败: ${error instanceof Error ? error.message : String(error)}`);
            });
        };
        // 状态行文案和命令回复共用同一套中英对照；语言取宿主当前偏好。
        const hint = () => {
            let current = this.streamHints.get(streamKey);
            if (!current)
                this.streamHints.set(streamKey, current = { reasoning: 0, shown: 0, tools: 0, text: false });
            return current;
        };
        const thinkingTurn = event.data?.turn ?? this.observedTurns.get(sessionId);
        const thinkingTarget = {
            key: JSON.stringify([streamKey, sessionId]), sessionId, channel, chatId: binding.chatId,
            turn: thinkingTurn, config: this.resolveConfig(channel.id).thinkingDisplay,
            isCurrent: () => {
                if (!stillDeliverable() || normalizeThinkingDisplay(this.resolveConfig(channel.id).thinkingDisplay).mode !== 'collapsed'
                    || (channel.canDeliverDeferred && !channel.canDeliverDeferred())
                    || this.deferred.coldTurn(sessionId, thinkingTurn))
                    return false;
                const observed = this.observedTurns.get(sessionId);
                if (thinkingTurn !== undefined && observed !== undefined && thinkingTurn !== observed)
                    return false;
                return !this.deferred.turnEntries(sessionId, thinkingTurn).some(entry => entry.status === 'blocked' || !this.validDelivery(entry));
            },
            label: (final, total) => final
                ? notice(this.ctx, '🧠 思考过程 · {0} 字', formatThinkingChars(total))
                : notice(this.ctx, '🧠 思考中… · {0} 字', formatThinkingChars(total)),
        };
        if (event.type === 'turn/start')
            this.thinking.start(thinkingTarget);
        if (event.type === 'tool/call' && statusStream) {
            const state = hint();
            // 同一步里可能并发多个工具调用：编号优先用宿主给的 step，
            // 结果再按 callId 配对，别让后一个调用把前一个的摘要顶掉。
            const step = Number(event.data?.step);
            const stepNo = step > 0 ? step : state.tools + 1;
            state.tools = Math.max(state.tools, stepNo);
            state.text = false;
            const name = typeof event.data?.name === 'string' && event.data.name.trim() ? event.data.name.trim() : notice(this.ctx, '工具');
            // 光有工具名等于没说：把「跑的什么命令 / 改的哪个文件」一并带上。
            const detail = describeToolCall(name, event.data?.arguments);
            const call = { step: stepNo, name, detail, at: Number(event.time) || Date.now() };
            if (typeof event.data?.callId === 'string') {
                state.calls ??= new Map();
                state.calls.set(event.data.callId, call);
            }
            state.tool = call;
            pushStatus(`🔧 ${notice(this.ctx, '第 {0} 步', stepNo)} · ${name}${detail ? ` — ${detail}` : ''}`);
            return;
        }
        if (event.type === 'tool/result' && statusStream) {
            const state = this.streamHints.get(streamKey);
            if (!state)
                return;
            const callId = event.data?.message?.toolCallId ?? event.data?.toolCallId;
            const call = (typeof callId === 'string' ? state.calls?.get(callId) : undefined)
                ?? (state.calls?.size === 1 ? [...state.calls.values()][0] : undefined)
                ?? state.tool;
            if (!call)
                return;
            // 一次调用只回写一次结果；之后模型继续思考，状态行会被下一步覆盖。
            if (typeof callId === 'string')
                state.calls?.delete(callId);
            if (state.tool === call)
                state.tool = undefined;
            // 正文事件已进入队列后，迟到的工具结果不能重新盖在正文上。
            if (state.text || call.bodyStarted)
                return;
            const failed = event.data?.message?.isError === true || event.data?.error !== undefined;
            const elapsed = formatToolDuration((Number(event.time) || Date.now()) - call.at);
            const head = `${failed ? '❌' : '✅'} ${notice(this.ctx, '第 {0} 步', call.step)} · ${call.name}${elapsed ? ` · ${elapsed}` : ''}`;
            pushStatus(call.detail ? `${head} — ${call.detail}` : head);
            return;
        }
        if (event.type === 'assistant/chunk') {
            if (chunk?.type === 'reasoning-delta' && typeof chunk.text === 'string' && chunk.text.length > 0) {
                const state = hint();
                state.reasoning += chunk.text.length;
                this.thinking.append(thinkingTarget, chunk.text);
                if (!statusStream)
                    return;
                // 先立刻亮出「思考中」，之后每 200 字刷一次体量，
                // 别把 Telegram 的编辑配额花在个位数变化上。
                if (state.shown === 0) {
                    state.shown = state.reasoning;
                    pushStatus(notice(this.ctx, '🧠 思考中…'));
                }
                else if (state.reasoning - state.shown >= 200) {
                    state.shown = state.reasoning;
                    pushStatus(notice(this.ctx, '🧠 思考中… {0} 字', formatThinkingChars(state.reasoning)));
                }
                return;
            }
            if (isAssistantTextDelta(chunk) && channel.beginReply) {
                const state = hint();
                // 正文一到就撤掉状态行，聊天里只剩正在生长的答案。
                // 只有状态消息已经存在时才需要撤，否则会为一次空状态多开一条消息。
                if (statusStream) {
                    state.text = true;
                    // 已开始正文时记录每个未完成工具，后续新工具不能恢复旧结果的展示资格。
                    for (const call of state.calls?.values() ?? [])
                        call.bodyStarted = true;
                    if (state.tool)
                        state.tool.bodyStarted = true;
                    if (this.streams.statusOf(streamKey))
                        pushStatus('');
                }
                markAttempt();
                // 事件回调不在请求链路里，流式更新失败必须自兜底，避免 unhandled rejection
                void this.streams.onTextDelta(streamKey, chunk.text, startStream, sessionId)
                    .catch((error) => {
                    this.log(`[${channel.id}] 流式更新失败: ${error instanceof Error ? error.message : String(error)}`);
                });
            }
            return;
        }
        if (event.type === 'turn/end') {
            // 先把最后一段思考写进折叠消息，再释放本回合的中间态。
            const thinkingFinal = this.thinking.finish(thinkingTarget);
            this.progress.delivery(sessionId, thinkingTurn, thinkingFinal.then(() => undefined));
            this.streamHints.delete(streamKey);
            const reason = event.data?.reason;
            this.log(`[${channel.id}] 回合结束 ${sessionId}: ${reason?.kind ?? 'ok'}`);
            const failure = imTurnFailure(reason);
            if (failure && !trackedEnd) {
                const detail = imTurnFailureDetail(reason);
                this.log(`[${channel.id}] 回合${failure} ${sessionId}: ${detail || '无原因'}`);
                const failed = [notice(this.ctx, IM_TURN_FAILURE_HEAD[failure]), ...(detail ? [notice(this.ctx, '原因：{0}', detail)] : [])].join('\n\n');
                const taken = await this.streams.take(streamKey, sessionId);
                if (taken.invalidated || !stillDeliverable()) {
                    await this.discardEmptyTake(taken);
                    return;
                }
                let failureDelivered;
                if (taken.stream) {
                    failureDelivered = await taken.stream.finish([taken.text, failed].filter(Boolean).join('\n\n')).then(() => true).catch(() => this.deliver(channel, binding.chatId, failed));
                }
                else {
                    failureDelivered = await this.deliver(channel, binding.chatId, failed);
                }
                // 仅在确已送达时标记，失败后同回合残留的 assistant/message 还有机会补发
                if (failureDelivered)
                    this.streams.markDelivered(streamKey, sessionId);
            }
            else {
                // 正常收口：只有状态行、没有正文的占位直接删掉，别把「第 N 步」留在聊天里。
                this.streams.discard(streamKey, sessionId);
            }
            return;
        }
        if (event.type === 'assistant/message') {
            let stopped = false;
            try {
                if (isSilentReplyText(event.data?.message?.content)) {
                    const turn = event.data?.turn ?? this.observedTurns.get(sessionId);
                    this.recordSilentTurn(sessionId, turn);
                }
                const text = assistantText(event.data?.message?.content, channel.skipInterimText);
                if (text === undefined) {
                    this.log(`[${channel.id}] 跳过含工具调用的中间叙述 ${sessionId}`);
                    return;
                }
                // 这一步只有工具调用、还没有任何正文：把状态占位原地留着，
                // 连 take 都不要做（取走再放回在并发事件下会丢流，聊天里就会一条条刷屏）。
                if (!text) {
                    const live = this.streams.peek(streamKey, sessionId);
                    if (live && !live.text)
                        return;
                }
                const taken = await this.streams.take(streamKey, sessionId);
                stopped = !!taken.invalidated || !stillDeliverable();
                if (stopped) {
                    await this.discardEmptyTake(taken);
                    return;
                }
                if (taken.stream) {
                    const finalText = text || taken.text;
                    // 这一步只有工具调用、没有正文：状态消息留着，下一步继续改同一条，
                    // 否则每个工具调用都会另开一条半截消息。
                    if (!finalText) {
                        this.streams.restore(streamKey, taken.stream, taken.text, sessionId);
                        return;
                    }
                    if (finalText) {
                        outcome.content = true;
                        markAttempt();
                        // 分段回复：第一条沿用既有流式收口（QQ 等渠道的 finish 就是发一条），
                        // 其余按间隔逐条补发；第一条也等一个随机间隔，免得刚说完就弹出来。
                        // 中途失败按「已送出过」处理，避免整条重发。
                        const bubbles = this.segmentBubbles(channel, finalText);
                        let delivered = true;
                        if (bubbles.length > 1 && !await this.pauseBeforeSegment(channel.id))
                            return;
                        try {
                            await taken.stream.finish(bubbles[0] ?? finalText);
                        }
                        catch (error) {
                            // 请求可能已经到达渠道，不能自动补一份重复回复。
                            this.log(`[${channel.id}] 流式收口结果未知，请通过 /delivery 查询: ${error instanceof Error ? error.message : String(error)}`);
                            delivered = false;
                            outcome.ok = false;
                            this.streams.markDelivered(streamKey, sessionId);
                        }
                        if (delivered && bubbles.length > 1) {
                            if (!await this.deliverSegments(channel, binding.chatId, bubbles.slice(1), outcome)) {
                                delivered = false;
                                this.streams.markDelivered(streamKey, sessionId);
                            }
                        }
                        outcome.ok = outcome.ok && delivered;
                        if (delivered)
                            this.streams.markDelivered(streamKey, sessionId);
                    }
                    return;
                }
                if (this.streams.consumeDelivered(streamKey, sessionId)) {
                    this.log(`[${channel.id}] 忽略重复助手消息 ${sessionId}`);
                    return;
                }
                if (text) {
                    outcome.content = true;
                    markAttempt();
                    const bubbles = this.segmentBubbles(channel, text);
                    this.log(`[${channel.id}] 准备回复 ${sessionId}，长度 ${text.length}${bubbles.length > 1 ? `，分 ${bubbles.length} 条` : ''}`);
                    let delivered = bubbles.length > 1
                        ? await this.pauseBeforeSegment(channel.id)
                            && await this.deliver(channel, binding.chatId, bubbles[0] ?? text, outcome)
                        : await this.deliver(channel, binding.chatId, bubbles[0] ?? text, outcome);
                    if (delivered && bubbles.length > 1)
                        delivered = await this.deliverSegments(channel, binding.chatId, bubbles.slice(1), outcome);
                    outcome.ok = outcome.ok && delivered;
                }
                else {
                    this.log(`[${channel.id}] 助手消息为空 ${sessionId}`);
                }
            }
            finally {
                const filesOk = await this.fileDelivery.deliver(session, event, () => {
                    return !stopped && stillDeliverable() ? { channel, chatId: binding.chatId } : undefined;
                }, () => { outcome.content = true; markAttempt(); });
                outcome.ok = outcome.ok && filesOk;
            }
        }
    }
    /**
     * 把会话标题写成话题名。
     *
     * 默认策略只写一次（`once`）：新话题里第一条非 fallback 标题写进去就固定，
     * 之后的标题变化不再跟随 —— 既避开 editForumTopic 的频控，也避免话题名频繁跳动。
     * `/rename` 走 explicit 参数强制同步一次，这是人工换名的入口。
     */
    async syncTopicName(sessionId, title, explicit = false) {
        const record = this.store.findSession(sessionId);
        if (!record || record.detached)
            return;
        // 同话题排队后重新检查策略，防止两个标题同时越过 once 判断。
        await this.topicWrites.run(`${record.channel}:${record.chatId}`, () => this.writeTopicName(sessionId, title, explicit));
    }
    async writeTopicName(sessionId, title, explicit) {
        const record = this.store.findSession(sessionId);
        if (this.disposed || !record || record.detached)
            return;
        const channel = this.channels.get(record.channel);
        if (!channel?.renameTopic)
            return;
        const key = `${record.channel}:${record.chatId}`;
        const name = clampTopicName(title);
        if (!name)
            return;
        const mode = this.topicMode();
        if (!explicit && !this.topicTitles.canWrite(key, mode))
            return;
        // 名字没变就不必再调一次接口。
        if (this.topicTitles.get(key)?.name === name)
            return;
        const follow = mode === 'follow';
        const before = this.topicTitles.get(key);
        try {
            const renamed = await channel.renameTopic(record.chatId, name);
            // 频控等原因返回 false：不记录状态，下一轮还能再试。
            if (!renamed)
                return;
            // 请求期间的新人工锁定优先，迟到的成功响应不能把它解除。
            const after = this.topicTitles.get(key);
            if (after !== before && after?.frozenAt)
                return;
            this.topicTitles.rememberWritten(key, name, follow);
            this.log(`[${channel.id}] 话题已命名：${name}`);
        }
        catch (error) {
            this.log(`[${channel.id}] 话题命名失败: ${error instanceof Error ? error.message : String(error)}`);
        }
    }
    /** 查询或切换当前话题的锁定状态；不创建会话，也不立即发起平台改名。 */
    topicNameCommand(channel, msg, action) {
        // 当前提供改名能力的 Telegram 以 chatId:threadId 编码话题，普通聊天不能建立伪锁定。
        if (!channel.renameTopic || !/^-?\d+:[1-9]\d*$/.test(msg.chatId))
            return replyText('当前聊天不支持话题命名。');
        const key = `${channel.id}:${msg.chatId}`;
        const mode = this.topicMode();
        if (action === 'off') {
            this.topicTitles.freeze(key);
            return replyText('当前话题已锁定，不再自动命名。');
        }
        if (action === 'on') {
            this.topicTitles.unfreeze(key, mode);
            return mode === 'off' ? replyText('全局话题自动命名已关闭，解除锁定不会开启自动命名。')
                : replyText('当前话题已解除锁定，后续按 {0} 策略自动命名。', mode);
        }
        const status = this.topicTitles.status(key);
        return replyText('话题命名策略：{0}；已命名：{1}；已锁定：{2}', mode, status.named, status.frozen);
    }
    /** 命名策略；默认 once。 */
    topicMode() {
        const mode = this.config.topicNaming;
        return mode === 'follow' || mode === 'off' ? mode : 'once';
    }
    /** 话题被改名：自己写入的回显忽略，人工改名则锁定。私聊话题不会推送此事件。 */
    observeTopicEdit(channelId, chatId, name) {
        const key = `${channelId}:${chatId}`;
        try {
            const result = this.topicTitles.observeEdit(key, name);
            if (result === 'frozen')
                this.log(`[${channelId}] 话题已被人工改名，后续不再自动同步：${name}`);
        }
        catch (error) {
            this.log(`[${channelId}] 话题改名事件处理失败: ${error instanceof Error ? error.message : String(error)}`);
        }
    }
    /** /rename 之后把新标题同步到话题名（显式操作，不受 once 限制）。 */
    async renameTopicNow(sessionId, title) {
        await this.syncTopicName(sessionId, title, true);
    }
    /** 正常交付与空回复回合保持安静；仅异常失败结果追加必要文字提示。 */
    async notifyCompletion(result) {
        const silentKey = `${result.sessionId}:${result.turn}`;
        const isSilent = this.silentTurns.has(silentKey);
        if (isSilent)
            this.silentTurns.delete(silentKey);
        if (result.status === 'completed')
            return;
        const first = result.items[0];
        if (!first)
            return;
        const { channel, message } = first;
        // 显式声明 NO_REPLY 静默协议的回合，收口时不追加任何通知
        if (result.status === 'empty' && isSilent)
            return;
        const status = result.status;
        const valid = () => {
            const current = this.router.lookup(channel.id, message.kind ?? 'dm', message.chatId);
            return !this.disposed && this.channels.get(channel.id) === channel && current?.sessionId === result.sessionId
                && this.accessDecision(channel.id, channel, message, true) === 'allow'
                && (!channel.canDeliverDeferred || channel.canDeliverDeferred())
                && !this.progress.hasNewerTurn(result.sessionId, result.turn)
                && !this.questions.has(result.sessionId) && !this.broker.has(result.sessionId);
        };
        if (!valid())
            return;
        const terminalIds = [];
        const notified = await withReplyLocale(this.ctx, async () => {
            const text = ({
                empty: replyText('本次处理已结束，未返回可投递的结果。可补充要求后继续。'),
                error: [
                    replyText('本次处理失败，已返回的内容保留。请查看会话状态，或补充要求后重试。'),
                    result.errorDetail ? replyText('原因：{0}', result.errorDetail) : '',
                ].filter(Boolean).join('\n\n'),
                cancelled: result.reasonKind === 'max-tokens'
                    ? replyText('本次处理已达到输出长度上限，已返回的内容保留。可发送「继续」接续生成。')
                    : replyText('本次处理已停止，已返回的内容保留。可直接发消息继续。'),
                'delivery-failed': replyText('本次处理已结束，但部分回复或文件未能发送。查看交付记录：/delivery；完整结果和文件请在网页查看，不会自动重复执行任务。'),
            })[status];
            if (!valid())
                return;
            const noticeId = `completion:${result.sessionId}:${result.turn}:${status}`;
            try {
                if (!this.deferred.beginNotice(noticeId, result.sessionId, channel.id, message, text, result.turn))
                    return;
            }
            catch (error) {
                this.log(`[im-delivery] 完成通知记录失败: ${error instanceof Error ? error.message : String(error)}`);
                return;
            }
            if (result.status === 'error' || result.status === 'cancelled' || result.status === 'empty') {
                for (const entry of this.deferred.list(channel.id, message))
                    if (entry.sessionId === result.sessionId && entry.turn === result.turn && entry.status === 'waiting') {
                        this.deferred.patch(entry.id, { status: 'unknown' });
                        terminalIds.push(entry.id);
                    }
                const taken = await this.streams.take(`${channel.id}:${message.chatId}`, result.sessionId);
                if (!valid()) {
                    await this.discardEmptyTake(taken);
                    return;
                }
                if (taken.stream) {
                    const body = text;
                    // 复用已有回复流发送异常说明；收口结果不明时不重复发送。
                    await taken.stream.finish([taken.text, body].filter(Boolean).join('\n\n'));
                    this.deferred.patch(noticeId, { status: 'sent' });
                    return true;
                }
            }
            const outcome = { ok: true };
            await this.deliver(channel, message.chatId, text, outcome);
            if (outcome.ok)
                this.deferred.patch(noticeId, { status: 'sent' });
            else if (outcome.definite)
                this.deferred.patch(noticeId, { status: 'ready' });
            return outcome.ok;
        });
        if (notified)
            for (const id of terminalIds)
                this.deferred.patch(id, { status: 'sent' });
    }
    /** 逐片发送；返回是否至少送达过一片，供调用方决定是否标记已投递。 */
    async deliver(channel, chatId, text, outcome) {
        let deliveredAny = false;
        let ambiguous = false;
        // 重试预算按整条回复共享：钱花在第一个被拒的分片上，窗口一开后面的分片自然跟上。
        const deadline = Date.now() + SEND_RETRY_BUDGET_MS;
        for (const chunk of splitText(text, channel.maxMessageLength)) {
            const result = await this.sendChunk(channel, chatId, chunk, deadline);
            if (result.ok) {
                deliveredAny = true;
                this.log(`[${channel.id}] 已投递 ${chatId}，长度 ${chunk.length}`);
            }
            else {
                if (outcome)
                    outcome.ok = false;
                if (!isDefiniteSendFailure(result.error))
                    ambiguous = true;
                this.log(`[${channel.id}] 回复失败: ${result.error instanceof Error ? result.error.message : String(result.error)}`);
            }
        }
        // 一片都没送到、且每次失败都是平台明确拒绝：不存在重复投递风险，交给自动补发。
        if (!deliveredAny && !ambiguous && outcome)
            outcome.definite = true;
        return deliveredAny;
    }
    /**
     * 打开分段回复后按标记切消息。
     *
     * 渠道未开放、账号没开启、正文里没有标记、或标记全在围栏代码块里时，
     * 返回原文一条，后续仍走原有投递路径，行为与发布前一致。
     */
    segmentBubbles(channel, text) {
        if (!channelSupportsSegmentReply(channel.id))
            return [text];
        const config = this.resolveConfig(channel.id);
        if (config.segmentReply !== true)
            return [text];
        const marker = config.segmentMarker?.trim() || DEFAULT_SEGMENT_MARKER;
        const bubbles = splitSegments(text, marker);
        return bubbles.length > 0 ? bubbles : [text];
    }
    /** 逐条发送切好的分段消息，条与条之间随机留间隔；中途失败立即停，不整条重发。 */
    async deliverSegments(channel, chatId, segments, outcome) {
        const config = this.resolveConfig(channel.id);
        const minSecs = Math.max(0, config.segmentDelayMinSecs ?? DEFAULT_SEGMENT_DELAY_MIN_SECS);
        const maxSecs = Math.max(minSecs, config.segmentDelayMaxSecs ?? DEFAULT_SEGMENT_DELAY_MAX_SECS);
        for (const segment of segments) {
            if (this.disposed)
                return false;
            // 每条消息的间隔各自从区间里取一次，读起来才像真人一句一句说。
            const delay = randomSegmentDelay(minSecs * 1000, maxSecs * 1000);
            if (delay > 0) {
                // dispose 会中止 recoveryScope，等待随之立即结束，不拖住插件卸载。
                try {
                    await sleepWithSignal(delay, this.recoveryScope.signal);
                }
                catch {
                    return false;
                }
            }
            if (!await this.deliver(channel, chatId, segment, outcome))
                return false;
        }
        return true;
    }
    /** 分段回复的第一条也要等一个随机间隔；等待被 dispose 中止时返回 false。 */
    async pauseBeforeSegment(channelId) {
        const config = this.resolveConfig(channelId);
        const minSecs = Math.max(0, config.segmentDelayMinSecs ?? DEFAULT_SEGMENT_DELAY_MIN_SECS);
        const maxSecs = Math.max(minSecs, config.segmentDelayMaxSecs ?? DEFAULT_SEGMENT_DELAY_MAX_SECS);
        const delay = randomSegmentDelay(minSecs * 1000, maxSecs * 1000);
        if (delay <= 0)
            return !this.disposed;
        try {
            await sleepWithSignal(delay, this.recoveryScope.signal);
            return !this.disposed;
        }
        catch {
            return false;
        }
    }
    /**
     * 给系统提示用的分段说明：只对本插件已绑定、且渠道已开放的会话生效，
     * 未绑定或该账号没开启分段回复时返回空串，提示词与发布前一致。
     */
    segmentInstructionForSession(sessionId) {
        const binding = this.router.bindingForSession(sessionId);
        if (!binding)
            return '';
        if (!channelSupportsSegmentReply(binding.channelId))
            return '';
        const config = this.resolveConfig(binding.channelId);
        if (config.segmentReply !== true)
            return '';
        return segmentInstruction(config.segmentMarker?.trim() || DEFAULT_SEGMENT_MARKER);
    }
    /**
     * 飞书/Lark 群聊发送者元信息系统提示：只对已绑定飞书或 Lark 群聊的会话注入。
     */
    groupContextInstructionForSession(sessionId) {
        const binding = this.router.bindingForSession(sessionId);
        if (!binding || binding.kind !== 'group')
            return '';
        const platform = binding.channelId.split('_', 1)[0];
        if (platform !== 'feishu' && platform !== 'lark')
            return '';
        return feishuGroupSenderInstruction();
    }
    /**
     * 发送一个分片，平台明确拒绝时按 {@link SEND_RETRY_DELAYS_MS} 退避重试。
     * 结果不明的失败（超时、网络中断）立即返回：请求可能已经送达。
     * 等待超过 `deadline` 就放弃，让整条回复的重试开销有上界。
     */
    async sendChunk(channel, chatId, chunk, deadline) {
        let error;
        for (const [attempt, delay] of this.sendRetryDelaysMs.entries()) {
            if (attempt > 0) {
                if (this.disposed || Date.now() + delay > deadline)
                    break;
                this.log(`[${channel.id}] 平台拒收，${delay / 1000}s 后重试（第 ${attempt + 1}/${this.sendRetryDelaysMs.length} 次）`);
                // dispose 会中止 recoveryScope，退避等待随之立即结束，不拖住插件卸载。
                try {
                    await sleepWithSignal(delay, this.recoveryScope.signal);
                }
                catch {
                    break;
                }
                if (this.disposed)
                    break;
            }
            try {
                await channel.send(chatId, chunk);
                return { ok: true };
            }
            catch (caught) {
                error = caught;
                if (!isDefiniteSendFailure(caught))
                    return { ok: false, error };
            }
        }
        return { ok: false, error };
    }
    formatQuestion(...args) { return withReplyLocale(this.ctx, () => formatUserQuestion(...args)); }
    questionDeliveryText(question, index, total, options, withButtons) {
        return this.formatQuestion(question, index, total, withButtons ? { ...options, withButtons: true } : options);
    }
    canDeliverGroupInteraction(channelId, channel, chatId, actor) {
        const policy = this.resolveGroupAccess(channelId);
        if (policy === 'disabled')
            return false;
        if (policy === 'all')
            return true;
        if (actor && actor !== chatId) {
            if (channel.authorizes?.(actor) === false)
                return false;
            return this.userAllowed(channelId, actor);
        }
        return (this.extraAllow.get(channelId)?.size ?? 0) > 0;
    }
    deliverQuestionInteraction(sessionId, channel, chatId, question, signal) {
        let tracked;
        const current = this.questions.current(sessionId);
        const binding = this.router.bindingForSession(sessionId);
        const actor = this.questionActors.has(sessionId) ? this.questionActors.get(sessionId) : this.sessionActors.get(sessionId) ?? (binding ? this.chatActors.get(`${binding.channelId}:${binding.kind}:${binding.chatId}`) : undefined) ?? (binding?.kind === 'dm' ? chatId : undefined);
        if (binding?.kind === 'group' && !this.canDeliverGroupInteraction(channel.id, channel, chatId, actor)) {
            return Promise.resolve({ status: 'failed', deliveredAny: false, retrySafe: false });
        }
        const selected = this.questionSelections.get(sessionId) ?? new Set();
        const choices = current?.question.options?.map((option, index) => ({
            label: (current.question.multiSelect && selected.has(index) ? '✓ ' : '') + option.label,
            value: current.question.multiSelect ? `#question:${index}` : String(index + 1),
            textIncluded: true,
        })) ?? [];
        if (current?.question.multiSelect && selected.size)
            choices.push({ label: withReplyLocale(this.ctx, () => replyText('提交所选')), value: [...selected].map(index => index + 1).join(','), textIncluded: true });
        // 按钮会把「序号 + 选项」都带上，卡片正文不必再重复一份列表；卡片发不成时仍有完整文字版。
        const withButtons = choices.length > 0;
        const text = this.questionDeliveryText(question.question, question.index, question.total, question.options, false);
        const cardText = withButtons ? this.questionDeliveryText(question.question, question.index, question.total, question.options, true) : undefined;
        tracked = this.deliverInteraction(channel, chatId, text, signal, current && actor && choices.length ? {
            sessionId, message: { chatId, userId: actor, kind: binding?.kind ?? 'dm', text: '', messageId: this.interactionMessageIds.get(sessionId) }, choices, cardText,
            valid: () => this.questions.isReady(sessionId) && this.questions.current(sessionId)?.question === current.question,
        } : undefined).then((result) => {
            if (result.deliveredAny)
                this.questionPromptDelivered.add(sessionId);
            return result;
        }).finally(() => {
            if (this.questionDeliveries.get(sessionId) === tracked)
                this.questionDeliveries.delete(sessionId);
        });
        this.questionDeliveries.set(sessionId, tracked);
        return tracked;
    }
    async announceApprovalTimedOut(channel, chatId) {
        await this.deliver(channel, chatId, notice(this.ctx, '审批已超时，这次未执行。还要的话请重新说明。'));
    }
    /** 宿主原生提示先答了：把 IM 里那张还挂着的卡片收掉，别让用户白点。 */
    async announceSettledInWeb(channel, chatId, kind) {
        await this.deliver(channel, chatId, notice(this.ctx, kind === '审批' ? '该审批已在网页处理。' : '该问题已在网页处理。'));
    }
    async announceInteractionCancelled(channel, chatId, kind) {
        await this.deliver(channel, chatId, notice(this.ctx, kind === '审批' ? '该审批已取消，无需回复。' : '该问题已取消，无需回复。'));
    }
    /** 同一条提示失败后再发一次。微信正文和问题撞车时，第一次会失败，排空后的重试仍可在聊天里回答。 */
    async retryInteraction(channel, deliver) {
        const first = await deliver();
        if (first.status !== 'failed' || first.retrySafe === false || first.retryAfterMs !== undefined)
            return first;
        this.log(`[${channel.id}] 交互提示发送失败，重试一次`);
        return deliver();
    }
    /** 交互提示必须完整送达；任一分片失败或取消就不能继续在 IM 中收集决定。 */
    async deliverInteraction(channel, chatId, text, signal, interactive) {
        let deliveredAny = false;
        // 拿不准卡片是否送达（delivery-unknown）时，整条重试可能让用户收到两套按钮，不能安全重试。
        const allowed = () => !interactive || interactive.message.kind !== 'group' || this.canDeliverGroupInteraction(channel.id, channel, interactive.message.chatId, interactive.message.userId);
        if (!allowed())
            return { status: 'failed', deliveredAny, retrySafe: false };
        const requiresDefinite = channel.interactionRetryRequiresDefinite === true;
        let cardUnknown = false;
        // 分片失败统一收口：仅当「确定没送达过任何内容」时才允许上层整条重试。
        const fail = (error) => {
            const retryAfterMs = Number(error?.retryAfterMs);
            return {
                status: 'failed',
                deliveredAny,
                retrySafe: !requiresDefinite || (!cardUnknown && !deliveredAny && isDefiniteSendFailure(error)),
                retryAfterMs: Number.isFinite(retryAfterMs) && retryAfterMs > 0 ? retryAfterMs : undefined,
            };
        };
        let tail = text;
        // 卡片正文的上限：渠道的消息长度、卡片的正文上限各留一点余量给提示行。
        const cardRoom = interactive
            ? Math.max(200, Math.min(channel.maxMessageLength - 512, (channel.choiceLimits?.maxTextLength ?? channel.maxMessageLength) - 64))
            : 0;
        const overflow = interactive ? (interactive.cardText ?? text).length - cardRoom : 0;
        if (channel.sendChoices && interactive && !signal?.aborted) {
            // 详情再长也不能把按钮挤没：先把前面几屏按正文发完，最后一屏做成带按钮的卡片。
            if (overflow > 0) {
                const cut = Math.max(0, text.length - cardRoom);
                tail = text.slice(cut);
                for (const chunk of splitText(text.slice(0, cut), channel.maxMessageLength)) {
                    if (signal?.aborted)
                        return { status: 'aborted', deliveredAny };
                    try {
                        await channel.send(chatId, chunk);
                        deliveredAny = true;
                        this.log(`[${channel.id}] 已投递交互正文 ${chatId}，长度 ${chunk.length}`);
                    }
                    catch (error) {
                        this.log(`[${channel.id}] 交互提示发送失败: ${error instanceof Error ? error.message : String(error)}`);
                        return fail(error);
                    }
                }
            }
            // requiresDefinite 的渠道要盯住卡片是否「拿不准有没有发出去」：拿不准就不能整条重试。
            const choiceChannel = requiresDefinite ? Object.assign(Object.create(channel), {
                sendChoices: async (...args) => {
                    try {
                        return await channel.sendChoices(...args);
                    }
                    catch (error) {
                        if (error instanceof ChoiceSendError && error.reason === 'delivery-unknown')
                            cardUnknown = true;
                        throw error;
                    }
                },
            }) : channel;
            if (!allowed())
                return { status: 'failed', deliveredAny, retrySafe: false };
            const body = overflow > 0 ? (interactive.cardText ?? text).slice(-cardRoom) : (interactive.cardText ?? text);
            const result = await withReplyLocale(this.ctx, () => this.choices.show(choiceChannel, interactive.message, body, interactive.choices, interactive.sessionId, () => allowed() && interactive.valid(), replyText('点击按钮或按提示回复文字。')));
            if (!result)
                return { status: signal?.aborted ? 'aborted' : 'delivered', deliveredAny: true };
        }
        for (const chunk of splitText(tail, channel.maxMessageLength)) {
            if (!allowed())
                return { status: 'failed', deliveredAny, retrySafe: false };
            if (signal?.aborted)
                return { status: 'aborted', deliveredAny };
            try {
                await channel.send(chatId, chunk);
                deliveredAny = true;
                this.log(`[${channel.id}] 已投递交互 ${chatId}，长度 ${chunk.length}`);
            }
            catch (error) {
                this.log(`[${channel.id}] 交互提示发送失败: ${error instanceof Error ? error.message : String(error)}`);
                return fail(error);
            }
            if (signal?.aborted)
                return { status: 'aborted', deliveredAny };
        }
        return { status: 'delivered', deliveredAny };
    }
}
//# sourceMappingURL=gateway.js.map