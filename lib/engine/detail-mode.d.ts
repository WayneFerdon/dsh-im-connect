export interface DetailState {
    sessions: string[];
    updatedAt?: string;
}
export declare class DetailModeStore {
    private readonly file?;
    private readonly sessions;
    private readonly limit;
    constructor(file?: string, options?: {
        limit?: number;
    });
    isDetailed(sessionId: string): boolean;
    /** 返回是否真的变了：重复 `/detail on` 不写盘，也不刷 updatedAt。 */
    setDetailed(sessionId: string, on: boolean): boolean;
    list(): string[];
    private flush;
}
//# sourceMappingURL=detail-mode.d.ts.map