import { randomUUID } from 'node:crypto';
import { replyText } from './command-locale.js';
import { ChoiceSendError } from './choice-delivery.js';
/** 单个按钮文本的默认预算（码点）；渠道可用 choiceLimits.maxButtonText 覆盖。 */
export const CHOICE_BUTTON_TEXT_MAX = 18;
/**
 * 单颗按钮的文本预算（含序号前缀）。
 *
 * 渠道可以按列数放宽：单列按钮占满整行，长路径、模型 id 才放得下；多列按钮只能留短标签。
 */
export function choiceButtonRoom(channel, columns) {
    return channel.choiceLimits?.maxButtonTextFor?.(columns) ?? channel.choiceLimits?.maxButtonText ?? CHOICE_BUTTON_TEXT_MAX;
}
/** 整张卡片的列数：取最保守（最小）的那个，缺省表示交给渠道自适应。 */
export function choiceColumns(choices) {
    let columns;
    for (const choice of choices) {
        const value = choice.columns;
        if (!Number.isFinite(value) || value < 1)
            continue;
        columns = columns === undefined ? value : Math.min(columns, value);
    }
    return columns;
}
function clip(text, room) {
    const chars = [...text.trim()];
    return chars.length <= room ? chars.join('') : chars.slice(0, Math.max(1, room - 1)).join('') + '…';
}
/**
 * 按钮上显示的按钮信息。
 *
 * 原生提问、审批的选项用自己的固定文本；菜单项或扩展命令压不出短描述时（尤其是带长 id
 * 的指令），与其截成半句话，不如把指令本身放到按钮上——用户要看得到要点哪个，也要能在
 * 不支持按钮的客户端照着敲。`index < 0` 时不加序号前缀（例如只能用命令回复的导航卡片）。
 */
export function choiceButtonText(choice, index, max = CHOICE_BUTTON_TEXT_MAX) {
    const room = Math.max(2, max - [...`${Math.max(index, 0) + 1} `].length);
    let info;
    if (choice.buttonText?.trim())
        info = clip(choice.buttonText, room);
    else {
        const label = choice.label.trim();
        const command = (choice.fallbackCommand ?? choice.value ?? '').trim();
        if (label && [...label].length <= room)
            info = label;
        else if (command.startsWith('/'))
            info = clip(command, room);
        else
            info = clip(label || command, room);
    }
    return index < 0 ? info : `${index + 1} ${info}`;
}
/** 所有按钮只携带随机索引；服务端保留动作，并绑定账号、聊天、操作者和会话。 */
export class ChoiceStore {
    log;
    entries = new Map();
    scopes = new Map();
    constructor(log = () => { }) {
        this.log = log;
    }
    close(entry, text) {
        if (entry.closedText)
            return;
        entry.closedText = text;
        if (entry.receipt)
            void Promise.resolve().then(() => entry.receipt.close(text)).catch(() => this.log('[choices] 原卡片更新失败；操作不会重试，请查看后续回复'));
    }
    retire(token, text) {
        const entry = this.entries.get(token);
        if (!entry)
            return;
        this.entries.delete(token);
        if (this.scopes.get(entry.key) === token)
            this.scopes.delete(entry.key);
        this.close(entry, text ?? entry.expiredText);
    }
    key(channel, msg) { return JSON.stringify([channel, msg.kind ?? 'dm', msg.chatId, msg.userId ?? '']); }
    matchesKey(entryKey, key) {
        if (entryKey === key)
            return true;
        try {
            const [eChan, eKind, eChat, eUser] = JSON.parse(entryKey);
            const [kChan, kKind, kChat, kUser] = JSON.parse(key);
            return eChan === kChan && eKind === kKind && eChat === kChat && (!eUser || eUser === kUser);
        }
        catch {
            return false;
        }
    }
    clear(channel) {
        for (const [token, entry] of this.entries)
            if (!channel || JSON.parse(entry.key)[0] === channel)
                this.retire(token);
    }
    async show(channel, msg, text, choices, session, valid = () => true, hint = replyText('点击选项或回复序号；15 分钟内有效，普通文字退出菜单。'), allowNumber = true) {
        const key = this.key(channel.id, msg);
        const previous = this.scopes.get(key);
        if (previous)
            this.retire(previous);
        for (const [token, entry] of this.entries)
            if (entry.expires <= Date.now())
                this.retire(token);
        if (this.entries.size >= 512)
            this.retire(this.entries.keys().next().value);
        const token = randomUUID();
        // 回调与停用可能发生在语言作用域外，收口文案沿用发送时的卡片语言。
        const entry = { key, session, expires: Date.now() + 15 * 60_000, choices, valid, allowNumber,
            expiredText: replyText('此卡片已失效，请打开新的 /menu。'),
            selectedTexts: choices.map(choice => replyText('已选择：{0}。此卡片已结束，请查看后续操作结果。', choice.label)),
        };
        this.entries.set(token, entry);
        this.scopes.set(key, token);
        const cardHint = replyText('点击下方按钮选择操作；15 分钟内有效，普通文字继续聊天。');
        const textHint = allowNumber ? replyText('回复序号或发送对应命令；15 分钟内有效，普通文字退出菜单。') : replyText('发送对应命令即可操作，普通文字继续聊天。');
        // 按钮自带序号，卡片正文不再重复一遍列表；文字渠道仍要靠 body 里的编号列表。
        // 只能用命令回复的导航卡片不编号——否则桌面上敲个数字就会被当成选了菜单第一项。
        // 只省略调用方已写入正文的选项；新增的多选提交项仍沿用原按钮编号。
        const textChoices = choices.map((choice, index) => ({ choice, index })).filter(({ choice }) => !choice.textIncluded);
        const body = [text, textChoices.map(({ choice, index }) => `${allowNumber ? `${index + 1}. ` : ''}${choice.label}${choice.value.startsWith('/') ? ` — ${choice.displayValue ?? choice.value}` : ''}`).join('\n'), textHint].filter(Boolean).join('\n\n');
        const columns = choiceColumns(choices);
        const maxButtonText = choiceButtonRoom(channel, columns);
        const labels = choices.map((choice, index) => choiceButtonText(choice, allowNumber ? index : -1, maxButtonText));
        const capacity = channel.choiceLimits?.maxButtonsFor?.(labels, columns) ?? channel.choiceLimits?.maxButtons ?? choices.length;
        const cardBody = allowNumber ? [text, hint].filter(Boolean).join('\n\n') : `${text}\n\n${cardHint}`;
        if (channel.sendChoices && (!channel.choiceLimits || (choices.length <= capacity && cardBody.length <= channel.choiceLimits.maxTextLength))) {
            try {
                const receipt = await channel.sendChoices(msg, cardBody, labels.map((label, i) => ({ label, token: `${token}:${i}` })), { numberedChoicesIncluded: allowNumber, columns });
                entry.receipt = receipt && typeof receipt.close === 'function' ? receipt : undefined;
                // 点击可能早于发送回执到达；补齐原卡片的失效状态。
                if (entry.closedText && entry.receipt)
                    void Promise.resolve().then(() => entry.receipt.close(entry.closedText)).catch(() => this.log('[choices] 原卡片更新失败；操作不会重试，请查看后续回复'));
                return '';
            }
            catch (error) {
                const reason = error instanceof ChoiceSendError ? error.reason : 'send-failed';
                this.log(`[choices] channel=${channel.id} reason=${reason} buttons=${choices.length} chars=${cardBody.length}`);
                if (reason === 'delivery-unknown')
                    return replyText('卡片发送状态暂时无法确认。若已收到，请直接使用；未收到可发送 /menu 重试。');
            }
        }
        else {
            this.log(`[choices] channel=${channel.id} reason=${!channel.sendChoices ? 'native-unavailable' : choices.length > capacity ? 'button-limit' : 'text-limit'} buttons=${choices.length} chars=${cardBody.length}`);
        }
        return body;
    }
    /** 这张卡片属于哪个会话：按钮回调可能落在一个没有绑定的聊天里（通知路径）。 */
    sessionOf(token) {
        if (!token)
            return undefined;
        return this.entries.get(token.split(':')[0] ?? '')?.session;
    }
    resolve(channel, msg, session, allowNumber = true) {
        const key = this.key(channel, msg);
        const explicit = msg.actionToken;
        const token = explicit?.split(':')[0] ?? this.scopes.get(key) ?? this.scopes.get(this.key(channel, { ...msg, userId: undefined }));
        if (!token)
            return explicit ? '' : undefined;
        const entry = this.entries.get(token);
        const text = msg.text?.trim() ?? '';
        const numeric = allowNumber && entry?.allowNumber && /^\d+$/.test(text);
        if (!explicit && !numeric) {
            if (!msg.text?.startsWith('/'))
                this.retire(token);
            return undefined;
        }
        if (!entry || !this.matchesKey(entry.key, key) || entry.session !== session)
            return '';
        if (entry.expires <= Date.now() || !entry.valid()) {
            this.retire(token);
            return '';
        }
        const index = explicit ? Number(explicit.split(':')[1]) : Number(text) - 1;
        if (!Number.isSafeInteger(index) || index < 0 || !entry.choices[index])
            return '';
        this.retire(token, entry.selectedTexts[index]);
        return entry.choices[index].value;
    }
}
//# sourceMappingURL=choices.js.map