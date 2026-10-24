/** 通知在两条通路上都发不出去：调用方只记录，不重试，也不当作「可能已送达」。 */
export class NotificationUnavailable extends Error {
    name = 'NotificationUnavailable';
}
//# sourceMappingURL=types.js.map