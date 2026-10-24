import Schema from '@deepseek-ai/schemastery';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { mkdirSync } from 'node:fs';
import { ChannelManager } from './manager.js';
import { createRotatingFileAppender } from './engine/file-log.js';
import { registerPluginUpdater } from './plugin-updater.js';
import { EFFECT_PREFIX, PACKAGE_NAME, PLUGIN_NAME, STATE_DIR, UPDATE_ENDPOINT } from './identity.js';
export const name = PLUGIN_NAME;
export const inject = [
    'webServer',
    'credentials',
    'agents',
    'agentPresets',
    'agentDefaultModel',
    'llm',
    'permissionPresets',
];
export const Config = Schema.object({
    stateDir: Schema.string().default(''),
    cwd: Schema.string().default(process.cwd()),
    provider: Schema.string().default(''),
    model: Schema.string().default(''),
    agentPreset: Schema.string().default('standard'),
    mergeTimeoutSecs: Schema.number().default(5),
    topicNaming: Schema.union(['once', 'follow', 'off']).default('once'),
    notifyNonIm: Schema.boolean().default(true),
    notifyIntervalSecs: Schema.number().default(5),
    notifySettleSecs: Schema.number().default(1.2),
    notifyBodyChars: Schema.number().default(600),
    notifySubagent: Schema.boolean().default(false),
    notifyVerbosity: Schema.union(['brief', 'detail']).default('brief'),
    notifyHistoryTurns: Schema.number().default(3),
    updater: Schema.boolean(),
    onlineUpdate: Schema.boolean(),
});
export function apply(ctx, config) {
    // fork 没有发布到 npm：默认关掉在线更新，否则设置页会一直显示「检查失败」。
    // 需要时在 profile 补丁里写 `updater: true` 显式打开。
    const hostUpdateDisabled = config.updater !== true || config.onlineUpdate === false;
    const permissionPresets = ctx.permissionPresets;
    const stateDir = config.stateDir !== ''
        ? config.stateDir
        : join(process.env.DSH_HOME ?? join(homedir(), '.dsh'), STATE_DIR);
    mkdirSync(stateDir, { recursive: true });
    const logFile = join(stateDir, 'gateway.log');
    const fileLog = createRotatingFileAppender(logFile);
    const log = (line) => {
        const stamped = `${new Date().toISOString()} ${line}`;
        ctx.logger(name).info(line);
        fileLog.append(`${stamped}\n`);
    };
    const engineConfig = {
        cwd: config.cwd || process.cwd(),
        provider: config.provider,
        model: config.model,
        agentPreset: config.agentPreset || 'standard',
        mergeTimeoutSecs: config.mergeTimeoutSecs || 5,
        permissionPreset: permissionPresets.defaultPreset,
        topicNaming: config.topicNaming ?? 'once',
    };
    const applyStarted = Date.now();
    const manager = new ChannelManager({
        ctx,
        stateDir,
        log,
        engineConfig,
        hostUpdateDisabled,
        notifyNonIm: config.notifyNonIm !== false,
        notifyMinIntervalMs: Math.max(0, (Number.isFinite(config.notifyIntervalSecs) ? config.notifyIntervalSecs : 5) * 1000),
        notifySettleMs: Math.max(0, (Number.isFinite(config.notifySettleSecs) ? config.notifySettleSecs : 1.2) * 1000),
        notifyBodyChars: Math.max(50, Number.isFinite(config.notifyBodyChars) ? config.notifyBodyChars : 600),
        notifySubagent: config.notifySubagent === true,
        notifyDefaultDetailed: config.notifyVerbosity === 'detail',
        notifyHistoryTurns: Math.max(0, Math.floor(Number.isFinite(config.notifyHistoryTurns) ? config.notifyHistoryTurns : 3)),
    });
    log(`[boot] ChannelManager 构造 ${Date.now() - applyStarted}ms`);
    ctx.effect(() => registerPluginUpdater(ctx, {
        endpoint: UPDATE_ENDPOINT,
        packageName: PACKAGE_NAME,
        manifestUrl: new URL('../package.json', import.meta.url),
        isEnabled: async () => !hostUpdateDisabled && manager.isUpdateEnabled(),
    }), `${EFFECT_PREFIX}.plugin-updater`);
    ctx.effect(() => {
        manager.registerApi(ctx);
        // 卸载或初始化失败后不再恢复会话；保留一个完整异常链，避免后台拒绝终止宿主。
        void manager.initEnabled().then(() => manager.attachMappedSessions()).catch(error => {
            fileLog.append(`${new Date().toISOString()} [boot] 初始化失败: ${error instanceof Error ? error.message : String(error)}\n`);
        });
        log(`[boot] apply 完成 ${Date.now() - applyStarted}ms`);
        return () => { manager.disposeApi(); void fileLog.flush(); };
    }, `${EFFECT_PREFIX}.serve`);
}
export { CHANNEL_META, CHANNEL_ORDER, listChannelMeta } from './channels/meta.js';
export { IM_ORIGIN, IM_SESSION_PREFIX, createImSessionId, isImOrigin, isImSessionId, isTaskSession, sessionKeyOf, } from './engine/session-id.js';
export { splitText } from './engine/split.js';
//# sourceMappingURL=index.js.map