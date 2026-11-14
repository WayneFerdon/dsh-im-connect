import { readFileSync } from 'node:fs';
import { backupCorruptFileSync, writeFileAtomicSync } from './atomic-file.js';
/** 每个账号最多记多少条；超出按最久未更新的先丢。 */
const MAX_SESSIONS_PER_ACCOUNT = 200;
function isEntry(value) {
    if (!value || typeof value !== 'object' || Array.isArray(value))
        return false;
    const entry = value;
    if (entry.enabled !== undefined && typeof entry.enabled !== 'boolean')
        return false;
    if (entry.subagent !== undefined && typeof entry.subagent !== 'boolean')
        return false;
    if (entry.title !== undefined && typeof entry.title !== 'string')
        return false;
    return true;
}
/**
 * `/notify` 的会话级状态：白名单（哪些会话被单独开启）与逐会话子 Agent 开关。
 *
 * 与账号级开关的关系：`enabled` 没写过时跟随账号的 `notifyEnabled`；
 * `/notify <id>` 会把账号全局关掉再写一条 `enabled: true`，于是「只剩名单里的会话」。
 */
export class NotifySessionStore {
    file;
    accounts = {};
    constructor(file) {
        this.file = file;
        if (!file)
            return;
        try {
            const parsed = JSON.parse(readFileSync(file, 'utf8'));
            if (parsed?.accounts !== undefined && (typeof parsed.accounts !== 'object' || Array.isArray(parsed.accounts))) {
                throw new TypeError('监听名单必须是 { accounts: Record<string, ...> }');
            }
            for (const [accountId, sessions] of Object.entries(parsed?.accounts ?? {})) {
                if (!sessions || typeof sessions !== 'object' || Array.isArray(sessions))
                    continue;
                const entries = {};
                for (const [sessionId, entry] of Object.entries(sessions)) {
                    if (sessionId && isEntry(entry))
                        entries[sessionId] = entry;
                }
                if (Object.keys(entries).length > 0)
                    this.accounts[accountId] = entries;
            }
        }
        catch {
            backupCorruptFileSync(file);
            this.accounts = {};
        }
    }
    get(accountId, sessionId) {
        const entry = this.accounts[accountId]?.[sessionId];
        return entry ? { ...entry } : undefined;
    }
    /** 该会话在任一账号上被显式开启：已接入 IM 的会话据此允许「额外推一份」。 */
    anyEnabled(sessionId) {
        for (const sessions of Object.values(this.accounts)) {
            if (sessions[sessionId]?.enabled === true)
                return true;
        }
        return false;
    }
    list(accountId) {
        return Object.entries(this.accounts[accountId] ?? {}).map(([sessionId, entry]) => ({ sessionId, entry: { ...entry } }));
    }
    /**
     * 写一条覆盖项；`undefined` 的字段表示「不动」。
     *
     * 写入后如果一条字段都不剩（既没开关也没标题），整条删掉，文件保持干净。
     */
    set(accountId, sessionId, patch) {
        if (!sessionId)
            return false;
        const before = this.accounts[accountId]?.[sessionId];
        const next = { ...(before ?? {}) };
        if (patch.enabled !== undefined)
            next.enabled = patch.enabled;
        if (patch.subagent !== undefined)
            next.subagent = patch.subagent;
        if (patch.title !== undefined)
            next.title = patch.title;
        const changed = JSON.stringify(before ?? {}) !== JSON.stringify(next);
        if (!changed)
            return false;
        // 先删再插：对象键序就是 LRU 顺序，裁剪时丢最前面那批。
        const sessions = { ...(this.accounts[accountId] ?? {}) };
        delete sessions[sessionId];
        if (Object.keys(next).length > 0)
            sessions[sessionId] = next;
        this.accounts[accountId] = this.prune(sessions);
        if (Object.keys(this.accounts[accountId] ?? {}).length === 0)
            delete this.accounts[accountId];
        this.flush();
        return true;
    }
    /** 清掉所有显式开关，保留逐会话子 Agent 设置（`/notify all` 用）。 */
    clearEnabled(accountId) {
        const sessions = this.accounts[accountId];
        if (!sessions)
            return 0;
        let removed = 0;
        const next = {};
        for (const [sessionId, entry] of Object.entries(sessions)) {
            if (entry.enabled === undefined) {
                next[sessionId] = entry;
                continue;
            }
            removed += 1;
            // 标题只是展示用的快照：开关清掉后如果没别的设置，这条就没意义了。
            if (entry.subagent !== undefined)
                next[sessionId] = { ...(entry.title ? { title: entry.title } : {}), subagent: entry.subagent };
        }
        if (removed === 0)
            return 0;
        if (Object.keys(next).length === 0)
            delete this.accounts[accountId];
        else
            this.accounts[accountId] = next;
        this.flush();
        return removed;
    }
    /** 清空某个账号的全部会话记录；返回清掉的条数。 */
    clear(accountId) {
        const count = Object.keys(this.accounts[accountId] ?? {}).length;
        if (count === 0)
            return 0;
        delete this.accounts[accountId];
        this.flush();
        return count;
    }
    prune(sessions) {
        const ids = Object.keys(sessions);
        if (ids.length <= MAX_SESSIONS_PER_ACCOUNT)
            return sessions;
        const kept = {};
        for (const id of ids.slice(ids.length - MAX_SESSIONS_PER_ACCOUNT))
            kept[id] = sessions[id];
        return kept;
    }
    flush() {
        if (!this.file)
            return;
        const accounts = {};
        for (const [accountId, sessions] of Object.entries(this.accounts)) {
            if (Object.keys(sessions).length > 0)
                accounts[accountId] = sessions;
        }
        writeFileAtomicSync(this.file, `${JSON.stringify({ accounts }, null, 2)}\n`);
    }
}
//# sourceMappingURL=notify-sessions.js.map