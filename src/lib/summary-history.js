/**
 * 摘要版本归档。
 *
 * 为什么需要：`SummaryStore` 每压一次就**覆盖**上一版，改错了没处找回；
 * 而且用户明确要求"过期/被推翻的摘要不要删，留在网页里能审"。
 * 所以每次写入新摘要前，把旧的那版**追加**到 `<memory>/summary-history/<key>.jsonl`。
 *
 * 只追加、不删除；文件按 key 分（一个群一个文件），查询/审计都直接按 key 读。
 * 写入失败只记日志——归档是审计功能，不能因为它挂掉就影响聊天。
 */
import fs from 'node:fs';
import path from 'node:path';

const MAX_BODY = 20_000;

/** key → 安全的文件名（`group:xxx` → `group_xxx`），防目录穿越。 */
function fileOf(dir, key) {
  const safe = String(key ?? '').replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 120);
  return safe ? path.join(dir, `${safe}.jsonl`) : '';
}

export class SummaryHistory {
  constructor({ dir = '', log = () => {} } = {}) {
    this.dir = dir || '';
    this.log = log;
    this.enabled = Boolean(dir);
    if (this.enabled) {
      try {
        fs.mkdirSync(dir, { recursive: true });
      } catch (err) {
        this.log(`摘要归档目录不可用（${dir}）：${err?.message ?? err}`);
        this.enabled = false;
      }
    }
  }

  /**
   * 记一版。
   *
   * @param {string} key 会话 key
   * @param {object} rec
   *   text   这一版摘要正文
   *   at     写入时刻
   *   cursor 压到哪条消息的 ts（用于回溯"这段摘要对应哪段对话"）
   *   from   这一版覆盖的**起始** ts（上一版的 cursor），没有就 0
   *   reason 为什么更新（第 N 轮 / 换会话前 / 手动编辑）
   *   by     'auto' | 'manual'
   */
  push(key, rec = {}) {
    if (!this.enabled) return false;
    const file = fileOf(this.dir, key);
    if (!file) return false;
    const text = String(rec.text ?? '').slice(0, MAX_BODY);
    if (!text.trim()) return false;
    const row = {
      ts: Number(rec.at) || Date.now(),
      text,
      cursor: Number(rec.cursor) || 0,
      from: Number(rec.from) || 0,
      turns: Number(rec.turns) || 0,
      reason: String(rec.reason ?? '').slice(0, 120),
      by: rec.by === 'manual' ? 'manual' : 'auto',
    };
    try {
      fs.appendFileSync(file, `${JSON.stringify(row)}\n`, 'utf8');
      return true;
    } catch (err) {
      this.log(`写摘要历史失败（${key}）：${err?.message ?? err}`);
      return false;
    }
  }

  /** 读某个会话的全部历史，最新在前。坏行跳过（宁少一条，别整页打不开）。 */
  list(key, { limit = 200 } = {}) {
    if (!this.enabled) return [];
    const file = fileOf(this.dir, key);
    if (!file) return [];
    let text = '';
    try {
      text = fs.readFileSync(file, 'utf8');
    } catch {
      return [];
    }
    const out = [];
    for (const line of text.split('\n')) {
      const raw = line.trim();
      if (!raw) continue;
      try {
        const rec = JSON.parse(raw);
        if (rec && typeof rec === 'object' && rec.text) out.push(rec);
      } catch {
        /* 半行/坏行 */
      }
    }
    return out.slice(-Math.max(1, Number(limit) || 200)).reverse();
  }

  /** 有多少版（状态面板显示"压过几次"）。 */
  count(key) {
    return this.list(key, { limit: 100_000 }).length;
  }
}
