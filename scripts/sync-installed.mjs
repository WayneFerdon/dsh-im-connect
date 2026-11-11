/**
 * 把构建产物同步到「已安装副本」。
 *
 * 为什么需要单独一步：profile 里的 `node_modules/dsh-im-connect-fork/lib` 与仓库的
 * `lib/` 平时是**硬链接**，所以 `tsc` 写文件就等于改副本。但 `git merge`、`git checkout`
 * 会用重命名换掉文件（新 inode），硬链接就此断开——之后无论怎么 `npm run build`，
 * 副本都还是旧代码。表现是「改了不生效」，更糟的是两个模块新旧错配。
 *
 * 这里用截断写入（`writeFileSync` 到已有文件）而不是复制/重命名：
 * 硬链接仍然保持，副本与仓库继续共享同一份内容。
 *
 * 副本不存在（CI、干净克隆、别人机器）时静默跳过，不让构建失败。
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(fileURLToPath(new URL('..', import.meta.url)))
const dshHome = process.env.DSH_HOME ?? join(homedir(), '.dsh')
const installed = join(dshHome, 'profiles', 'desktop', 'node_modules', 'dsh-im-connect-fork')

if (!existsSync(installed)) {
  console.log('sync-installed: 未找到已安装副本，跳过')
  process.exit(0)
}

/** 需要同步的目录与单文件：运行时真正会被加载的东西。 */
const directories = ['lib', 'assets']
const files = ['package.json']

let copied = 0
let skipped = 0

function sync(relPath) {
  const from = join(root, relPath)
  const to = join(installed, relPath)
  if (!existsSync(from)) return
  let content
  try {
    content = readFileSync(from)
  } catch {
    return
  }
  try {
    if (existsSync(to) && readFileSync(to).equals(content)) {
      skipped += 1
      return
    }
    // 目录不存在时先建（例如上游新增的 assets/）。
    mkdirSync(join(to, '..'), { recursive: true })
    writeFileSync(to, content)
    copied += 1
  } catch (error) {
    console.log(`sync-installed: 写入 ${relPath} 失败（${error instanceof Error ? error.message : error}）`)
  }
}

function walk(dir) {
  for (const item of readdirSync(join(root, dir), { withFileTypes: true })) {
    const relPath = join(dir, item.name)
    if (item.isDirectory()) walk(relPath)
    else if (item.isFile()) sync(relPath)
  }
}

for (const dir of directories) {
  if (!existsSync(join(root, dir)) || !existsSync(join(installed, dir))) continue
  walk(dir)
}
for (const file of files) sync(file)

console.log(`sync-installed: 已安装副本更新 ${copied} 个文件，${skipped} 个未变化（${relative(root, installed)}）`)
