/**
 * 单个会话的监听覆盖项。
 *
 * 三个字段都是可选的：
 * - `enabled`：`true` 显式开启（白名单）；`false` 显式关闭。缺省跟随全局。
 * - `subagent`：`false` 表示这个会话的子 Agent 不推（仍要全局开关也开着）；缺省跟随全局。
 * - `title`：会话标题快照，只用于状态页展示，可随时刷新。
 */
export interface NotifySessionEntry {
    enabled?: boolean;
    subagent?: boolean;
    title?: string;
}
/**
 * `/notify` 的会话级状态：白名单（哪些会话被单独开启）与逐会话子 Agent 开关。
 *
 * 与账号级开关的关系：`enabled` 没写过时跟随账号的 `notifyEnabled`；
 * `/notify <id>` 会把账号全局关掉再写一条 `enabled: true`，于是「只剩名单里的会话」。
 */
export declare class NotifySessionStore {
    private readonly file?;
    private accounts;
    constructor(file?: string);
    get(accountId: string, sessionId: string): NotifySessionEntry | undefined;
    /** 该会话在任一账号上被显式开启：已接入 IM 的会话据此允许「额外推一份」。 */
    anyEnabled(sessionId: string): boolean;
    list(accountId: string): Array<{
        sessionId: string;
        entry: NotifySessionEntry;
    }>;
    /**
     * 写一条覆盖项；`undefined` 的字段表示「不动」。
     *
     * 写入后如果一条字段都不剩（既没开关也没标题），整条删掉，文件保持干净。
     */
    set(accountId: string, sessionId: string, patch: NotifySessionEntry): boolean;
    /** 清掉所有显式开关，保留逐会话子 Agent 设置（`/notify all` 用）。 */
    clearEnabled(accountId: string): number;
    /** 清空某个账号的全部会话记录；返回清掉的条数。 */
    clear(accountId: string): number;
    private prune;
    private flush;
}
//# sourceMappingURL=notify-sessions.d.ts.map