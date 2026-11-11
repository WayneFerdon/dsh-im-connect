/**
 * dsh-im-connect fork 的 Host 半边：IM 助理。
 *
 * 与上游插件并存的全部身份（包名、插件名、状态目录、HTTP 前缀）都来自 `./identity.js`，
 * 不要在别处写死字符串。
 */
import type { Context } from '@deepseek-ai/cordis';
import Schema from '@deepseek-ai/schemastery';
import type { EngineConfig } from './engine/types.js';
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
    /** 打开后助手按标记把一次回复拆成多条消息。 */
    segmentReply?: boolean;
    /** 分段回复的标记，必须独占一行。 */
    segmentMarker?: string;
    /** 相邻两条分段消息之间随机间隔的下界（秒）。 */
    segmentDelayMinSecs?: number;
    /** 相邻两条分段消息之间随机间隔的上界（秒）。 */
    segmentDelayMaxSecs?: number;
    /** 思考过程折叠消息；缺省关闭，只有渠道实现 sendThinking 时才生效。 */
    thinkingDisplay?: EngineConfig['thinkingDisplay'];
}
export declare const Config: Schema<PluginConfig>;
export declare function apply(ctx: Context, config: PluginConfig): void;
export { CHANNEL_META, CHANNEL_ORDER, listChannelMeta } from './channels/meta.js';
export { IM_ORIGIN, IM_SESSION_PREFIX, IM_SESSION_PREFIX_LEGACY, createImSessionId, isImOrigin, isImSessionId, isTaskSession, sessionKeyOf, } from './engine/session-id.js';
export { splitText } from './engine/split.js';
//# sourceMappingURL=index.d.ts.map