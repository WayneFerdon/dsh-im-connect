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
export declare class ChatDisconnectStore {
    private readonly file?;
    private chats;
    /** 断开时的工作区：解绑会把会话记录移入历史，/new 要靠它回到原工作区。 */
    private cwd;
    constructor(file?: string);
    has(key: string): boolean;
    /** 断开时记录的工作区；没有就返回 undefined，由调用方回退默认工作区。 */
    cwdFor(key: string): string | undefined;
    /** 写入并返回是否发生变化；文件缺省时只在进程内生效（测试用）。 */
    set(key: string, disconnected: boolean, cwd?: string): boolean;
    private flush;
}
//# sourceMappingURL=chat-disconnect.d.ts.map