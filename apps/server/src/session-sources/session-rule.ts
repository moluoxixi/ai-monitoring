import { BadRequestException } from '@nestjs/common';
import { parseClaudeDesktopTranscriptLine } from '../events/claude-desktop-parser';
import { createCodexSessionParser } from '../events/codex-session-parser';
import { parseQoderSessionLine } from '../events/qoder-session-parser';
import { stableId } from '../events/session-record';
import { recordValue } from '../utils/event-record';
import { MAX_ANSWER_TEXT_LENGTH, truncateTail } from '../utils/event-text';
import type { SessionRule } from './session-source.types';

type Row = Record<string, unknown>;
type Candidate = { session?: string; turn?: string; answer?: string; skip?: string; other?: string };
type PreviewResult = { line: number; hit?: string; skip?: string; other?: string };

const isRow = (value: unknown): value is Row => value !== null && typeof value === 'object' && !Array.isArray(value);
const validText = (value: unknown): value is string =>
  typeof value === 'string' && !!value.trim() && Buffer.byteLength(value) <= 4096;
const fail = (message: string): never => { throw new BadRequestException(message); };

function checkKeys(value: unknown, required: string[], optional: string[] = []): asserts value is Row {
  if (!isRow(value) || required.some(key => !Object.hasOwn(value, key))
    || Object.keys(value).some(key => !required.includes(key) && !optional.includes(key))) {
    fail('规则缺少必填字段或包含不支持的字段');
  }
}

// Rules only traverse own properties. No expressions, wildcards or inherited array methods.
function accessor(path: string, format: SessionRule['format'], mapping = false) {
  if (typeof path !== 'string' || path.length > 800) fail('字段路径无效');
  const parts = path.split('.');
  const fromBase = mapping && parts[0] === (format === 'json' ? '@root' : '@first');
  if (fromBase) parts.shift();
  if (!parts.length || parts.length > 12 || parts.some(part => !/^[A-Za-z0-9_-]{1,64}$/.test(part)
    || ['__proto__', 'prototype', 'constructor'].includes(part))) fail('字段路径无效，请使用点号分隔字段名');
  return (row: unknown, base?: unknown): unknown => {
    let node = fromBase ? base : row;
    for (const part of parts) {
      if (!node || typeof node !== 'object' || !Object.hasOwn(node, part)
        || (Array.isArray(node) && !/^\d+$/.test(part))) return undefined;
      node = (node as Row)[part];
    }
    return node;
  };
}

function compile(rule: SessionRule) {
  const { format, fields, records } = rule;
  const recursive = rule.pattern.startsWith('**/');
  const pattern = recursive ? rule.pattern.slice(3) : rule.pattern;
  const star = pattern.indexOf('*');
  const prefix = pattern.slice(0, star);
  const suffix = pattern.slice(star + 1);
  const guard = rule.where?.[0];
  const guardField = guard && accessor(guard.field, format);
  return {
    filename: (name: string, nested: boolean) => (!nested || recursive)
      && (star < 0 ? name === pattern : name.length >= pattern.length - 1
        && name.startsWith(prefix) && name.endsWith(suffix)),
    completion: accessor(rule.completion.field, format),
    guard: guardField && ((row: Row) => guardField(row) === guard.equals),
    records: records && records !== '$' ? accessor(records, format) : undefined,
    session: fields && accessor(fields.sessionId, format, true),
    turn: fields && accessor(fields.turnId, format, true),
    answer: fields?.answer === undefined ? undefined : accessor(fields.answer, format, true),
  };
}

// A saved revision gets its own rule object. Old accessors disappear with that revision.
const compiled = new WeakMap<SessionRule, ReturnType<typeof compile>>();
function matcher(rule: SessionRule) {
  let result = compiled.get(rule);
  if (!result) {
    result = compile(rule);
    compiled.set(rule, result);
  }
  return result;
}

export function parseRule(raw: unknown): SessionRule {
  checkKeys(raw, ['version', 'preset', 'name', 'root', 'pattern', 'format', 'completion'], ['fields', 'where', 'records']);
  if (raw.version !== 1 || typeof raw.preset !== 'string'
    || !['custom', 'codex', 'claude-desktop', 'qoder-cli'].includes(raw.preset)) fail('不支持的规则版本或预设');
  if (typeof raw.name !== 'string' || !raw.name.trim() || raw.name.length > 80
    || /[\x00-\x1f]/.test(raw.name)) fail('请填写 80 字以内的来源名称');
  if (typeof raw.root !== 'string' || raw.root.length > 4096) return fail('会话目录无效');
  const path = raw.root.replaceAll('\\', '/');
  if (!/^(?:~|[a-zA-Z]:)?\/.+/.test(path) || path.includes('//') || /[\x00-\x1f*?$]|%[^%]+%/.test(path)
    || path.split('/').some(part => part === '.' || part === '..')) fail('请填写绝对目录或 ~/ 子目录');
  if (raw.format !== 'json' && raw.format !== 'jsonl') fail('请指定 JSON 或 JSONL 格式');
  if (typeof raw.pattern !== 'string' || raw.pattern.length > 255 || raw.pattern.includes('..')
    || !/^(?:\*\*\/)?[A-Za-z0-9_.-]*\*?\.jsonl?$/.test(raw.pattern)
    || !raw.pattern.endsWith('.' + raw.format)) fail('文件匹配须与格式一致，例如 **/*.jsonl 或 **/session*.json');

  checkKeys(raw.completion, ['field', 'equals']);
  const value = raw.completion.equals;
  if (!validText(value) && typeof value !== 'boolean'
    && !Number.isFinite(value)) fail('完成值应为 4 KiB 以内的非空文本、有限数字或布尔值');
  if (raw.preset !== 'custom') {
    if (raw.format !== 'jsonl' || ['records', 'where', 'fields'].some(k => Object.hasOwn(raw, k))) {
      fail('内置预设仅支持 JSONL，不能替换身份字段或添加条件');
    }
  } else {
    checkKeys(raw.fields, ['sessionId', 'turnId'], ['answer']);
    if (Object.hasOwn(raw, 'records') && (raw.format !== 'json' || typeof raw.records !== 'string' || !raw.records)) {
      fail('只有 JSON 快照可以指定记录数组路径');
    }
    if (Object.hasOwn(raw, 'where')) {
      if (!Array.isArray(raw.where) || raw.where.length !== 1) return fail('仅支持一个附加条件');
      checkKeys(raw.where[0], ['field', 'equals']);
      if (!validText(raw.where[0].equals)) fail('附加条件值须为 4 KiB 以内的非空文本');
    }
  }
  const rule = raw as unknown as SessionRule;
  compiled.set(rule, compile(rule)); // Checks all paths, including format-specific @first / @root references.
  return rule;
}

export function matchesFile(rule: SessionRule, relativePath: string): boolean {
  if (!relativePath || typeof relativePath !== 'string' || relativePath.length > 4096 || /[:\x00-\x1f]/.test(relativePath)) return false;
  const path = relativePath.replaceAll('\\', '/');
  if (/(^|\/)\.{0,2}(\/|$)/.test(path)) return false;
  const slash = path.lastIndexOf('/');
  const name = path.slice(slash + 1);
  if (rule.preset === 'claude-desktop' && name.toLowerCase().endsWith('audit.jsonl')) return false;
  return matcher(rule).filename(name, slash >= 0);
}

function completionSkip(rule: SessionRule, row: Row): string | undefined {
  const test = matcher(rule);
  const { field, equals } = rule.completion;
  let value = test.completion(row);
  if (value === undefined) return '缺少 ' + field;
  if (rule.preset === 'codex' && field === 'payload.type' && equals === 'task_complete'
    && value === 'turn_complete') value = equals;
  if ((rule.preset === 'claude-desktop' || rule.preset === 'qoder-cli')
    && field === 'message.stop_reason' && equals === 'end_turn' && typeof value === 'string') value = value.toLowerCase();
  if (value !== equals) return typeof value === typeof equals ? '未满足完成条件' : '完成值类型不同';
  if (test.guard && !test.guard(row)) return '附加条件不符';
}

export const matchesCompletion = (rule: SessionRule, row: Row): boolean => !completionSkip(rule, row);

export function matchCustom(rule: SessionRule, row: Row, base: unknown): Candidate {
  const skip = completionSkip(rule, row);
  if (skip) return { skip };
  const test = matcher(rule);
  const session = stableId(test.session?.(row, base));
  const turn = stableId(test.turn?.(row, base));
  if (!session || !turn) return { skip: '缺少稳定的会话或回合 ID' };
  if (session.length > 512 || turn.length > 512) return { skip: '会话或回合 ID 超过 512 字' };
  const answer = test.answer?.(row, base);
  if (typeof answer !== 'string' || !answer.trim()) return { session, turn };
  // A single @root text field can be shared by every turn in a snapshot.
  return { session, turn, answer: answer.length > MAX_ANSWER_TEXT_LENGTH
    ? truncateTail(answer.slice(-2 * MAX_ANSWER_TEXT_LENGTH), MAX_ANSWER_TEXT_LENGTH) : answer };
}

export function snapshotRows(rule: SessionRule, base: unknown): Row[] {
  const rows = !rule.records ? [base] : rule.records === '$' ? base : matcher(rule).records?.(base);
  if (Array.isArray(rows) && rows.length > 2000) fail('单个快照最多支持 2,000 条记录');
  if (!Array.isArray(rows) || !rows.every(isRow)) return fail('快照需要对象记录，请检查记录数组路径');
  return rows;
}

function sampleRecords(rule: SessionRule, sample: string) {
  if (typeof sample !== 'string' || Buffer.byteLength(sample) > 1048576) fail('试配样本须为 1 MiB 以内的文本');
  if (!sample.trim()) fail('请输入试配样本');
  const parse = (text: string, line?: number): unknown => {
    try {
      return JSON.parse(text);
    } catch {
      return fail(line ? '第 ' + line + ' 行不是完整的 JSON' : '请检查 JSON 格式和括号是否完整');
    }
  };
  const lines: number[] = [];
  let rows: Row[] = [];
  let base: unknown;
  if (rule.format === 'json') {
    base = parse(sample);
    rows = snapshotRows(rule, base);
  } else {
    for (const [index, line] of sample.split('\n').entries()) {
      if (!line.trim()) continue;
      const row = parse(line, index + 1);
      if (!isRow(row)) return fail('第 ' + (index + 1) + ' 行需要 JSON 对象');
      rows.push(row);
      lines.push(index + 1);
      if (rows.length > 1000) break;
    }
    base = rows[0];
  }
  if (rows.length > 1000) fail('试配最多支持 1,000 条记录');
  return { rows, base, lines };
}

/** Isolated per sample. Built-in filters can only narrow successful turns. */
function previewMatcher(rule: SessionRule, filename: string, base: unknown): (row: Row) => Candidate {
  if (rule.preset === 'custom') return row => matchCustom(rule, row, base);
  const codex = createCodexSessionParser();
  let claude: ReturnType<typeof parseClaudeDesktopTranscriptLine> | undefined;
  let qoder: ReturnType<typeof parseQoderSessionLine> | undefined;
  return row => {
    if (rule.preset === 'claude-desktop') {
      claude = parseClaudeDesktopTranscriptLine(row, claude?.sessionId, claude?.taskSummary,
        claude?.event ? '' : claude?.answerSource, claude?.desktopTranscript, claude?.cwd);
      if (row.isSidechain === true) return { skip: '旁支记录' };
      if (!claude.desktopTranscript) return { skip: '缺少 Desktop 主会话标记' };
    } else if (rule.preset === 'qoder-cli') {
      qoder = parseQoderSessionLine(row, '/' + filename, qoder?.sessionId, qoder?.taskSummary,
        qoder?.client, qoder?.answerSource, qoder?.turnId, qoder?.cwd);
      if (qoder.client === 'qoder-quest') return { skip: 'Quest 需要日志确认' };
      if (qoder.client !== 'qoder-cli') return { skip: '缺少 CLI 主会话标记' };
    }
    const result = claude ?? qoder ?? codex(row);
    if ('isSubagent' in result) {
      if (result.isSubagent) return { skip: '子代理记录' };
      if (!result.sessionId) return { skip: '缺少可确认的主线程' };
      if (row.type === 'session_meta') return { skip: '已识别会话' };
      if (row.type !== 'event_msg') return { skip: '不是事件记录' };
      if (!result.event) {
        const kind = recordValue(row.payload).type;
        if (kind === 'task_started' || kind === 'turn_started') return { skip: '回合已开始' };
        if (kind === 'agent_message') return { skip: '中间消息，等待回合结束' };
        return { skip: '尚无可确认归属的终态' };
      }
    }
    if (!result.event) return { skip: '等待有稳定标识和可见回答的助手终态' };
    if (result.event.status === 'interrupted') return { other: '中断，不计成功' };
    if (result.event.status !== 'completed') return { other: '包含错误，不计成功' };
    const skip = completionSkip(rule, row);
    if (skip) return { skip };
    return { session: result.sessionId, turn: stableId(result.event.metadata.turn_id), answer: result.answerSource };
  };
}

export function previewRule(rule: SessionRule, filename: string, sample: string): { results: PreviewResult[] } {
  if (!matchesFile(rule, filename)) fail('样本文件名与文件匹配规则不符，请填写目录内的相对文件名');
  const { rows, base, lines } = sampleRecords(rule, sample);
  const match = previewMatcher(rule, filename, base);
  const seen = new Set<string>();
  const results = rows.map((row, index): PreviewResult => {
    const line = lines[index] ?? index + 1;
    let candidate: Candidate;
    try {
      candidate = match(row);
    } catch {
      return fail('第 ' + line + ' 条记录的结构无效或嵌套过深');
    }
    const { session, turn, answer, skip, other } = candidate;
    if (skip) return { line, skip };
    if (other) return { line, other };
    if (!session || !turn) return { line, skip: '缺少稳定的会话或回合 ID' };
    if (session.length > 512 || turn.length > 512) return { line, skip: '会话或回合 ID 超过 512 字' };
    const key = rule.preset === 'claude-desktop' ? turn : JSON.stringify([session, turn]);
    if (seen.has(key)) return { line, skip: '重复终态，已合并' };
    seen.add(key);
    return { line, hit: '会话 ' + session.slice(0, 48) + ' · 回合 ' + turn.slice(0, 48) + ' · ' + (answer?.trim() ? '有回答' : '无回答') };
  });
  return { results };
}
