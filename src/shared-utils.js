// C-1 重复工具收口：8 组逐字节真重复函数的唯一实现。
// 导出名描述语义差异；各调用方用 `import { X as 原名 }` 保持调用点原样。
import fs from 'node:fs';
import path from 'node:path';

export function clampIntFloor(v, def, min, max) {
  const n = Number(v);
  if (!Number.isFinite(n)) return def;
  return Math.min(max, Math.max(min, Math.floor(n)));
}

export function clampIntRound(value, fallback, min, max) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.round(n)));
}

export function numClamped(v, fallback, min, max) {
  const n = Number(v);
  return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : fallback;
}

export function numOrDefault(v, dflt = 0) {
  const n = Number(v);
  return Number.isFinite(n) ? n : dflt;
}

export function clampNumLoose(v, def, min, max) {
  const n = Number(v);
  if (!Number.isFinite(n)) return def;
  return Math.min(max, Math.max(min, n));
}

export function clampNumStrict(v, lo, hi) {
  const n = Number(v);
  if (!Number.isFinite(n)) return null;
  return Math.min(hi, Math.max(lo, n));
}

export function absPathJoin(root, file) {
  return path.isAbsolute(file) ? file : path.join(root || '', file);
}

export function atomicWriteText(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, text, 'utf8');
  fs.renameSync(tmp, file);
}

export function withTimeoutUnref(promise, ms, label) {
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      const timer = setTimeout(() => reject(new Error(`${label} 超时 ${ms}ms`)), ms);
      timer.unref?.();
    })
  ]);
}

// JSONL 读取（2026-12-11 晚收口）：content-source / desire / egress-guard / permission 四个模块
// 各抄了一份逐字节相同的实现，arch-gate 把它记成「同名重复 4 处」。坏行跳过、文件不在返回空数组。
export function readJsonl(file, { limit = 0 } = {}) {
  let rows;
  try {
    rows = fs.readFileSync(file, 'utf8')
      .split(/\r?\n/)
      .filter(Boolean)
      .map((l) => { try { return JSON.parse(l); } catch { return null; } })
      .filter(Boolean);
  } catch {
    return [];
  }
  const n = Number(limit);
  return n > 0 ? rows.slice(-n) : rows;
}

// 整份 JSON 读取（2026-12-11 夜收口）：读不到 / 解析不了都返回 fallback，不抛。
// 语义就是 memory-consolidate-lib / memory-scale 里那两行 try-catch，收一处免得长成第 8 份。
export function readJson(file, fallback = null) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; }
}
