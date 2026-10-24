import type { ChannelAdapter } from '../engine/types.js';
export interface QqChannelConfig {
    appId?: string;
    appSecret?: string;
    additionalImageHosts?: readonly string[];
    host?: {
        get(name: string): unknown;
    };
}
interface QQMsgElement {
    content?: string;
    author?: {
        id?: string;
        user_openid?: string;
        member_openid?: string;
        username?: string;
    };
    attachments?: Array<{
        content_type?: string;
        url?: string;
        filename?: string;
        size?: number;
    }>;
    msg_elements?: QQMsgElement[];
}
/** 被动引用的 msg_id / event_id 已经过期或被用掉：换一条通路即可，不是内容问题。 */
export declare function isQqInvalidReference(error: unknown): boolean;
/**
 * 平台是否明确拒绝「主动推送」。
 *
 * 只认官方错误码或措辞：普通 403 也可能只是机器人自身权限不足，超时和断网更
 * 不代表没有主动消息权限。把它们当拒绝，会让通知在无关故障时白白降级到一条
 * 大概率也已过期的被动回复上。
 */
export declare function isQqProactiveRejection(error: unknown): boolean;
export declare function cleanQqText(text: string): string;
/** 从 QQ 消息的 msg_elements 中提取引用内容，格式为 [引用 作者: 内容]。 */
export declare function extractQqQuote(elements?: QQMsgElement[]): string;
/** QQ 富媒体上传的 file_type：1 图片、2 视频、4 文件。先看魔数再看扩展名，因为文件可能被改名。 */
export declare function qqUploadFileType(name: string, data: Uint8Array): 1 | 2 | 4;
export declare function createQqChannel(config: QqChannelConfig, log: (line: string) => void): ChannelAdapter | undefined;
export {};
//# sourceMappingURL=qq.d.ts.map