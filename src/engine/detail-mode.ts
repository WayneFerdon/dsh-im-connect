/**
 * 详细模式名单：哪些会话的通知要带完整上下文。
 *
 * 与 tlnotify 的 `detail` / `undetail` 同一语义——精简是默认，按会话升级；
 * 名单落盘，重启不丢。区别只在于这里没有按钮，入口是 `/detail` 命令。
 *
 * 只存会话 id，不存正文：名单本身不是敏感数据，但也没必要把通知内容再抄一份。
 */
import { JsonStateFile } from './json-state.js'

export interface DetailState {
  sessions: string[]
  updatedAt?: string
}

export class DetailModeStore {
  private readonly file?: JsonStateFile<DetailState>
  private readonly sessions = new Set<string>()
  private readonly limit: number

  constructor(file?: string, options: { limit?: number } = {}) {
    this.limit = Math.max(1, options.limit ?? 100)
    this.file = file ? new JsonStateFile<DetailState>(file, { sessions: [] }) : undefined
    const state = this.file?.read()
    for (const id of Array.isArray(state?.sessions) ? state.sessions : []) {
      if (typeof id === 'string' && id !== '') this.sessions.add(id)
    }
  }

  isDetailed(sessionId: string): boolean {
    return this.sessions.has(sessionId)
  }

  /** 返回是否真的变了：重复 `/detail on` 不写盘，也不刷 updatedAt。 */
  setDetailed(sessionId: string, on: boolean): boolean {
    if (sessionId === '') return false
    const changed = on ? !this.sessions.has(sessionId) : this.sessions.delete(sessionId)
    if (!changed) return false
    if (on) {
      this.sessions.add(sessionId)
      if (this.sessions.size > this.limit) {
        // Set 保持插入顺序：先升级的会话先出，和 tlnotify 的「最近名单」语义一致。
        const oldest = this.sessions.values().next().value
        if (oldest !== undefined && oldest !== sessionId) this.sessions.delete(oldest)
      }
    }
    this.flush()
    return true
  }

  list(): string[] {
    return [...this.sessions]
  }

  private flush(): void {
    try {
      this.file?.write({ sessions: this.list(), updatedAt: new Date().toISOString() })
    } catch {
      // 落盘失败不回滚内存：这次仍然生效，下次成功写入会把名单补齐。
    }
  }
}
