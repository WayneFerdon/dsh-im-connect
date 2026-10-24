/** QQ 开放平台机器人：官方 WebSocket 网关，不是个人 QQ 号。 */
import { channelNotice, localizeReason } from '../engine/command-locale.js';
import { NotificationUnavailable } from '../engine/types.js';
import { ChoiceSendError, choiceSendError } from '../engine/choice-delivery.js';
import { timeoutSignal } from '../engine/abort.js';
import { splitText } from '../engine/split.js';
import { diagnosticJson, probe, requireDiagnostic } from './diagnostics.js';
import { validateAdditionalImageHosts } from './image-host-policy.js';
import { KeyedSerialQueue } from '../engine/keyed-queue.js';
import { MAX_CHANNEL_IMAGES, channelImageFailureReason, channelImageDownloadHost, requestChannelBytes, imageMedia, fileMedia } from './channel-image-download.js';
import { afterPartialDelivery, DeliveryRejected } from '../engine/deferred-delivery.js';
import { isQqMarkdownRejection, prepareQqMarkdown, QQ_MARKDOWN_MAX_CODEPOINTS, readQqErrCode, toQqPlainText, clampQqMarkdown } from './qq-markdown.js';
const TOKEN_URL = 'https://bots.qq.com/app/getAppAccessToken';
const API = 'https://api.sgroup.qq.com';
const GATEWAY_PATH = '/gateway';
const GROUP_AND_C2C_INTENT = 1 << 25;
/** INTERACTION（1<<26）：不订阅就收不到按钮回调。 */
const INTERACTION_INTENT = 1 << 26;
/**
 * QQ 内联键盘：官方上限 5 行、每行 5 个，label 上限取 20（超过平台会拒收）。
 *
 * 行宽由最宽的按钮决定——短标签可以排到 5 列，长标签只能排 2~3 列，容量因此是
 * 动态的：`maxButtonsFor` 按实际按钮文本算，菜单分页据此切页，不会再出现「切了
 * 25 个却只能放下 10 个」的整卡降级。
 */
const QQ_KEYBOARD_ROWS = 5;
const QQ_KEYBOARD_COLUMNS = 5;
const QQ_KEYBOARD_MAX_BUTTONS = 25;
const QQ_BUTTON_LABEL_MAX = 20;
/**
 * 单列按钮独占一整行，宽度是 5 列按钮的近 5 倍，「名称 + 路径」「provider/model 名称」
 * 这类长文本才有意义——官方对 label 的字数说明是「最多 10 字符」，实测 20 字符照常渲染，
 * 整行按钮放宽到 40；真被平台拒收时整卡降级为文字列表，不会丢信息。
 */
const QQ_BUTTON_LABEL_WIDE = 40;
function qqKeyboardColumns(width) {
    if (width <= 6)
        return 5;
    if (width <= 10)
        return 4;
    if (width <= 14)
        return 3;
    return 2;
}
function qqKeyboardWidth(labels) {
    return labels.reduce((width, label) => Math.max(width, [...label].length), 0);
}
/** 卡片指定列数时按它排（单列给长 id 列表用），否则按最宽按钮自适应。 */
function qqKeyboardPerRow(labels, columns) {
    if (Number.isFinite(columns) && columns >= 1)
        return Math.min(Math.round(columns), QQ_KEYBOARD_COLUMNS);
    return qqKeyboardColumns(Math.min(qqKeyboardWidth(labels), QQ_BUTTON_LABEL_MAX));
}
function qqKeyboardCapacity(labels, columns) {
    return Math.min(QQ_KEYBOARD_MAX_BUTTONS, qqKeyboardPerRow(labels, columns) * QQ_KEYBOARD_ROWS);
}
const MAX_MESSAGE_IMAGE_BYTES = 20 * 1024 * 1024;
const MAX_QQ_QUOTE_CHARS = 8000;
const MAX_QQ_QUOTE_ELEMENTS = 100;
/** 被动回复窗口：官方 5 分钟，留 30 秒余量，避免正好卡在边界上被平台拒绝。 */
const PASSIVE_REPLY_WINDOW_MS = 4.5 * 60_000;
/**
 * 同一条入站消息的被动回复上限：官方 5 次，这里留一次余量。
 * 超限后只能主动推送，否则平台会静默去重或直接报错。
 */
const PASSIVE_REPLY_LIMIT = 4;
/**
 * 按钮回调的回执推迟多久（毫秒）。
 *
 * 官方：同一个 interaction_id 只能回应一次——要么 `PUT /interactions/{id}` 回执，
 * 要么带着 `event_id` 发一条被动消息（官方把后者也列为「对事件的回复」）。先 PUT
 * 会把 event_id 消耗掉，此后再发消息一律 40034025「请求参数event_id无效」，点按钮
 * 就变成彻底没反应。所以回执延后：引擎在这个窗口里回了话，就用 event_id 把内容
 * 发出去（既回应事件又送到内容）；一直没话说才 PUT 兜底，客户端不会一直转圈。
 */
const INTERACTION_ACK_DELAY_MS = 2_500;
/**
 * event_id 的可用窗口。
 *
 * 官方：单聊被动消息 60 分钟 4 次、群聊 5 分钟 5 次。卡片本身 15 分钟有效，取小。
 */
const INTERACTION_EVENT_WINDOW_MS = 15 * 60_000;
/** 平台说「你引用的 msg_id / event_id 不能用」的错误码与措辞。 */
const INVALID_REFERENCE_CODES = new Set([40034025]);
const INVALID_REFERENCE_TEXT = /(?:event_id|msg_id)\s*无效|invalid\s+(?:event_id|msg_id)/i;
/** 被动引用的 msg_id / event_id 已经过期或被用掉：换一条通路即可，不是内容问题。 */
export function isQqInvalidReference(error) {
    if (!error || typeof error !== 'object')
        return false;
    const errCode = error.errCode;
    if (typeof errCode === 'number' && INVALID_REFERENCE_CODES.has(errCode))
        return true;
    const message = error instanceof Error ? error.message : '';
    return INVALID_REFERENCE_TEXT.test(message);
}
/** 平台说明「主动消息没有权限 / 额度已用完」的官方错误码。 */
const PROACTIVE_REJECT_CODES = new Set([11244, 22009]);
/** 错误文本里的主动推送拒绝信号；不同接口对同一件事的措辞并不统一。 */
const PROACTIVE_REJECT_TEXT = /allow.?proactive|proactive|主动消息|主动发送|主动推送|robot.*(?:disabled|closed)|11244|22009/i;
/**
 * 平台是否明确拒绝「主动推送」。
 *
 * 只认官方错误码或措辞：普通 403 也可能只是机器人自身权限不足，超时和断网更
 * 不代表没有主动消息权限。把它们当拒绝，会让通知在无关故障时白白降级到一条
 * 大概率也已过期的被动回复上。
 */
export function isQqProactiveRejection(error) {
    if (!error || typeof error !== 'object')
        return false;
    const errCode = error.errCode;
    if (typeof errCode === 'number' && PROACTIVE_REJECT_CODES.has(errCode))
        return true;
    const message = error instanceof Error ? error.message : '';
    return PROACTIVE_REJECT_TEXT.test(message);
}
/** QQ 入站文本统一换行，不改正文的多行结构。 */
function normalizeQqNewlines(text) {
    return text.replace(/\x0d\n?/g, '\n');
}
export function cleanQqText(text) {
    return normalizeQqNewlines(text).replace(/<@!?\w+>/g, '').replace(/^\s*@\S+\s+/, '').trim();
}
/** 仅识别完整的 QQ 引用展开模板，保留直接正文及其中的换行。 */
function directQqQuoteText(content) {
    // 先在线性扫描中识别完整来源，再限制输出；预切窗口会漏掉类型标记或第二条顶层消息。
    const text = normalizeQqNewlines(content).trim();
    // 多条顶层消息可能是聊天记录或合并转发，不能按单条引用静默丢弃后续正文。
    // 原文回退同样受总预算限制；只保证外层引用闭合，不保证原文行或括号语法在截断后完整。
    if (/\n=== 消息 \d+ ===(?:\n|$)/.test(text))
        return text;
    // 已统一为 LF；要求完整的外层标记，避免误删普通正文中的标签。
    const match = /^=== 消息 1 ===\n\[消息内容\][ \t]?([\s\S]*?)\n\[消息类型\][ \t]*引用消息[ \t]*(?:\n\[关联消息\](?:\n|$)|$)/.exec(text);
    return match ? (match[1] ?? '').trim() : text;
}
/** 按 UTF-16 字符预算裁正文或作者名，避免截断 emoji 的代理对。 */
function sliceQqQuoteText(text, limit) {
    let end = Math.min(text.length, limit);
    const last = text.charCodeAt(end - 1);
    if (end < text.length && last >= 0xd800 && last <= 0xdbff)
        end--;
    return text.slice(0, end);
}
/** 从 QQ 消息的 msg_elements 中提取引用内容，格式为 [引用 作者: 内容]。 */
export function extractQqQuote(elements) {
    if (!elements?.length)
        return '';
    const quotes = [];
    const omitted = elements.length > MAX_QQ_QUOTE_ELEMENTS ? '[部分引用已省略]' : '';
    let size = 0;
    let emptyNestedSeen = false;
    let foldedEmpty = 0;
    for (const el of elements.slice(0, MAX_QQ_QUOTE_ELEMENTS)) {
        // 引用是原文，不复用 cleanQqText，以免删除合法的 @ 提及。
        let text = el.content ? directQqQuoteText(el.content) : '';
        // 子元素是被引用消息的历史引用，不继续展开，避免引用链持续增长。
        if (!text && el.attachments?.length) {
            const names = el.attachments.slice(0, MAX_QQ_QUOTE_ELEMENTS).map(a => sliceQqQuoteText(normalizeQqNewlines(a.filename || (a.content_type?.startsWith('image/') ? '图片' : '文件')), MAX_QQ_QUOTE_CHARS)).join(', ');
            text = `[${names}]`;
        }
        // 仅折叠无作者信息的空历史容器；附件、明确空消息和真实正文不按内容去重。
        const emptyNested = !text && !!el.msg_elements?.length && !Object.values(el.author ?? {}).some(Boolean);
        if (emptyNested) {
            if (emptyNestedSeen) {
                foldedEmpty++;
                continue;
            }
            emptyNestedSeen = true;
        }
        // 首个空直接引用仍是有效引用，保留占位，不能用历史正文冒充它。
        if (!text)
            text = '（无文字）';
        const author = el.author?.username ? ` ${sliceQqQuoteText(normalizeQqNewlines(el.author.username), 80)}` : '';
        const prefix = `[引用${author}: `;
        // 只保留足以判断超限的正文前缀，避免给超长原文再创建完整包装副本。
        text = sliceQqQuoteText(text, MAX_QQ_QUOTE_CHARS + 1);
        quotes.push({ prefix, text });
        size += prefix.length + text.length + 1 + (quotes.length > 1 ? 2 : 0);
        if (size > MAX_QQ_QUOTE_CHARS)
            break;
    }
    // 提示参与总预算；只裁正文，绝不从中间裁掉引用标签或上一条的闭合括号。
    const extraNotices = [foldedEmpty ? `[另有 ${foldedEmpty} 条无文字引用已折叠]` : '', omitted].filter(Boolean).join('\n');
    const budget = MAX_QQ_QUOTE_CHARS - (extraNotices ? extraNotices.length + 2 : 0);
    const notices = [size > budget ? '[引用内容过长，已截断]' : '', extraNotices].filter(Boolean).join('\n');
    const contentBudget = MAX_QQ_QUOTE_CHARS - (notices ? notices.length + 2 : 0);
    const rendered = [];
    let used = 0;
    for (const { prefix, text } of quotes) {
        const separator = rendered.length ? 2 : 0;
        const quote = `${prefix}${text}]`;
        if (used + separator + quote.length <= contentBudget) {
            rendered.push(quote);
            used += separator + quote.length;
        }
        else {
            const room = contentBudget - used - separator - prefix.length - 1;
            if (room > 1)
                rendered.push(`${prefix}${sliceQqQuoteText(text, room - 1)}…]`);
            break;
        }
    }
    return [rendered.join('\n\n'), notices].filter(Boolean).join('\n\n');
}
/** 挂上 HTTP 状态和官方 err_code。不要写到 `code`：超时错误自带的 `code` 是 23，不是业务拒绝。 */
function qqRequestError(message, detail) {
    return Object.assign(new Error(message), detail);
}
const IMAGE_EXTENSIONS = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp']);
const VIDEO_EXTENSIONS = new Set(['.mp4']);
function matchesBytes(data, offset, bytes) {
    if (data.length < offset + bytes.length)
        return false;
    return bytes.every((byte, index) => data[offset + index] === byte);
}
function matchesAscii(data, offset, text) {
    if (data.length < offset + text.length)
        return false;
    for (let index = 0; index < text.length; index += 1)
        if (data[offset + index] !== text.charCodeAt(index))
            return false;
    return true;
}
/** 与 channel-image-download.ts 的入站嗅探保持同一套魔数判据；这里对未知内容返回 false 而不抛错。 */
function qqImageBytes(data) {
    return matchesBytes(data, 0, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
        || matchesBytes(data, 0, [0xff, 0xd8, 0xff])
        || matchesAscii(data, 0, 'GIF87a') || matchesAscii(data, 0, 'GIF89a')
        || (matchesAscii(data, 0, 'RIFF') && matchesAscii(data, 8, 'WEBP'));
}
/** QQ 富媒体上传的 file_type：1 图片、2 视频、4 文件。先看魔数再看扩展名，因为文件可能被改名。 */
export function qqUploadFileType(name, data) {
    if (qqImageBytes(data))
        return 1;
    if (matchesAscii(data, 4, 'ftyp'))
        return 2;
    const dot = name.lastIndexOf('.');
    const extension = dot < 0 ? '' : name.slice(dot).toLowerCase();
    if (IMAGE_EXTENSIONS.has(extension))
        return 1;
    if (VIDEO_EXTENSIONS.has(extension))
        return 2;
    return 4;
}
/** 富媒体上传被业务拒绝时允许退回 file_type: 4；频率限制（429，请求未被受理）与取消不能重发。 */
function qqMediaFallbackAllowed(error) {
    if (error instanceof DeliveryRejected)
        return false;
    return !(error instanceof Error && error.name === 'AbortError');
}
export function createQqChannel(config, log) {
    const additionalImageHosts = validateAdditionalImageHosts(config.additionalImageHosts);
    const trustedMediaHosts = new Set(['multimedia.nt.qq.com', 'multimedia.nt.qq.com.cn', 'gchat.qpic.cn', ...additionalImageHosts]);
    const appId = config.appId?.trim();
    const appSecret = config.appSecret?.trim();
    if (!appId || !appSecret)
        return undefined;
    let handler;
    let ws;
    let heartbeat;
    let reconnectTimer;
    let stableTimer;
    let reconnectAttempts = 0;
    let stopped = false;
    /**
     * 按钮回调 intent 是否可用。
     *
     * 个别机器人没有 INTERACTION 权限，带上 1<<26 会让网关直接以 4013/4014 断开；
     * 那样连原来的文字对话都没了。遇到这两类关闭码就摘掉该 bit 重连，按钮退化为
     * 文字编号，其余功能不受影响。
     */
    let interactionIntentEnabled = true;
    let seq = null;
    let accessToken = '';
    // 提前 5 分钟刷新；WebSocket 靠心跳可长期在线，不主动换 token 会在两小时后全线 401
    let tokenExpireAt = 0;
    let statusText = '未连接';
    let lifecycle;
    let markdownDisabled = false;
    const targets = new Map();
    /** 每个聊天最近一次未结算的按钮回调；结算完就删，定时器不常驻。 */
    const interactions = new Map();
    function scheduleReconnect() {
        if (stopped || reconnectTimer)
            return;
        const delay = Math.min(3000 * (2 ** reconnectAttempts), 60_000);
        reconnectAttempts += 1;
        log(`[qq] ${Math.ceil(delay / 1000)}s 后重连`);
        reconnectTimer = setTimeout(() => {
            reconnectTimer = undefined;
            void connect().catch((err) => {
                statusText = '重连失败';
                log(`[qq] 重连失败: ${err instanceof Error ? err.message : String(err)}`);
                scheduleReconnect();
            });
        }, delay);
    }
    async function ensureToken() {
        if (accessToken && Date.now() < tokenExpireAt)
            return;
        const res = await fetch(TOKEN_URL, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ appId, clientSecret: appSecret }),
            signal: timeoutSignal(30_000, lifecycle?.signal),
        });
        const body = await res.text();
        let data;
        try {
            data = JSON.parse(body);
        }
        catch {
            throw new Error(`qq getAppAccessToken: HTTP ${res.status} ${body.slice(0, 200)}`);
        }
        if (!res.ok || !data.access_token) {
            throw new Error(`qq getAppAccessToken: HTTP ${res.status} ${data.message ?? 'no token'}`);
        }
        accessToken = data.access_token;
        const ttl = Math.max(60, (data.expires_in ?? 7200) - 300);
        tokenExpireAt = Date.now() + ttl * 1000;
    }
    async function qqFetch(path, init) {
        const requestLifecycle = lifecycle;
        const request = () => {
            requestLifecycle?.signal.throwIfAborted();
            return fetch(`${API}${path}`, {
                ...init,
                headers: {
                    Authorization: `QQBot ${accessToken}`,
                    'content-type': 'application/json',
                    ...(init?.headers ?? {}),
                },
                signal: AbortSignal.any([timeoutSignal(init?.signal ? 120_000 : 30_000, requestLifecycle?.signal), ...(init?.signal ? [init.signal] : [])]),
            });
        };
        await ensureToken();
        let res = await request();
        if (res.status === 401) {
            // token 可能被吊销或时钟漂移提前过期：清缓存强制重取后再试一次
            accessToken = '';
            tokenExpireAt = 0;
            await ensureToken();
            res = await request();
        }
        if (!res.ok) {
            const body = await res.text().catch(() => '');
            const errCode = readQqErrCode(body);
            const detail = { status: res.status, ...(errCode !== undefined ? { errCode } : {}) };
            const message = `qq ${path}: HTTP ${res.status} ${body.slice(0, 200)}`;
            // 官方定义 429 为频率限制：请求未被受理，重发不会重复。
            throw res.status === 429 ? Object.assign(new DeliveryRejected(message), detail) : qqRequestError(message, detail);
        }
        const data = await res.json();
        const errCode = readQqErrCode(data);
        if (errCode !== undefined && errCode !== 0) {
            throw qqRequestError(`qq request rejected: err_code=${errCode}`, { errCode });
        }
        return data;
    }
    function remember(chatId, kind, messageId) {
        const prev = targets.get(chatId);
        // 换了一条入站消息就是新的被动回复配额；同一条消息的重复投递不清零。
        const rotated = Boolean(messageId) && messageId !== prev?.lastMsgId;
        targets.set(chatId, {
            kind,
            lastMsgId: messageId || prev?.lastMsgId,
            ...(messageId ? { lastInboundAt: Date.now() } : prev?.lastInboundAt !== undefined ? { lastInboundAt: prev.lastInboundAt } : {}),
            passiveReplies: rotated ? 0 : prev?.passiveReplies ?? 0,
            seq: prev?.seq ?? 0,
        });
    }
    /**
     * 记住按钮回调的 event_id，并安排兜底回执。
     *
     * 卡片 15 分钟有效，而入站消息的被动窗口只有 5 分钟；点旧卡片的回复要靠它。
     * 不改动 lastMsgId：正常消息回复仍优先用 msg_id，它更稳定。
     */
    function openInteraction(chatId, eventId) {
        // 上一条交互还没回应就来了新的：先把它兜底回掉，别让前一个按钮一直转圈。
        closeInteraction(chatId);
        if (!eventId)
            return;
        const state = { id: eventId, at: Date.now(), replies: 0, answered: false };
        state.timer = setTimeout(() => { acknowledge(state); }, INTERACTION_ACK_DELAY_MS);
        interactions.set(chatId, state);
    }
    /** 用 PUT 回执回应这次交互；回执与带 event_id 发消息只能选一个。 */
    function acknowledge(state) {
        if (state.answered)
            return;
        state.answered = true;
        if (state.timer) {
            clearTimeout(state.timer);
            state.timer = undefined;
        }
        void acknowledgeInteraction(state.id);
    }
    /** 消息已经借 event_id 发出去了：这次交互就算回应过，不用再 PUT。 */
    function settleInteraction(chatId) {
        const state = interactions.get(chatId);
        if (!state || state.answered)
            return;
        state.answered = true;
        if (state.timer) {
            clearTimeout(state.timer);
            state.timer = undefined;
        }
    }
    /** 这条 event_id 用不了了：收摊并兜底回执，避免客户端一直转圈。 */
    function closeInteraction(chatId) {
        const state = interactions.get(chatId);
        if (!state)
            return;
        interactions.delete(chatId);
        acknowledge(state);
    }
    /** 3 秒内必须回应，否则客户端一直转圈；回执失败只记日志，不能影响决定本身。
     *
     * 只在「没有借 event_id 发出消息」时兜底使用：两者共用同一个 interaction_id。
     */
    async function acknowledgeInteraction(id) {
        if (!id)
            return;
        try {
            await qqFetch(`/interactions/${encodeURIComponent(id)}`, { method: 'PUT', body: JSON.stringify({ code: 0 }) });
        }
        catch (error) {
            log(`[qq] 按钮回执失败: ${error instanceof Error ? error.message : String(error)}`);
        }
    }
    /**
     * 用户点了卡片按钮。
     *
     * QQ 只推 `INTERACTION_CREATE`，把按钮的 data 原样带回来；这里把它翻译成一条
     * 带 actionToken 的空消息交给引擎，后续由 ChoiceStore 校验账号、聊天、操作者
     * 与会话——不在渠道层自己判权，避免和引擎的白名单出现两套标准。
     */
    async function receiveInteraction(event) {
        // 只认消息按钮（11）；快捷菜单、点赞、授权等事件不需要也不是我们能处理的。
        if (!event || event.type !== 11)
            return;
        const isGroup = event.scene === 'group' || event.chat_type === 1;
        const chatId = isGroup ? `g:${event.group_openid ?? ''}` : (event.user_openid ?? '');
        const userId = isGroup ? (event.group_member_openid ?? '') : (event.user_openid ?? '');
        const token = event.data?.resolved?.button_data ?? '';
        // 先登记事件再交给引擎：回执延后到 INTERACTION_ACK_DELAY_MS，期间引擎若回了话就
        // 用 event_id 发送（本身就是对事件的回应）；一直没话说才由定时器 PUT 兜底。
        openInteraction(chatId, event.id);
        if (!chatId || !userId || !token) {
            log('[qq] 按钮回调缺少目标或数据，已确认但不再处理');
            return;
        }
        await handler?.({
            chatId,
            userId,
            text: '',
            actionToken: token,
            kind: isGroup ? 'group' : 'dm',
            addressed: true,
            context: {
                ...(event.id ? { interactionId: event.id } : {}),
                ...(event.data?.resolved?.button_id ? { buttonId: event.data.resolved.button_id } : {}),
            },
        });
    }
    /**
     * 可供回退的被动回复 msg_id。
     *
     * 只有在窗口内、且这条入站消息的配额没用完时才返回：过期的 msg_id 发出去也
     * 会被平台拒绝，提前判断能把「没有通路」和「发失败」分开。
     */
    function passiveReplyId(chatId) {
        const target = targets.get(chatId);
        if (!target?.lastMsgId || target.lastInboundAt === undefined)
            return undefined;
        if (Date.now() - target.lastInboundAt > PASSIVE_REPLY_WINDOW_MS)
            return undefined;
        if (target.passiveReplies >= PASSIVE_REPLY_LIMIT)
            return undefined;
        return target.lastMsgId;
    }
    /**
     * 还能用来发被动消息的那条按钮回调 event_id。
     *
     * 已经 PUT 回执过的（或回复次数用尽的）就不能再用了——回执与发消息是同一份额度。
     */
    function usableEventId(chatId) {
        const state = interactions.get(chatId);
        if (!state)
            return undefined;
        if (state.answered || Date.now() - state.at > INTERACTION_EVENT_WINDOW_MS) {
            closeInteraction(chatId);
            return undefined;
        }
        if (state.replies >= PASSIVE_REPLY_LIMIT)
            return undefined;
        return state.id;
    }
    /** 记一次 event_id 用量；配额按官方的每条事件 4~5 次留余量。 */
    function noteEventReply(chatId) {
        const state = interactions.get(chatId);
        if (state)
            state.replies += 1;
    }
    async function connect() {
        if (stopped)
            return;
        await ensureToken();
        if (stopped)
            return;
        const { url } = await qqFetch(GATEWAY_PATH);
        if (!url)
            throw new Error('qq gateway: missing websocket url');
        if (stopped)
            return;
        const socket = new WebSocket(url);
        ws = socket;
        statusText = '连接中';
        socket.onopen = () => {
            if (ws === socket)
                statusText = '等待网关握手';
        };
        const generation = lifecycle;
        const socketLifetime = new AbortController();
        const mediaSignal = generation ? AbortSignal.any([generation.signal, socketLifetime.signal]) : socketLifetime.signal;
        const current = () => !stopped && lifecycle === generation && ws === socket;
        const incoming = new KeyedSerialQueue();
        socket.onmessage = (ev) => {
            if (!current())
                return;
            let payload;
            try {
                payload = JSON.parse(String(ev.data));
            }
            catch {
                log('[qq] 收到无法解析的网关消息');
                return;
            }
            // Sequence/handshake/heartbeat handling must never wait behind media I/O.
            if (payload.s !== undefined)
                seq = payload.s;
            const isMessage = payload.op === 0 && ['C2C_MESSAGE_CREATE', 'GROUP_AT_MESSAGE_CREATE'].includes(payload.t ?? '');
            const msg = payload.d;
            const key = payload.t === 'GROUP_AT_MESSAGE_CREATE' ? `g:${msg?.group_openid ?? ''}` : msg?.author?.user_openid ?? msg?.author?.id ?? '';
            const work = isMessage ? incoming.run(key, () => receive(payload)) : receive(payload);
            void work.catch(() => { if (current())
                log('[qq] 消息处理失败'); });
        };
        const receive = async (payload) => {
            if (!current())
                return;
            switch (payload.op) {
                case 10: {
                    const hello = payload.d;
                    socket.send(JSON.stringify({
                        op: 2,
                        d: {
                            token: `QQBot ${accessToken}`,
                            intents: GROUP_AND_C2C_INTENT | (interactionIntentEnabled ? INTERACTION_INTENT : 0),
                            shard: [0, 1],
                        },
                    }));
                    clearInterval(heartbeat);
                    heartbeat = setInterval(() => {
                        if (ws === socket)
                            socket.send(JSON.stringify({ op: 1, d: seq }));
                    }, hello.heartbeat_interval);
                    statusText = '鉴权中';
                    log('[qq] 已收到 Hello，正在鉴权');
                    break;
                }
                case 0: {
                    const t = payload.t;
                    if (t === 'READY') {
                        clearTimeout(stableTimer);
                        stableTimer = setTimeout(() => { reconnectAttempts = 0; }, 60_000);
                        statusText = '已连接';
                        log('[qq] 网关就绪');
                        break;
                    }
                    if (t === 'INTERACTION_CREATE') {
                        await receiveInteraction(payload.d);
                        break;
                    }
                    if (t === 'C2C_MESSAGE_CREATE' || t === 'GROUP_AT_MESSAGE_CREATE') {
                        const msg = payload.d;
                        if (!msg?.author)
                            return;
                        const baseText = cleanQqText(msg.content ?? '');
                        const quoteText = extractQqQuote(msg.msg_elements);
                        const text = quoteText
                            ? (baseText ? `${quoteText}\n\n${baseText}` : quoteText)
                            : baseText;
                        const isGroup = t === 'GROUP_AT_MESSAGE_CREATE';
                        const userId = isGroup
                            ? (msg.author.member_openid ?? msg.author.id)
                            : (msg.author.user_openid ?? msg.author.id);
                        const chatId = isGroup
                            // 群 chatId 带 g: 前缀自描述类型，渠道重启丢内存后发送仍能路由回群接口
                            ? `g:${msg.group_openid ?? ''}`
                            : (msg.author.user_openid ?? msg.author.id ?? '');
                        if (!chatId || !userId)
                            return;
                        remember(chatId, isGroup ? 'group' : 'dm', msg.id);
                        const images = (msg.attachments ?? []);
                        const media = [];
                        try {
                            if (images.length > MAX_CHANNEL_IMAGES)
                                throw new Error('图片数量超过上限');
                            const declaredBytes = images.reduce((sum, image) => sum + (typeof image.size === 'number' && image.size > 0 ? image.size : 0), 0);
                            if (declaredBytes > MAX_MESSAGE_IMAGE_BYTES)
                                throw new Error('图片累计大小超过上限');
                            let remainingBytes = MAX_MESSAGE_IMAGE_BYTES;
                            const downloadSignal = timeoutSignal(30_000, mediaSignal);
                            for (const image of images) {
                                if (!current())
                                    return;
                                downloadSignal.throwIfAborted();
                                if (remainingBytes <= 0)
                                    throw new Error('图片累计大小超过上限');
                                const rawUrl = image.url ?? '';
                                const url = new URL(rawUrl.startsWith('//') ? `https:${rawUrl}`
                                    : /^[a-z][a-z0-9+.-]*:/i.test(rawUrl) ? rawUrl : `https://${rawUrl}`);
                                // Official QQ CDN only; never forward API credentials or follow redirects.
                                if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.port
                                    || !trustedMediaHosts.has(url.hostname))
                                    throw new Error('不安全的图片地址');
                                // QQ also supplies scheme-less/HTTP CDN links. Upgrade known hosts;
                                // never send signed media URLs over plaintext HTTP.
                                url.protocol = 'https:';
                                if ((image.size ?? 0) > 20 * 1024 * 1024)
                                    throw new Error('图片过大');
                                const data = await requestChannelBytes(url.href, { signal: downloadSignal, maxBytes: remainingBytes, additionalTrustedHosts: additionalImageHosts });
                                downloadSignal.throwIfAborted();
                                remainingBytes -= data.length;
                                if (!data.length)
                                    throw new Error('图片为空');
                                media.push(image.content_type?.startsWith('image/') ? { ...imageMedia(data, MAX_MESSAGE_IMAGE_BYTES), name: image.filename } : fileMedia(data, image.filename, MAX_MESSAGE_IMAGE_BYTES));
                            }
                        }
                        catch (error) {
                            if (!current())
                                return;
                            const reason = channelImageFailureReason(error);
                            log(`[qq] 图片下载失败: ${reason} host=${images.slice(0, MAX_CHANNEL_IMAGES).map(image => channelImageDownloadHost(image.url)).join(',')}`);
                            await sendText(chatId, channelNotice(config.host, '图片下载失败：{0}。请重新发送。', localizeReason(config.host, reason))).catch(() => log('[qq] 图片提示发送失败'));
                            return;
                        }
                        if (!current())
                            return;
                        if (!text && !media.length) {
                            if (msg.attachments?.length)
                                await sendText(chatId, channelNotice(config.host, '暂不支持该文件类型，请发送文字或图片。'));
                            return;
                        }
                        await handler?.({
                            chatId,
                            userId,
                            username: msg.author.username,
                            text,
                            ...(media.length ? { media } : {}),
                            kind: isGroup ? 'group' : 'dm',
                            addressed: true,
                            messageId: msg.id,
                            context: { messageId: msg.id, messageType: isGroup ? 'group' : 'c2c' },
                        });
                    }
                    break;
                }
                case 7:
                    // 服务端要求重连：立即断开旧连接，交给 onclose 走统一重连，不能只改状态等对端关
                    log('[qq] 网关要求重连，主动断开旧连接');
                    statusText = '重连中';
                    socket.close(4000, 'reconnect');
                    break;
            }
        };
        socket.onclose = (ev) => {
            socketLifetime.abort();
            if (ws !== socket)
                return;
            clearInterval(heartbeat);
            heartbeat = undefined;
            clearTimeout(stableTimer);
            stableTimer = undefined;
            ws = undefined;
            statusText = `已断开（code ${ev.code}）`;
            if (!stopped) {
                const detail = ev.code === 4004 ? '：鉴权失败，将刷新 AccessToken' : '';
                log(`[qq] 连接断开（${ev.code}${detail}）`);
                // 4013 = intents 无效，4014 = intents 无权限。先摘掉按钮回调再试一次，
                // 别为了按钮把整条连接搭进去。
                if ((ev.code === 4013 || ev.code === 4014) && interactionIntentEnabled) {
                    interactionIntentEnabled = false;
                    log('[qq] 平台不允许按钮回调 intent，按钮降级为文字编号后重连');
                }
                scheduleReconnect();
            }
        };
        socket.onerror = () => {
            if (ws === socket)
                statusText = '连接错误';
        };
    }
    /**
     * 发一条文本，返回本次实际走通的推送方式。
     *
     * `reply` 沿用绑定最近入站消息的被动回复，这是 IM 会话的既有行为；`active`
     * 不带 msg_id，走平台主动推送。主动推送不需要用户刚说过话，但需要机器人拿到
     * 主动消息权限，被拒的现象由 {@link isQqProactiveRejection} 识别。
     */
    async function sendText(chatId, text, route = 'reply', options = {}) {
        const target = targets.get(chatId);
        const kind = target?.kind ?? (chatId.startsWith('g:') ? 'group' : 'dm');
        const openid = kind === 'group' ? chatId.replace(/^g:/, '') : chatId;
        if (!target)
            remember(chatId, kind);
        const path = kind === 'group'
            ? `/v2/groups/${openid}/messages`
            : `/v2/users/${openid}/messages`;
        // 卡片要挂在自己那条命令上，不能等到聊天里出现更新的消息才发。
        const passiveId = route === 'reply' ? options.passiveMessageId ?? targets.get(chatId)?.lastMsgId : undefined;
        const eventId = route === 'reply' && !passiveId ? usableEventId(chatId) : undefined;
        const references = [];
        if (passiveId)
            references.push({ kind: 'msg', body: seq => ({ msg_id: passiveId, msg_seq: seq }) });
        if (eventId)
            references.push({ kind: 'event', body: () => ({ event_id: eventId }) });
        references.push({ kind: 'active', body: seq => ({ msg_seq: seq }) });
        let cursor = 0;
        const current = () => references[Math.min(cursor, references.length - 1)];
        /** 这个引用确认失效：清掉它，后面的发送不再踩同一个坑。 */
        const drop = (reference) => {
            if (reference.kind === 'msg') {
                const target = targets.get(chatId);
                if (target)
                    target.lastMsgId = undefined;
            }
            else if (reference.kind === 'event') {
                // event_id 发不出去：兜底回执，别让按钮一直转圈。
                closeInteraction(chatId);
            }
        };
        const post = (body) => {
            const reference = current();
            const target = targets.get(chatId);
            const seq = (target?.seq ?? 0) + 1;
            if (target)
                target.seq = seq;
            // 被动回复计入这条入站消息的配额；先记后用，宁可提前降级也不重复挤占。
            if (reference.kind === 'msg' && target)
                target.passiveReplies = (target.passiveReplies ?? 0) + 1;
            if (reference.kind === 'event')
                noteEventReply(chatId);
            // msg_seq 只与 msg_id 联合使用；event_id 是另一条被动通路，不混用。
            return qqFetch(path, {
                method: 'POST',
                body: JSON.stringify({ ...body, ...(options.keyboard ? { keyboard: options.keyboard } : {}), ...reference.body(seq) }),
            });
        };
        const plain = async (content) => {
            try {
                await post({ content, msg_type: 0 });
            }
            catch (error) {
                // 限流标记要原样保留，包一层新 Error 会让引擎失去「可安全重试」的依据。
                if (route === 'reply' && current().kind === 'active' && !(error instanceof DeliveryRejected)) {
                    throw new Error(`QQ 发送失败，当前没有可用的被动回复窗口（msg_id / event_id）；请让用户重新发送一条消息。${error instanceof Error ? ` ${error.message}` : ''}`, { cause: error });
                }
                throw error;
            }
        };
        const prepared = prepareQqMarkdown(text);
        if (!prepared)
            return passiveId || eventId ? 'passive' : 'active';
        // 网关按 2000 切分后会加「（1/2）」前缀。略超上限的片不再切一次。
        const chunks = Array.from(prepared).length <= QQ_MARKDOWN_MAX_CODEPOINTS + 32
            ? [prepared]
            : splitText(prepared, QQ_MARKDOWN_MAX_CODEPOINTS);
        let delivered = false;
        for (const chunk of chunks) {
            let sent = false;
            while (!sent) {
                const reference = current();
                try {
                    if (markdownDisabled) {
                        await plain(toQqPlainText(chunk));
                    }
                    else {
                        try {
                            await post({ msg_type: 2, markdown: { content: chunk } });
                        }
                        catch (error) {
                            if (!isQqMarkdownRejection(error))
                                throw error;
                            if (error.errCode === 50056)
                                markdownDisabled = true;
                            log('[qq] markdown 被平台拒绝，回退纯文本');
                            await plain(toQqPlainText(chunk));
                        }
                    }
                    // 借 event_id 发出去了：这次交互已经回应过，取消兜底回执。
                    if (reference.kind === 'event')
                        settleInteraction(chatId);
                    sent = true;
                }
                catch (error) {
                    const next = references[Math.min(cursor + 1, references.length - 1)];
                    if (!isQqInvalidReference(error) || next === reference) {
                        // 已经送出过前面的分片：整条重发会重复，不能再算「整条被拒收」。
                        throw delivered ? afterPartialDelivery(error) : error;
                    }
                    log(`[qq] ${reference.kind === 'msg' ? 'msg_id' : 'event_id'} 被动回复失效，改用${next.kind === 'msg' ? 'msg_id' : next.kind === 'event' ? 'event_id' : '主动推送'}`);
                    drop(reference);
                    cursor += 1;
                }
            }
            delivered = true;
        }
        return current().kind === 'active' ? 'active' : 'passive';
    }
    /**
     * 非 IM 会话的通知投递：主动优先，被动兜底。
     *
     * 主动推送被平台明确拒绝时，借用最近一条入站消息的被动回复窗口；窗口过期或
     * 配额用尽就把两条通路的结论一起抛出，交给调用方记日志，而不是静默丢弃。
     */
    async function sendNotification(chatId, text) {
        // 通知必须能整条重发：截到单片以内，回退时不会出现「前半段已发出、后半段重来」。
        const single = clampQqMarkdown(text, QQ_MARKDOWN_MAX_CODEPOINTS - 64);
        try {
            return await sendText(chatId, single, 'active');
        }
        catch (error) {
            const fallback = passiveReplyId(chatId);
            if (!isQqProactiveRejection(error))
                throw error;
            if (!fallback) {
                throw new NotificationUnavailable(`QQ 主动推送被平台拒绝，且当前没有可借用的被动回复 msg_id：${error instanceof Error ? error.message : String(error)}`);
            }
            log('[qq] 主动推送被平台拒绝，回退到被动回复窗口');
            const mode = await sendText(chatId, single, 'reply');
            return mode;
        }
    }
    /** 内联键盘：行宽按最宽按钮自适应（最多 5 列），最多 5 行；卡片指定列数时按它排。 */
    function buildQqKeyboard(buttons, columns) {
        const items = buttons.slice(0, QQ_KEYBOARD_MAX_BUTTONS).map((button, index) => {
            const label = [...button.label.trim()].slice(0, QQ_BUTTON_LABEL_MAX).join('') || `选项 ${index + 1}`;
            return {
                id: `choice-${index}`,
                render_data: { label, visited_label: label, style: index === 0 ? 1 : 0 },
                action: {
                    // 1 = 回调按钮，点了会推 INTERACTION_CREATE；2 只会把 data 塞进输入框当文本发。
                    type: 1,
                    permission: { type: 2 },
                    data: button.token,
                    unsupport_tips: '你的 QQ 版本不支持按钮，请直接回复序号或文字',
                },
                // 同一分组里点一个，其余变灰，避免重复点击。
                group_id: 'choice',
            };
        });
        const perRow = qqKeyboardPerRow(items.map((item) => item.render_data.label), columns);
        const rows = [];
        for (let index = 0; index < items.length; index += perRow) {
            rows.push({ buttons: items.slice(index, index + perRow) });
        }
        return { content: { rows } };
    }
    async function sendChoices(message, text, buttons, options) {
        if (buttons.length === 0)
            return;
        // 排不下就交给上层整卡降级为文字，不能先截掉几个再发半份菜单。
        if (buttons.length > qqKeyboardCapacity(buttons.map((button) => button.label), options?.columns))
            throw new ChoiceSendError('rejected');
        try {
            // 卡片必须挂在这条命令自己的 msg_id 上：聊天里可能已经来了更新的消息。
            await sendText(message.chatId, text, 'reply', { keyboard: buildQqKeyboard(buttons, options?.columns), passiveMessageId: message.messageId });
        }
        catch (error) {
            if (error instanceof ChoiceSendError)
                throw error;
            throw choiceSendError(error);
        }
    }
    return {
        id: 'qq',
        label: 'QQ',
        maxMessageLength: QQ_MARKDOWN_MAX_CODEPOINTS,
        choiceLimits: {
            maxButtons: QQ_KEYBOARD_MAX_BUTTONS,
            maxTextLength: 1500,
            maxButtonText: QQ_BUTTON_LABEL_MAX,
            maxButtonTextFor: (columns) => (columns === 1 ? QQ_BUTTON_LABEL_WIDE : QQ_BUTTON_LABEL_MAX),
            maxButtonsFor: (labels, columns) => qqKeyboardCapacity(labels, columns),
        },
        sendChoices,
        async start() {
            if (!stopped && (ws || reconnectTimer))
                return;
            lifecycle?.abort();
            lifecycle = new AbortController();
            stopped = false;
            reconnectAttempts = 0;
            try {
                await connect();
            }
            catch (err) {
                statusText = '连接失败';
                log(`[qq] 连接失败: ${err instanceof Error ? err.message : String(err)}`);
                scheduleReconnect();
            }
        },
        async stop() {
            stopped = true;
            // 未结算的按钮回调先兜底回执，别把转圈留在客户端上。
            for (const chatId of [...interactions.keys()])
                closeInteraction(chatId);
            lifecycle?.abort();
            lifecycle = undefined;
            clearInterval(heartbeat);
            clearTimeout(reconnectTimer);
            reconnectTimer = undefined;
            clearTimeout(stableTimer);
            stableTimer = undefined;
            ws?.close(1000, 'shutdown');
            ws = undefined;
        },
        async sendFile(chatId, file, signal) {
            signal = AbortSignal.any([timeoutSignal(120_000, lifecycle?.signal), ...(signal ? [signal] : [])]);
            signal.throwIfAborted();
            const target = targets.get(chatId);
            const group = target?.kind === 'group' || chatId.startsWith('g:');
            const root = group ? `/v2/groups/${chatId.replace(/^g:/, '')}` : `/v2/users/${chatId}`;
            const upload = (fileType) => qqFetch(`${root}/files`, { signal, method: 'POST',
                body: JSON.stringify({ file_type: fileType, file_data: Buffer.from(file.data).toString('base64'), file_name: file.name, srv_send_msg: false }),
            });
            const fileType = qqUploadFileType(file.name, file.data);
            let uploaded;
            try {
                uploaded = await upload(fileType);
            }
            catch (error) {
                // 平台可能不接受该富媒体类型：退回「文件」重试一次，既有可用性不变。
                if (fileType === 4 || !qqMediaFallbackAllowed(error))
                    throw error;
                log(`[qq] 富媒体上传被拒（file_type=${fileType}），退回文件类型重试`);
                uploaded = await upload(4);
            }
            if (!uploaded.file_info)
                throw new Error('qq: 文件上传未返回 file_info');
            signal?.throwIfAborted();
            const seq = (target?.seq ?? 0) + 1;
            if (target)
                target.seq = seq;
            // 文件消息同样占用这条入站消息的被动回复配额。
            if (target?.lastMsgId)
                target.passiveReplies = (target.passiveReplies ?? 0) + 1;
            await qqFetch(`${root}/messages`, { signal, method: 'POST', body: JSON.stringify({ msg_type: 7, media: { file_info: uploaded.file_info },
                    msg_seq: seq, ...(target?.lastMsgId ? { msg_id: target.lastMsgId } : {}),
                }) });
        },
        async send(chatId, text) {
            await sendText(chatId, text);
        },
        // 非 IM 会话的动态：先主动推送，平台不允许时借最近一条入站消息的被动窗口。
        async sendNotification(chatId, text) {
            return sendNotification(chatId, text);
        },
        async beginReply(chatId) {
            return {
                async update() { },
                async finish(text) { await sendText(chatId, text); },
            };
        },
        setMessageHandler(h) { handler = h; },
        async diagnose(signal) {
            let token;
            const auth = await probe('credentials', signal, async () => {
                const data = await diagnosticJson(TOKEN_URL, signal, { appId, clientSecret: appSecret });
                requireDiagnostic(typeof data.access_token === 'string' && data.access_token);
                token = data.access_token;
            });
            if (auth.status !== 'passed')
                return [auth];
            return [auth, await probe('gateway', signal, async () => {
                    const data = await diagnosticJson(`${API}${GATEWAY_PATH}`, signal, undefined, { Authorization: `QQBot ${token}`, 'X-Union-Appid': appId });
                    requireDiagnostic(typeof data.url === 'string' && data.url.startsWith('wss://'));
                })];
        },
        status() { return statusText; },
    };
}
//# sourceMappingURL=qq.js.map