import type { ChannelAdapter, ImMessage } from './types.js';
/** displayValue 仅用于文字提示；执行始终读取服务端保存的 value。 */
export interface Choice {
    label: string;
    value: string;
    displayValue?: string;
    /** 编号和说明已由调用方写入正文；仍保留按钮及服务端动作。 */
    textIncluded?: boolean;
    /** 按钮上的文字（不含序号）；缺省时按 label / 指令自动选取。 */
    buttonText?: string;
    /** label 压不进按钮时改为直接显示这条指令；缺省取 value。 */
    fallbackCommand?: string;
    /**
     * 每行放几个按钮。长 id 列表（会话、工作区、模型）设 1：一行一个才看得全；
     * 主菜单这类固定短标签可以设 3，排成整齐的方阵。缺省交给渠道按文本自适应。
     */
    columns?: number;
}
/** 单个按钮文本的默认预算（码点）；渠道可用 choiceLimits.maxButtonText 覆盖。 */
export declare const CHOICE_BUTTON_TEXT_MAX = 18;
/**
 * 单颗按钮的文本预算（含序号前缀）。
 *
 * 渠道可以按列数放宽：单列按钮占满整行，长路径、模型 id 才放得下；多列按钮只能留短标签。
 */
export declare function choiceButtonRoom(channel: ChannelAdapter, columns?: number): number;
/** 整张卡片的列数：取最保守（最小）的那个，缺省表示交给渠道自适应。 */
export declare function choiceColumns(choices: readonly Choice[]): number | undefined;
/**
 * 按钮上显示的按钮信息。
 *
 * 原生提问、审批的选项用自己的固定文本；菜单项或扩展命令压不出短描述时（尤其是带长 id
 * 的指令），与其截成半句话，不如把指令本身放到按钮上——用户要看得到要点哪个，也要能在
 * 不支持按钮的客户端照着敲。`index < 0` 时不加序号前缀（例如只能用命令回复的导航卡片）。
 */
export declare function choiceButtonText(choice: Choice, index: number, max?: number): string;
/** 所有按钮只携带随机索引；服务端保留动作，并绑定账号、聊天、操作者和会话。 */
export declare class ChoiceStore {
    private readonly log;
    private entries;
    private scopes;
    constructor(log?: (line: string) => void);
    private close;
    private retire;
    private key;
    private matchesKey;
    clear(channel?: string): void;
    show(channel: ChannelAdapter, msg: ImMessage, text: string, choices: Choice[], session?: string, valid?: () => boolean, hint?: string, allowNumber?: boolean): Promise<string>;
    /** 这张卡片属于哪个会话：按钮回调可能落在一个没有绑定的聊天里（通知路径）。 */
    sessionOf(token?: string): string | undefined;
    resolve(channel: string, msg: ImMessage, session?: string, allowNumber?: boolean): string | undefined;
}
//# sourceMappingURL=choices.d.ts.map