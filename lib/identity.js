/**
 * fork 身份的单一来源（服务端）。
 *
 * 为什么需要：上游 `@michengai/dsh-im-connect` 与本 fork 要能同时装进同一个 profile。
 * 只要包名、插件名、状态目录、HTTP 前缀中有一处重复，两者就会互相踩：加载器按包名去重、
 * 状态目录会写同一份 channels.json、HTTP 前缀会抢同一个路由。
 *
 * 这里只放服务端；客户端包（`client.js`）里的同一组身份由 `scripts/fork-identity.mjs`
 * 在构建时改写（`npm run build` 会校验两边一致，见 tests/identity.test.mjs）。
 * 换名时改这两个文件即可，其余代码不要写死字符串。
 */
export const PACKAGE_NAME = 'dsh-im-connect-fork';
export const PLUGIN_NAME = PACKAGE_NAME;
/** 默认状态目录名（`$DSH_HOME/<name>`），必须与上游区分，否则两边写同一份配置。 */
export const STATE_DIR = PACKAGE_NAME;
/** HTTP 前缀：`/api/<name>`。 */
export const API_BASE = `/api/${PACKAGE_NAME}`;
/** 路由分段用的前缀（不含 /api）。 */
export const API_PREFIX = PACKAGE_NAME;
/** effect 名称前缀，日志与错误里能一眼看出属于哪个插件。 */
export const EFFECT_PREFIX = 'im-connect-fork';
/** 在线更新端点：上游路径带 `michengai`，这里沿用同一形状但换成自己的包名。 */
export const UPDATE_ENDPOINT = `/api/michengai/${PACKAGE_NAME}/update`;
//# sourceMappingURL=identity.js.map