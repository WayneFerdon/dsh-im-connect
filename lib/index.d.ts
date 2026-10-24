/**
 * dsh-im-connect fork 的 Host 半边：IM 助理。
 *
 * 与上游插件并存的全部身份（包名、插件名、状态目录、HTTP 前缀）都来自 `./identity.js`，
 * 不要在别处写死字符串。
 */
import type { Context } from '@deepseek-ai/cordis';
import Schema from '@deepseek-ai/schemastery';
import type { TopicMode } from './engine/topic-title.js';
export declare const name = "dsh-im-connect-fork";
export declare const inject: string[];
export interface PluginConfig {
    stateDir: string;
    cwd: string;
    provider: string;
    model: string;
    agentPreset: string;
    mergeTimeoutSecs: number;
    topicNaming: TopicMode;
    /** 非 IM 会话（网页/桌面发起）的动态是否推到 IM；默认开启。 */
    notifyNonIm: boolean;
    /** 同一会话两条通知的最小间隔秒数，默认 5。 */
    notifyIntervalSecs: number;
    /** 回合结束后的静默期秒数：期间开新轮就作废，默认 1.2。 */
    notifySettleSecs: number;
    /** 通知正文的摘要上限（字符），默认 600。 */
    notifyBodyChars: number;
    /** 是否也推子 Agent 的事件；默认关闭。 */
    notifySubagent: boolean;
    /** 通知正文形态：brief（默认精简）/ detail（所有会话带完整上下文）。 */
    notifyVerbosity: 'brief' | 'detail';
    /** 详细模式附带的最近轮数，默认 3；0 关闭历史。 */
    notifyHistoryTurns: number;
    updater?: boolean;
    onlineUpdate?: boolean;
}
export declare const Config: Schema<PluginConfig>;
export declare function apply(ctx: Context, config: PluginConfig): void;
export { CHANNEL_META, CHANNEL_ORDER, listChannelMeta } from './channels/meta.js';
export { IM_ORIGIN, IM_SESSION_PREFIX, createImSessionId, isImOrigin, isImSessionId, isTaskSession, sessionKeyOf, } from './engine/session-id.js';
export { splitText } from './engine/split.js';
//# sourceMappingURL=index.d.ts.map