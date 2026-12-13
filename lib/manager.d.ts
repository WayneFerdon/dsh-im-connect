import { type CommandPermissions } from './engine/command-permissions.js';
import type { Context } from '@deepseek-ai/cordis';
import { type ConnectionState } from './channels/connection-state.js';
import { type DiagnosticCheck } from './channels/diagnostics.js';
import type { ChannelId, SessionRecord } from './engine/session-id.js';
import { type AssistantModel, type PermissionPreset } from './engine/assistant-settings.js';
import type { EngineConfig, SendMode } from './engine/types.js';
export declare const API_CLIENT_HEADER = "x-dsh-im-connect-client";
type ChannelProxyMode = 'inherit' | 'direct' | 'custom';
interface ApiBodyReadResult {
    body: Record<string, unknown>;
    oversized: boolean;
    invalidJson: boolean;
}
/** 累计原始字节后一次性解码，避免 UTF-8 多字节字符跨 data chunk 时被替换字符破坏。 */
export declare function readApiJsonBody(req: import('node:stream').Readable, maxBodyBytes?: number): Promise<ApiBodyReadResult>;
/** 把不可解析的配置移走后再回到空配置，避免下一次 flush 覆盖唯一副本。 */
export declare function backupCorruptConfig(file: string): string | undefined;
export interface ChannelState {
    id?: string;
    platform?: ChannelId;
    name?: string;
    /** 创建时分配的自动序号。自定义备注清空后回到这个序号，不随账号总数重编。 */
    nameOrdinal?: number;
    enabled?: boolean;
    receiveEnabled?: boolean;
    lastError?: string;
    config?: Record<string, string>;
    assistant?: AssistantModel;
    agentPreset?: string;
    cwd?: string;
    permission?: PermissionPreset;
    commandPermissions?: CommandPermissions;
    privateAccess?: 'approved' | 'all';
    groupAccess?: 'all' | 'approved' | 'disabled';
    /** 普通消息的默认发送方式；缺省为排队发送。 */
    sendMode?: SendMode;
    /** 分段回复：覆盖插件级默认值；缺省时跟随插件配置。 */
    segmentReply?: boolean;
    /** 分段消息之间随机间隔的下界（秒）。 */
    segmentDelayMinSecs?: number;
    /** 分段消息之间随机间隔的上界（秒）。 */
    segmentDelayMaxSecs?: number;
    /** 空闲新开会话分钟数：缺省为 0 表示关闭。 */
    sessionIdleMinutes?: number;
    lastCheckedAt?: string;
}
export interface AccountView {
    id: string;
    platform: ChannelId;
    name: string;
    autoName: boolean;
    nameOrdinal?: number;
    connected: boolean;
    connectionState: ConnectionState;
    receiveConfigured: boolean;
    receiveEnabled: boolean;
    configuredKeys: string[];
    status: string;
    assistant: AssistantModel;
    agentPreset: string;
    cwd: string;
    permission: PermissionPreset;
    commandPermissions: CommandPermissions;
    privateAccess: 'approved' | 'all';
    groupAccess: 'all' | 'approved' | 'disabled';
    sendMode: SendMode;
    segmentReply: boolean;
    /** 该渠道是否已开放分段回复；未开放的渠道不展示开关。 */
    segmentReplySupported: boolean;
    segmentDelayMinSecs: number;
    segmentDelayMaxSecs: number;
    /** 空闲新开会话分钟数：0 表示关闭。 */
    sessionIdleMinutes: number;
    proxyMode: ChannelProxyMode;
    proxyConfigured: boolean;
    proxyUrl?: string;
    mentionPolicy?: 'addressed' | 'always';
    freeChatGroups?: string;
    thinkingDisplay?: boolean;
    threadSessions?: boolean;
    mentionTopicReply?: boolean;
    skipInterimText?: boolean;
    wsUrl?: string;
    lastCheckedAt?: string;
}
interface AccountDiagnosticResult {
    ok: boolean;
    account?: AccountView;
    diagnostics?: {
        version: 1;
        checkedAt: string;
        checks: DiagnosticCheck[];
    };
    error?: string;
}
export interface ChannelView {
    id: ChannelId;
    label: string;
    description: string;
    kind: string;
    fields: Array<{
        key: string;
        label: string;
        secret?: boolean;
        settingsOnly?: boolean;
    }>;
    connected: boolean;
    receiveEnabled: boolean;
    configuredKeys: string[];
    status: string;
    accounts: AccountView[];
    online: number;
    total: number;
}
export interface ChannelSessionGroup {
    /** 兼容期平台标识（供旧客户端按平台聚合），多账号时平台内各账号实例共享；后续大版本迁移后将统一为 accountId */
    id: string;
    /** 账号唯一实例 ID */
    accountId: string;
    platform: ChannelId;
    label: string;
    sessions: SessionRecord[];
}
interface PendingRequest {
    userId: string;
    username?: string;
    chatId?: string;
    time: number;
}
export type EntryLocation = 'both' | 'sidebar' | 'settings';
export interface PermissionOptionView {
    value: string;
    name: string;
    description?: string;
}
export declare class ChannelManager {
    private readonly file;
    private readonly stateDir;
    private readonly sessions;
    /** `/notify` 的会话级名单：白名单与逐会话子 Agent 开关。 */
    private readonly notifySessions;
    private readonly engine;
    private readonly vault;
    private readonly pairing;
    private readonly log;
    private readonly ctx;
    private readonly engineConfig;
    private readonly notifyNonIm;
    private readonly notifyMinIntervalMs;
    private readonly notifySettleMs;
    private readonly notifyBodyChars;
    /** 插件配置里的子 Agent 监听：账号没显式选过时的默认值。 */
    private readonly notifySubagentDefault;
    private readonly notifyDefaultDetailed;
    private readonly notifyHistoryTurns;
    private store;
    private readonly running;
    private readonly proxyUrlCache;
    private readonly diagnosticJobs;
    private readonly diagnosticAbort;
    private readonly channelOperations;
    private apiDisposers;
    private disposed;
    constructor(options: {
        ctx: Context;
        stateDir: string;
        log: (line: string) => void;
        engineConfig: EngineConfig;
        /** 关掉后不再为非 IM 会话接线通知器，`/notify` 也明确回不支持。 */
        notifyNonIm?: boolean;
        notifyMinIntervalMs?: number;
        notifySettleMs?: number;
        notifyBodyChars?: number;
        /** 子 Agent 监听的账号级默认值；`/notify subagent on|off` 可以覆盖它。 */
        notifySubagent?: boolean;
        /** 账号级默认：所有会话都按详细渲染（`notifyVerbosity: detail`）。 */
        notifyDefaultDetailed?: boolean;
        /** 详细模式附带的最近轮数。 */
        notifyHistoryTurns?: number;
    });
    list(): ChannelView[];
    private hydrateProxyUrl;
    private hydrateProxyUrls;
    private accountView;
    accountGroupLabel(accountId: string, state: ChannelState | undefined, multiAccount: boolean): string;
    channelSessions(): ChannelSessionGroup[];
    /**
     * 承担非 IM 会话推送的账号。
     *
     * 只有「运行中 + 渠道实现了通知投递 + 解析得出目标 + 没被 /notify off 关掉」
     * 的账号参与；多账号时取第一个，避免同一条动态在几个机器人之间重复推送。
     */
    /** 指定账号的原始记录；`/notify` 的读写都按「当前账号」走，不跟着第一个账号跑。 */
    private accountEntry;
    private notifyAccount;
    /**
     * 解析推送目标。带 `sessionId` 时按会话级名单判定：
     * 显式关闭的不推、白名单里的照推（哪怕账号全局关着）、其余跟随全局。
     */
    private notifyTarget;
    /**
     * 会话级有效开关：显式写过就用它，否则看账号默认。
     *
     * 账号默认 `notifyDefault` 缺省是关的——新开的对话不再自动推送，
     * 要用 `/notify all` 或右键「监听」显式开启。
     */
    private sessionNotifyEnabled;
    /** 账号默认是否「全部监听」：全局总闸 + 未标记会话默认开。 */
    private globalListening;
    /**
     * 推送目标的解析顺序：显式配置 → 机器人主人 → 白名单首个用户 → 最近登记的聊天。
     *
     * 显式配置用 `g:` 前缀区分群聊，和 QQ 渠道的 chatId 编码一致，重启后仍能路由。
     */
    private resolveNotifyChat;
    private notifyStatus;
    /** `/notify all`：全开→全关；全关或部分关→全开。子 Agent 设置原样保留。 */
    private toggleNotifyAll;
    /** `/notify <短id>` / `/notify on|off` 的会话级写入。 */
    private setNotifySession;
    /**
     * 子 Agent 是否也监听：账号显式选过就用它，否则用插件配置（`notifySubagent`，默认否）。
     *
     * 与 tlnotify 的 `events.includeSubagent` 同一开关，只是落在这个账号的配置里——
     * 一次任务可能有十几个子 Agent，默认只听主会话。
     */
    private includeSubagent;
    /**
     * 某个父会话的子 Agent 是否也监听：全局开关与它自己的开关**都**开着才算。
     *
     * 逐会话开关缺省跟随全局，所以不写这一项时行为与旧版一致。
     */
    private subagentWatched;
    private setNotify;
    /**
     * 侧栏右键菜单：切换某个会话的监听 / 响应。
     *
     * - 监听：写会话级开关（显式开或关），立即影响推送与图标。
     * - 响应：按聊天处理（暂停普通消息 / 恢复），与 `/respond on|off` 等价。
     */
    private setSessionFlags;
    private notifyEvents;
    connect(id: ChannelId, config?: Record<string, string>, settings?: Record<string, unknown>): Promise<{
        ok: boolean;
        error?: string;
        accountId?: string;
        created?: boolean;
        newIdentity?: boolean;
    }>;
    private connectNow;
    setReceive(id: string, receiveEnabled: boolean): Promise<{
        ok: boolean;
        error?: string;
    }>;
    private setReceiveNow;
    disconnect(id: string): Promise<void>;
    private disconnectNow;
    remove(id: string): Promise<void>;
    private removeNow;
    recoverMappedSessions(): Promise<void>;
    attachMappedSessions(active: () => boolean): Promise<void>;
    initEnabled(): Promise<void>;
    registerApi(ctx: Context): void;
    disposeApi(): void;
    getEntryLocation(): EntryLocation;
    setEntryLocation(location: EntryLocation): Promise<EntryLocation>;
    getSidebarEntry(): boolean;
    setSidebarEntry(enabled: boolean): Promise<boolean>;
    getTaskTreeSessions(): boolean;
    setTaskTreeSessions(enabled: boolean): Promise<boolean>;
    currentAssistant(): AssistantModel | undefined;
    updateAccount(accountId: string, input: Record<string, unknown>): Promise<{
        ok: boolean;
        error?: string;
        account?: AccountView;
    }>;
    /** 查询平台或现有连接心跳；同账号合并请求，总等待 12 秒，不启动接收器。 */
    checkAccount(accountId: string): Promise<AccountDiagnosticResult>;
    reconnect(accountId: string): Promise<{
        ok: boolean;
        error?: string;
    }>;
    setAssistant(input: {
        provider?: unknown;
        model?: unknown;
        cwd?: unknown;
        permission?: unknown;
    }): {
        ok: boolean;
        error?: string;
        assistant?: AssistantModel;
        cwd?: string;
        permission?: PermissionPreset;
    };
    private applyAssistant;
    currentWorkspace(): string;
    /** 宿主已提供工作区列表时，空列表和未登记路径都不能保存。列表不可用时保持原行为。 */
    private workspaceSaveError;
    private registeredWorkspacePaths;
    private applyWorkspace;
    currentPermission(): PermissionPreset;
    private applyPermission;
    permissionOptions(): PermissionOptionView[];
    private permissionPresets;
    private listModelCatalog;
    private startOne;
    private stopOne;
    private persistSecrets;
    private resolveSecrets;
    private migrateLegacyWeixinToken;
    private load;
    private migrateAccountSettings;
    private clearUnsupportedReasoningEfforts;
    private stableNameOrdinal;
    private normalizeAccountSettings;
    private accountIdFor;
    private resolveAccountId;
    private platformOf;
    private accountStateDir;
    /** 与 Chat 使用同一预设名册，不向客户端暴露预设文件路径。 */
    private agentPresetOptions;
    private accountEngineConfig;
    /** 分段间隔区间：账号设置优先，其次插件配置，最后回落到 1–2 秒；上下界颠倒时自动对调。 */
    private segmentDelayRange;
    /** 分段回复的系统提示说明；未绑定或该账号没开启时返回空串，由引擎判断。 */
    segmentInstructionForSession(sessionId: string): string;
    /** 飞书/Lark 群聊发送者元信息系统提示；未绑定或非飞书群聊时返回空串。 */
    groupContextInstructionForSession(sessionId: string): string;
    pendingRequests(): Array<PendingRequest & {
        channelId: string;
    }>;
    approve(id: string, userId: string): boolean;
    deny(id: string, userId: string): boolean;
    private seedAllowedUser;
    private requestAuthorization;
    private flush;
}
export {};
//# sourceMappingURL=manager.d.ts.map