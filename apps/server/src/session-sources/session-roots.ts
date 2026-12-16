import { BadRequestException } from '@nestjs/common';
import { createHash } from 'node:crypto';
import { lstatSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, parse, relative, resolve, sep } from 'node:path';
import type { SessionRoot, SessionRule } from './session-source.types';

export function approvedRoot(input: unknown): SessionRoot {
  if (typeof input !== 'string' || input !== input.trim() || /[\x00-\x1f*?]/.test(input)) {
    throw new BadRequestException('请使用有效的本机会话目录');
  }
  const path = input.startsWith('~/') ? resolve(homedir(), input.slice(2)) : input;
  if (!isAbsolute(path)) throw new BadRequestException('请提供绝对目录');
  let canonical: string;
  try {
    if (!lstatSync(path).isDirectory()) throw new Error();
    canonical = realpathSync.native(path);
  } catch {
    throw new BadRequestException('所选目录不可用，请检查目录及权限');
  }
  if (canonical === parse(canonical).root || canonical === homedir() || canonical !== canonical.trim()) {
    throw new BadRequestException('请选择专门存放会话的子目录');
  }
  return { id: createHash('sha256').update(canonical).digest('hex'), path: canonical };
}

function contains(parent: string, child: string): boolean {
  const path = relative(parent, child);
  return !isAbsolute(path) && path !== '..' && !path.startsWith('..' + sep);
}

// The grammar allows an optional recursive prefix and at most one wildcard in the basename.
// Conservatively reserve potentially overlapping names when both patterns have a wildcard.
export function overlaps(a: SessionRule, b: SessionRule): boolean {
  if (a.format !== b.format) return false;
  const normalize = (path: string) => process.platform === 'linux' ? path : path.toLowerCase();
  const left = normalize(a.root), right = normalize(b.root);
  if (left !== right && !(a.pattern.startsWith('**/') && contains(left, right))
    && !(b.pattern.startsWith('**/') && contains(right, left))) return false;
  const first = normalize(a.pattern.replace(/^\*\*\//, ''));
  const second = normalize(b.pattern.replace(/^\*\*\//, ''));
  const [startA = '', endA] = first.split('*');
  const [startB = '', endB] = second.split('*');
  if (endA === undefined && endB === undefined) return first === second;
  if (!endA) return first.startsWith(startB) && first.endsWith(endB!);
  if (!endB) return second.startsWith(startA) && second.endsWith(endA);
  return (startA.startsWith(startB) || startB.startsWith(startA)) && (endA.endsWith(endB) || endB.endsWith(endA));
}
