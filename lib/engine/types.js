/** 通知在两条通路上都发不出去：调用方只记录，不重试，也不当作「可能已送达」。 */
export class NotificationUnavailable extends Error {
    name = 'NotificationUnavailable';
}
/** 思考过程截断提示语（基础文案）。 */
export const DEFAULT_TRUNCATED_NOTE = '…（已截断，完整内容见网页会话）';
/** 思考过程单条消息的默认最大字符预算（普通单条消息渠道如 Telegram 适用）。 */
export const DEFAULT_THINKING_MAX_CHARS = 3_500;
//# sourceMappingURL=types.js.map