import type { Choice } from './choices.js';
/** 命令回复的文字排版与扩展命令指引；不推断宿主执行结果。 */
export declare function oneLine(value: string, limit?: number): string;
export declare function related(...items: string[]): string;
/**
 * 按钮上的短 id：去掉命令与 id 前缀（`/session session-…`），只留能认出这一条的
 * 那几个字符。完整 id 仍在正文与 value 里，桌面端照着敲也有效。
 */
export declare function shortChoiceId(id: string, max?: number): string;
/** 会话按钮文本：`短hash 名称`；序号由 choiceButtonText 统一加在最前面。 */
export declare function sessionChoiceButtonText(sessionId: string, title?: string): string;
/**
 * 工作区按钮文本：`名称 路径`。
 *
 * 名称说明是哪个项目，路径用省略中段保留根目录与最后一级目录；没有名称时只放路径。
 * 名称最多占四成，免得长项目名把路径挤没了。
 */
export declare function workspaceChoiceButtonText(title: string | undefined, path: string, max?: number): string;
/**
 * 模型按钮文本：`provider/model 名称`，装不下就**省略中间**——
 * 开头是 provider、结尾是具体型号，这两头才是挑模型时真正要认的。
 */
export declare function modelChoiceButtonText(groupId: string, modelId: string, modelName: string | undefined, max?: number): string;
/**
 * 按钮上的长 id（工作区路径、模型名）：装不下就省略中间，保留开头和结尾——
 * 路径的头部说明它在哪个盘、哪个根目录，尾部才是真正要挑出来的那一级目录。
 *
 * 尾部尽量保住完整最后一段（`/项目名` 比 `-name` 好认），只有它长过半格时才退回到
 * 三分之一；这样省略号后面还能读出是哪个项目。
 */
export declare function ellipsisMiddle(value: string, max?: number): string;
/** 导航只提供查询和选择入口；不把停止、清空等操作作为通用快捷按钮。 */
export declare function commandNavigation(command: string, hasSession: boolean): Choice[];
/**
 * 扩展命令没有稳定的短名字可压成按钮，按钮直接写成指令本身：
 * 手机上能点，桌面端不支持按钮时照着敲也一样用。
 */
export declare function extensionNavigation(command: string, goal?: {
    phase?: string;
    activation?: string;
}): Choice[];
export declare const extensionHelp: () => Record<string, string>;
/** options.tips 关闭或后续已有按钮时不再在正文重复同一批命令。 */
export declare function extensionReply(command: string, result: {
    kind: string;
    text?: string;
}, goal?: {
    phase?: string;
    activation?: string;
}, options?: {
    tips?: boolean;
}): string;
//# sourceMappingURL=command-replies.d.ts.map