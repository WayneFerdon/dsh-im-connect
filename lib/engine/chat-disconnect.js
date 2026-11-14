import { readFileSync } from 'node:fs';
import { backupCorruptFileSync, writeFileAtomicSync } from './atomic-file.js';
/**
 * 每个聊天是否「断开接入」。
 *
 * 与 `/unbind` 的区别：解绑只停止推送，下一条普通消息仍会自动新建或恢复会话；
 * 断开是明确表态「先别理我」——普通消息一律不提交给 DSH，直到 `/new` 或重新
 * 选中会话。状态必须落盘，否则重启 DSH 后一条普通消息就让会话又回来了。
 *
 * 只管「接入」，不管「监听」：非 IM 会话的动态推送（`/notify`）走另一条通路，
 * 与本状态无关。
 */
export class ChatDisconnectStore {
    file;
    chats = new Set();
    /** 断开时的工作区：解绑会把会话记录移入历史，/new 要靠它回到原工作区。 */
    cwd = {};
    constructor(file) {
        this.file = file;
        if (!file)
            return;
        try {
            const parsed = JSON.parse(readFileSync(file, 'utf8'));
            if (!Array.isArray(parsed?.chats))
                throw new TypeError('断开状态必须是 { chats: string[] }');
            this.chats = new Set(parsed.chats.filter((item) => typeof item === 'string'));
            if (parsed.cwd && typeof parsed.cwd === 'object' && !Array.isArray(parsed.cwd)) {
                for (const [key, value] of Object.entries(parsed.cwd)) {
                    if (typeof value === 'string' && value.trim())
                        this.cwd[key] = value;
                }
            }
        }
        catch {
            backupCorruptFileSync(file);
            this.chats = new Set();
            this.cwd = {};
        }
    }
    has(key) {
        return this.chats.has(key);
    }
    /** 断开时记录的工作区；没有就返回 undefined，由调用方回退默认工作区。 */
    cwdFor(key) {
        return this.cwd[key];
    }
    /** 写入并返回是否发生变化；文件缺省时只在进程内生效（测试用）。 */
    set(key, disconnected, cwd) {
        let changed = false;
        if (disconnected) {
            if (!this.chats.has(key)) {
                this.chats.add(key);
                changed = true;
            }
            if (cwd?.trim() && this.cwd[key] !== cwd) {
                this.cwd[key] = cwd;
                changed = true;
            }
        }
        else if (this.chats.has(key)) {
            this.chats.delete(key);
            changed = true;
        }
        if (!changed)
            return false;
        this.flush();
        return true;
    }
    flush() {
        if (!this.file)
            return;
        const cwd = Object.fromEntries(Object.entries(this.cwd).sort(([a], [b]) => a.localeCompare(b)));
        writeFileAtomicSync(this.file, `${JSON.stringify({ chats: [...this.chats].sort(), cwd }, null, 2)}\n`);
    }
}
//# sourceMappingURL=chat-disconnect.js.map