import { DeferredDelivery, DeliveryRejected, DeliveryUnavailable } from './deferred-delivery.js';
import { sleepWithSignal } from './abort.js';
import { assistantText } from './assistant-text.js';
import { readDeliveryHistory } from './delivery-history.js';
import { FileInputError, filePromptParts } from './file-input.js';
import { ChoiceStore } from './choices.js';
import { MessageProgress, ProgressTracker } from './message-progress.js';
import { notice, replyText, withReplyLocale } from './command-locale.js';
import { FileDelivery } from './file-delivery.js';
import { ChatCommands } from './chat-commands.js';
import { canExecuteCommand, normalizeCommandPermissions } from './command-permissions.js';
import { ImageInputError, imageInputFailure, imagePromptPart } from './image-input.js';
import { APPROVAL_WAIT_MS, ApprovalBroker } from './approval.js';
import { SessionMerger } from './merge.js';
import { KeyedSerialQueue } from './keyed-queue.js';
import { SessionRouter } from './router.js';
import { initialSessionTitle, readSessionTitle } from './session-title.js';
import { readSessionHistory } from './session-history.js';
import { TopicTitleStore, clampTopicName } from './topic-title.js';
import { decideAccess } from './access.js';
import { splitText } from './split.js';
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
/**
 * 平台是否已经明确答复「本次发送没有送达」。
 *
 * 只认渠道显式抛出的 {@link DeliveryRejected}（例如微信
 * `/ilink/bot/sendmessage ret=-2 … prepare failed`、HTTP 429/503）：
 * 这类响应说明请求到达平台但未被受理，重发不会让用户收到两条。
 *
 * 不按「是不是普通 Error」推断：渠道里的普通错误还可能来自本地校验、
 * 上传或媒体处理，也可能是平台已部分处理后的 5xx。超时与网络中断下
 * 请求可能已经落地。这些都保持「送达未知」，只由用户用 `/delivery retry` 决定。
 */
export function isDefiniteSendFailure(error) {
    return error instanceof DeliveryRejected;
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
    disposeEvents = [];
    wrappedUserQuestionServices = new WeakSet();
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
    /** 话题名回写状态：默认一个话题只命名一次。 */
    topicTitles;
    topicWrites = new KeyedSerialQueue();
    notifier;
    notifyControl;
    /** 子 Agent 监听开关；给函数时每次判定都重读，`/notify subagent on` 改完立即生效。 */
    notifyIncludeSubagent;
    /**
     * @param sendRetryDelaysMs 分片发送退避表；测试可传 `[0]` 关闭等待。
     * @param topicTitleFile 话题名状态文件；缺省只在进程内去重。
     */
    constructor(ctx, store, seen, config, log, onUnauthorized, resolveConfig = () => config, resolvePrivateAccess = () => 'approved', resolveCommandPermissions = () => normalizeCommandPermissions(undefined), deliveryFile, sendRetryDelaysMs = SEND_RETRY_DELAYS_MS, topicTitleFile, notify) {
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
        this.topicTitles = new TopicTitleStore(topicTitleFile);
        this.notifyControl = notify?.control;
        this.notifyIncludeSubagent = notify?.includeSubagent;
        if (notify) {
            this.notifier = new SessionNotifier({
                resolveTarget: () => notify.resolveTarget(),
                isImBound: sessionId => this.router.bindingForSession(sessionId) !== undefined,
                // 解除绑定（/unbind）过的会话保留历史，但用户已表态不要推送。
                isSuppressed: sessionId => this.store.findSession(sessionId)?.detached === true,
                // 等待类通知挂按钮：点了就在 IM 里结算，不用回文字也不用打开网页。
                sendInteractive: (sessionId, text, choices, valid) => this.pushNotifyChoices(() => notify.resolveTarget(), sessionId, text, choices, valid),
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
            onDeliveryStopped: binding => this.streams.reset(`${binding.channelId}:${binding.chatId}`, binding.sessionId),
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
            const merged = { chatId: rest.split(':').slice(1).join(':') || rest, text, kind: rest.startsWith('group:') ? 'group' : 'dm' };
            // 合并窗口回调不在任何请求链路里，必须自兜底，否则 rejection 无人接
            void this.inject(channel, merged, this.takeMergedMessages(key, merged)).catch((error) => {
                const detail = error instanceof Error ? error.message : String(error);
                this.log(`[${channelId}] 合并投递失败: ${detail}`);
                channel.send(merged.chatId, notice(this.ctx, '消息处理失败，请查看本机日志。')).catch(() => undefined);
            });
        });
        const on = this.ctx.on;
        if (typeof on === 'function') {
            for (const kind of ['inserted', 'claimed', 'discarded']) {
                this.disposeEvents.push(on(`agent/inbox/${kind}`, (...args) => {
                    const payload = args[0];
                    if (kind === 'claimed' && Number.isSafeInteger(payload.turn)) {
                        const id = String(payload.agent?.session?.id ?? payload.agent?.id ?? '');
                        this.deferred.claim(id, payload.turn, payload.message?.source?.rpcId ?? payload.message?.id ?? '');
                    }
                    this.progress.inbox(kind, payload);
                }, { global: true }));
            }
            this.disposeEvents.push(on('session/event', (...args) => {
                void this.onSessionEvent(args[0], args[1]);
            }, { global: true }));
            // 新版宿主将增量移出持久化事件；复用同一投递入口的绑定、准入与冷回合检查。
            this.disposeEvents.push(on('agent/assistant-stream', (...args) => {
                const payload = args[0];
                if (!payload?.agent?.session?.id || payload.frame?.type !== 'chunk' || !isAssistantTextDelta(payload.frame.chunk))
                    return;
                void this.onSessionEvent(payload.agent.session, { type: 'assistant/chunk', data: { chunk: payload.frame.chunk } });
            }, { global: true }));
            this.disposeEvents.push(on('session/disposed', (...args) => {
                const id = String(args[0]?.id ?? '');
                if (id === '')
                    return;
                this.cancelSessionInteractions(id);
                void this.router.onHostDisposed(id);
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
            this.disposeEvents.push(on('approval/request', (...args) => {
                const req = args[0];
                const next = args[1];
                return this.onApproval(req, next);
            }, { global: true, prepend: true }));
            this.disposeEvents.push(on('user-questions/request', (...args) => {
                const req = args[0];
                const next = args[1];
                return this.onUserQuestions(req, next);
            }, { global: true, prepend: true }));
            this.disposeEvents.push(on('internal/service', (...args) => {
                if (args[0] === 'userQuestions' && this.installLegacyUserQuestionService(args[1])) {
                    if (this.legacyServiceTimer)
                        clearTimeout(this.legacyServiceTimer);
                    this.legacyServiceTimer = undefined;
                }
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
    attachMappedSessions() {
        return this.router.attachMappedSessions(() => !this.disposed);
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
            const decision = decideAccess({
                userAllowed: this.isAuthorized(channelId, channel, msg),
                kind: msg.kind === 'group' ? 'group' : 'dm',
                addressed: msg.addressed,
            });
            if (decision === 'ignore')
                return;
            if (msg.userId)
                this.chatActors.set(`${channelId}:${msg.kind === 'group' ? 'group' : 'dm'}:${msg.chatId}`, msg.userId);
            if (decision === 'deny') {
                if (!msg.media?.length && await this.answerApproval(channelId, msg, this.approvalVerdict(msg.text)))
                    return;
                await this.rejectUnauthorized(channelId, channel, msg);
                return;
            }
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
                if (reply)
                    await this.deliver(channel, msg.chatId, reply);
                return;
            }
            if (binding && this.questions.has(binding.sessionId)) {
                const actor = this.questionActors.get(binding.sessionId) ?? this.sessionActors.get(binding.sessionId);
                if (actor && msg.userId !== actor) {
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
            this.mergedMessages.set(mergeKey, [...(this.mergedMessages.get(mergeKey) ?? []), msg]);
            const merged = this.merger.ingest(mergeKey, text);
            if (merged.kind === 'flushed' && merged.text) {
                await this.inject(channel, { ...msg, text: merged.text }, this.takeMergedMessages(mergeKey, msg));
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
        return binding?.sessionId === entry.sessionId && decideAccess({ userAllowed: this.isAuthorized(entry.channelId, channel, entry.message), kind: entry.message.kind, addressed: true }) === 'allow';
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
     * `/notify`：查看或调整「非 IM 会话动态」的推送目标与监听范围。
     *
     * 默认目标是机器人主人；`/notify here` 把当前聊天显式设为目标，是因为群聊
     * 和私聊的 openid 不同，用户不该被迫去猜自己的 openid。
     * `subagent` 是监听范围开关（tlnotify 的 `includeSubagent`）：子 Agent 一多会
     * 刷屏，默认只听主会话，想要时再打开。
     */
    notifyCommand(channel, message) {
        return withReplyLocale(this.ctx, () => {
            const control = this.notifyControl;
            const status = control?.status(channel.id);
            if (!control || !status?.supported)
                return replyText('当前账号不支持非 IM 会话推送。');
            const runtime = this.notifier?.status();
            const usage = replyText('用法：/notify；/notify here 把当前聊天设为推送目标；/notify off 关闭；/notify on 开启；/notify subagent on|off 是否监听子 Agent；/notify reset 恢复默认。');
            const parts = message.text.trim().split(/\s+/).slice(1);
            const action = (parts[0] ?? '').toLowerCase();
            if (!action) {
                const target = status.target
                    ? `${status.target.kind === 'group' ? replyText('群聊') : replyText('单聊')} ${status.target.chatId}`
                    : replyText('未设置');
                const lines = [
                    replyText('推送状态：{0}', status.enabled ? replyText('已开启') : replyText('已关闭')),
                    replyText('推送目标：{0}', target),
                    replyText('子 Agent：{0}', status.includeSubagent ? replyText('已监听') : replyText('不监听')),
                ];
                if (runtime?.mode)
                    lines.push(replyText('最近投递：{0}', runtime.mode === 'active' ? replyText('主动推送') : replyText('被动回复')));
                if (runtime?.failure)
                    lines.push(replyText('最近失败：{0}', runtime.failure.reason));
                return [...lines, '', usage].join('\n');
            }
            if (!['here', 'off', 'on', 'reset', 'subagent'].includes(action))
                return usage;
            if (action === 'subagent') {
                const want = (parts[1] ?? '').toLowerCase();
                if (want !== 'on' && want !== 'off') {
                    return replyText('子 Agent 当前：{0}。用法：/notify subagent on 开启；/notify subagent off 关闭（默认关闭，一次任务可能有十几个子 Agent）。', status.includeSubagent ? replyText('已监听') : replyText('不监听'));
                }
                const result = control.set(channel.id, { subagent: want === 'on' });
                if (!result.ok)
                    return replyText('操作失败：{0}', result.error ?? replyText('请查看本机日志。'));
                return want === 'on'
                    ? replyText('已监听子 Agent：子 Agent 的完成与失败也会推送。')
                    : replyText('已停止监听子 Agent：只推主会话的动态。');
            }
            const result = control.set(channel.id, action === 'here'
                ? { chatId: message.chatId, kind: message.kind === 'group' ? 'group' : 'dm', enabled: true }
                : action === 'off' ? { enabled: false }
                    : action === 'on' ? { enabled: true }
                        : { reset: true });
            if (!result.ok)
                return replyText('操作失败：{0}', result.error ?? replyText('请查看本机日志。'));
            return action === 'here' ? replyText('已把当前聊天设为非 IM 会话的推送目标。')
                : action === 'off' ? replyText('已关闭非 IM 会话推送。')
                    : action === 'on' ? replyText('已开启非 IM 会话推送。')
                        : replyText('已恢复默认推送目标。');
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
    async inject(channel, msg, sources = [msg]) {
        if (this.disposed || this.channels.get(channel.id) !== channel)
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
            const title = initialTitle || msg.username || msg.chatId;
            const binding = await this.router.getOrCreate(channel.id, kind, msg.chatId, title);
            if (initialTitle)
                this.router.setTitle(binding.sessionId, initialTitle, 'message');
            const content = [];
            if (msg.text.trim())
                content.push({ type: 'text', text: msg.text.trim() });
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
    /** 子 Agent 是否也推：与 `observe` 里的过滤同一个开关，等待类通知也照它。 */
    watchSubagent() {
        const value = this.notifyIncludeSubagent;
        return (typeof value === 'function' ? value() : value) === true;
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
        const value = text.trim().toLowerCase();
        if (['批准', '同意', 'yes', 'y', 'allow'].includes(value))
            return true;
        if (['拒绝', '不同意', 'no', 'n', 'reject', 'deny'].includes(value))
            return false;
        return undefined;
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
        if (ok)
            await this.channels.get(channelId)?.send(msg.chatId, withReplyLocale(this.ctx, () => allow ? replyText('已批准。') : replyText('已拒绝。')));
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
        // 非 IM 会话：把决定权也接到 IM 上（通知带按钮），按钮挂不上才退回原来的纯提醒。
        if (!sessionId || !this.router.bindingForSession(sessionId)) {
            return await this.bridgeRemoteApproval(req, sessionId, next, currentContract);
        }
        const cancelled = currentContract ? 'cancelled' : { behavior: 'reject' };
        if (req.signal?.aborted)
            return cancelled;
        /**
         * 原生提示与 IM 提示并行，谁先给出结论就用谁。
         *
         * 上游是 prepend + 不调 `next()`：网页上的审批弹窗被整个吞掉，人坐在电脑前看不到。
         * 这里与 tlnotify 一致——先把宿主自己的提示放出来，IM 只是第二条通路；IM 先答时
         * 用 `holdRemoteSignal` 撤掉原生提示，避免两处都挂着一个已经结算的请求。
         */
        const hostSignal = req.signal;
        const releaseHostPrompt = holdRemoteSignal(req);
        const hostSettled = Promise.resolve().then(() => next()).then(value => ({ from: 'host', value }));
        // IM 先答时没人再等宿主那条 promise：提前吞掉拒绝，避免 unhandledRejection。
        hostSettled.catch(() => undefined);
        const hostValue = () => hostSettled.then((result) => result.value);
        const task = async () => {
            if (this.disposed || req.signal?.aborted)
                return cancelled;
            const binding = this.router.bindingForSession(sessionId);
            const channel = binding ? this.channels.get(binding.channelId) : undefined;
            // IM 通路中途消失（解绑、渠道停用）：完全交给原生提示。
            if (!binding || !channel)
                return await hostValue();
            // 只记录真实发言人；不能拿 chatId 冒充用户，否则群聊会把发起者判成外人。
            const knownActor = this.sessionActors.get(sessionId)
                ?? this.chatActors.get(`${binding.channelId}:${binding.kind}:${binding.chatId}`);
            if (knownActor)
                this.sessionActors.set(sessionId, knownActor);
            const prompt = await withReplyLocale(this.ctx, () => this.approvalPrompt(req));
            const wait = this.broker.wait(sessionId, APPROVAL_WAIT_MS, req.signal);
            if (!wait)
                return await hostValue();
            const ticket = this.broker.token(sessionId);
            const delivery = await this.retryInteraction(channel, () => this.deliverInteraction(channel, binding.chatId, prompt, req.signal, {
                sessionId, message: { chatId: binding.chatId, userId: knownActor ?? binding.chatId, kind: binding.kind, text: '', messageId: this.interactionMessageIds.get(sessionId) },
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
                return await hostValue();
            }
            this.broker.activate(sessionId);
            const winner = await Promise.race([
                hostSettled,
                wait.then(verdict => ({ from: 'im', verdict })),
            ]);
            if (winner.from === 'host') {
                // 网页上已经答了：把 IM 里挂着的提示收掉，别让两处都在等同一个请求。
                this.broker.cancel(sessionId);
                if (delivery.deliveredAny)
                    await this.announceSettledInWeb(channel, binding.chatId, '审批');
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
            if (winner.verdict === 'timeout') {
                // 超时只是不再收 IM 回答；原生提示还在，继续等它。
                if (delivery.deliveredAny && !this.disposed)
                    await this.announceApprovalTimedOut(channel, binding.chatId);
                return await hostValue();
            }
            // 其余（undefined）＝ IM 等待被取消：渠道重载、会话销毁或请求被中止。
            // 整个审批作废，原生提示也一并撤掉。
            releaseHostPrompt();
            return cancelled;
        };
        try {
            return await this.runInteraction(sessionId, task, hostSignal, () => cancelled);
        }
        finally {
            // 还原 signal：request 对象可能被调用方复用，不能把这一次的控制器留在上面。
            try {
                req.signal = hostSignal;
            }
            catch { /* 只读字段，本来就没换成功 */ }
        }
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
        if (this.isSubagentRequest(req) && !this.watchSubagent()) {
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
    async onUserQuestions(req, next) {
        const rawSessionId = req.agent?.session?.id ?? req.agent?.id;
        const sessionId = rawSessionId ? String(rawSessionId) : '';
        // 同理：非 IM 会话的问题只在 IM 里提醒，回答仍回网页做。
        if (!sessionId || !this.router.bindingForSession(sessionId)) {
            // 子 Agent 的提问也不推：与审批、回合收口同一个开关。
            if (sessionId && !(this.isSubagentRequest(req) && !this.watchSubagent())) {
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
        const actor = this.sessionActors.get(sessionId) ?? (initialBinding ? this.chatActors.get(`${initialBinding.channelId}:${initialBinding.kind}:${initialBinding.chatId}`) : undefined);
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
            if (actor)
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
        const toolName = req.toolName?.trim() || '工具操作';
        const lines = [
            replyText('DeepSeek Harness 需要你的审批：'),
            '',
            replyText('工具：{0}', toolName),
        ];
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
        const args = event?.data?.arguments;
        let rendered = '';
        try {
            rendered = typeof args === 'string' ? args : args === undefined ? '' : JSON.stringify(args, null, 2);
        }
        catch {
            rendered = '';
        }
        if (rendered.trim() && rendered.length <= 6_000 && (!event?.data?.name || event.data.name === toolName)) {
            lines.push(replyText('操作参数：'), rendered);
        }
        else {
            lines.push(replyText('参数暂时无法读取。可在网页或这里批准或拒绝。'));
        }
        const reason = req.reason?.trim();
        if (reason)
            lines.push(replyText('原因：{0}', reason));
        lines.push('', replyText('请精准回复「批准」或「拒绝」（也支持：同意 / 不同意 / yes / allow / no / reject）。'));
        // IM 只是并行通路：这里到期只是不再收回答，网页上的原生提示还在。
        lines.push(replyText('在此 {0} 分钟内未回复，这里将不再接受回答；网页上的提示仍然有效。', APPROVAL_WAIT_MS / 60_000));
        return lines.join('\n');
    }
    onSessionEvent(session, event) {
        const id = String(session.id ?? '');
        // 非 IM 会话的动态在这里收口；已有 IM 绑定的会话继续走下面的被动回复。
        this.notifier?.observe(session, event);
        if (event.type === 'turn/start' && Number.isSafeInteger(event.data?.turn)) {
            if (this.observedTurns.size >= 1024)
                this.observedTurns.delete(this.observedTurns.keys().next().value);
            this.observedTurns.set(id, event.data.turn);
        }
        if (event.type === 'user/message' && this.observedTurns.has(id))
            this.deferred.claim(id, this.observedTurns.get(id), event.data?.source?.rpcId ?? event.data?.id ?? '');
        const turn = event.data?.turn ?? this.observedTurns.get(id);
        if (['assistant/chunk', 'assistant/message', 'turn/end'].includes(event.type ?? '') && this.deferred.coldTurn(id, turn))
            return Promise.resolve();
        const tracked = this.deferred.turnEntries(id, turn);
        const binding = this.router.bindingForSession(id);
        const channel = binding && this.channels.get(binding.channelId);
        const unavailable = !!channel?.canDeliverDeferred && !channel.canDeliverDeferred();
        const invalid = tracked.some(entry => entry.status === 'blocked' || !this.validDelivery(entry));
        if (invalid)
            for (const entry of tracked)
                if (entry.status !== 'sent')
                    this.deferred.patch(entry.id, { status: 'blocked' });
        const skip = (unavailable || invalid) && ['assistant/chunk', 'assistant/message', 'turn/end'].includes(event.type ?? '');
        const trackedEnd = event.type === 'turn/end' && this.progress.hasTurn(id, event.data?.turn);
        this.progress.event(id, event);
        const outcome = { ok: !skip, content: false };
        const work = skip ? Promise.resolve() : this.processSessionEvent(session, event, outcome, trackedEnd);
        if (event.type === 'assistant/message' && event.surfaceOp === 'append') {
            this.progress.delivery(id, event.data?.turn, work.then(() => !outcome.ok ? (outcome.definite ? 'rejected' : false) : outcome.content ? true : undefined, () => false));
        }
        return work.catch(error => { this.log(`[im-progress] 会话回复失败: ${error instanceof Error ? error.name : 'Error'}`); });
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
        if (event.type === 'assistant/chunk' && channel.beginReply && isAssistantTextDelta(chunk)) {
            markAttempt();
            // 事件回调不在请求链路里，流式更新失败必须自兜底，避免 unhandled rejection
            void this.streams.onTextDelta(streamKey, chunk.text, () => channel.beginReply(binding.chatId).catch(() => undefined), sessionId)
                .catch((error) => {
                this.log(`[${channel.id}] 流式更新失败: ${error instanceof Error ? error.message : String(error)}`);
            });
            return;
        }
        if (event.type === 'turn/end') {
            const reason = event.data?.reason;
            this.log(`[${channel.id}] 回合结束 ${sessionId}: ${reason?.kind ?? 'ok'}`);
            const failure = imTurnFailure(reason);
            if (failure && !trackedEnd) {
                const detail = imTurnFailureDetail(reason);
                this.log(`[${channel.id}] 回合${failure} ${sessionId}: ${detail || '无原因'}`);
                const failed = [notice(this.ctx, IM_TURN_FAILURE_HEAD[failure]), ...(detail ? [notice(this.ctx, '原因：{0}', detail)] : [])].join('\n\n');
                const taken = await this.streams.take(streamKey, sessionId);
                if (taken.invalidated || !stillDeliverable())
                    return;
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
            return;
        }
        if (event.type === 'assistant/message') {
            let stopped = false;
            try {
                const text = assistantText(event.data?.message?.content, channel.skipInterimText);
                if (text === undefined) {
                    this.log(`[${channel.id}] 跳过含工具调用的中间叙述 ${sessionId}`);
                    return;
                }
                const taken = await this.streams.take(streamKey, sessionId);
                stopped = !!taken.invalidated || !stillDeliverable();
                if (stopped)
                    return;
                if (taken.stream) {
                    const finalText = text || taken.text;
                    if (finalText) {
                        outcome.content = true;
                        markAttempt();
                        let delivered = true;
                        try {
                            await taken.stream.finish(finalText);
                        }
                        catch (error) {
                            // 请求可能已经到达渠道，不能自动补一份重复回复。
                            this.log(`[${channel.id}] 流式收口结果未知，请通过 /delivery 查询: ${error instanceof Error ? error.message : String(error)}`);
                            delivered = false;
                            outcome.ok = false;
                            this.streams.markDelivered(streamKey, sessionId);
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
                    this.log(`[${channel.id}] 准备回复 ${sessionId}，长度 ${text.length}`);
                    const delivered = await this.deliver(channel, binding.chatId, text, outcome);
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
    /** 正常交付保持安静；仅异常结果追加必要文字提示。 */
    async notifyCompletion(result) {
        if (result.status === 'completed')
            return;
        const status = result.status;
        const first = result.items[0];
        if (!first)
            return;
        const { channel, message } = first;
        const valid = () => {
            const current = this.router.lookup(channel.id, message.kind ?? 'dm', message.chatId);
            return !this.disposed && this.channels.get(channel.id) === channel && current?.sessionId === result.sessionId
                && (message.kind === 'group' || this.isAuthorized(channel.id, channel, message))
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
                error: replyText('本次处理失败，已返回的内容保留。请查看会话状态，或补充要求后重试。'),
                cancelled: result.reasonKind === 'max-tokens'
                    ? replyText('本次处理已达到输出长度上限，已返回的内容保留。可发送「继续」接续生成。')
                    : replyText('本次处理已停止，已返回的内容保留。可直接发消息继续。'),
                'delivery-failed': replyText('本次处理已结束，但部分回复或文件未能发送。查看交付记录：/delivery；完整结果和文件请在网页查看，不会自动重复执行任务。'),
            })[status];
            if (!valid())
                return;
            if (result.status === 'error' || result.status === 'cancelled' || result.status === 'empty') {
                for (const entry of this.deferred.list(channel.id, message))
                    if (entry.sessionId === result.sessionId && entry.turn === result.turn && entry.status === 'waiting') {
                        this.deferred.patch(entry.id, { status: 'unknown' });
                        terminalIds.push(entry.id);
                    }
                const taken = await this.streams.take(`${channel.id}:${message.chatId}`, result.sessionId);
                if (!valid())
                    return;
                if (taken.stream) {
                    const body = text;
                    // 复用已有回复流发送异常说明；收口结果不明时不重复发送。
                    await taken.stream.finish([taken.text, body].filter(Boolean).join('\n\n'));
                    return true;
                }
            }
            const outcome = { ok: true };
            await this.deliver(channel, message.chatId, text, outcome);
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
    deliverQuestionInteraction(sessionId, channel, chatId, question, signal) {
        let tracked;
        const current = this.questions.current(sessionId);
        const binding = this.router.bindingForSession(sessionId);
        const actor = this.questionActors.get(sessionId) ?? this.sessionActors.get(sessionId) ?? (binding ? this.chatActors.get(`${binding.channelId}:${binding.kind}:${binding.chatId}`) : undefined) ?? (binding?.kind === 'dm' ? chatId : undefined);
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
        if (first.status !== 'failed')
            return first;
        this.log(`[${channel.id}] 交互提示发送失败，重试一次`);
        return deliver();
    }
    /** 交互提示必须完整送达；任一分片失败或取消就不能继续在 IM 中收集决定。 */
    async deliverInteraction(channel, chatId, text, signal, interactive) {
        let deliveredAny = false;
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
                        return { status: 'failed', deliveredAny };
                    }
                }
            }
            const body = overflow > 0 ? (interactive.cardText ?? text).slice(-cardRoom) : (interactive.cardText ?? text);
            const result = await withReplyLocale(this.ctx, () => this.choices.show(channel, interactive.message, body, interactive.choices, interactive.sessionId, interactive.valid, replyText('点击按钮或按提示回复文字。')));
            if (!result)
                return { status: signal?.aborted ? 'aborted' : 'delivered', deliveredAny: true };
        }
        for (const chunk of splitText(tail, channel.maxMessageLength)) {
            if (signal?.aborted)
                return { status: 'aborted', deliveredAny };
            try {
                await channel.send(chatId, chunk);
                deliveredAny = true;
                this.log(`[${channel.id}] 已投递交互 ${chatId}，长度 ${chunk.length}`);
            }
            catch (error) {
                this.log(`[${channel.id}] 交互提示发送失败: ${error instanceof Error ? error.message : String(error)}`);
                return { status: 'failed', deliveredAny };
            }
            if (signal?.aborted)
                return { status: 'aborted', deliveredAny };
        }
        return { status: 'delivered', deliveredAny };
    }
}
//# sourceMappingURL=gateway.js.map