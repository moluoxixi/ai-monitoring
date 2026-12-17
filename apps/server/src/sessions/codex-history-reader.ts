import type { FileHandle } from 'node:fs/promises';
import { pipeline } from 'node:stream/promises';
import { constants, createZstdDecompress } from 'node:zlib';

const CHUNK = 256 * 1024;
const MAX_LINE = 8 * 1024 * 1024;
const MAX_EXPANDED = 1024 * 1024 * 1024;

export const compressedHistory = (path: string) => path.endsWith('.jsonl.zst');

// Only deterministic failures are cached. A changed file gets another attempt.
export class InvalidCompressedHistory extends Error {}

export async function readRange(handle: FileHandle, start: number, length: number): Promise<Buffer> {
  const bytes = Buffer.allocUnsafe(length);
  let filled = 0;
  while (filled < length) {
    const { bytesRead } = await handle.read(bytes, filled, length - filled, start + filled);
    if (!bytesRead) throw new Error('会话文件已更改');
    filled += bytesRead;
  }
  return bytes;
}

async function decompress(
  input: AsyncIterable<Buffer>, size: number, current: () => boolean, consume: (bytes: Buffer) => void,
) {
  if (typeof createZstdDecompress !== 'function') {
    throw new InvalidCompressedHistory('当前 Node.js 不支持 Zstandard，已跳过压缩会话');
  }
  const decoder = createZstdDecompress({
    chunkSize: CHUNK, params: { [constants.ZSTD_d_windowLogMax]: 26 },
  });
  let expanded = 0;
  try {
    await pipeline(input, decoder, async output => {
      for await (const bytes of output) {
        if (!current()) throw new Error('会话来源已更改');
        expanded += bytes.length;
        if (expanded > MAX_EXPANDED) throw new InvalidCompressedHistory('已跳过解压后超过 1 GiB 的会话文件');
        consume(bytes);
      }
    });
    // Node may stop at a valid frame and silently ignore an invalid tail.
    if (decoder.bytesWritten !== size) throw new InvalidCompressedHistory('部分压缩会话文件不完整或已损坏');
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'Z_BUF_ERROR' || code?.startsWith('ZSTD_error_')) {
      throw new InvalidCompressedHistory('部分压缩会话文件损坏或超出解压限制');
    }
    throw error;
  }
}

// Positions always refer to decoded bytes. Only plain JSONL can resume a
// physical read at a previous cursor. Zstandard frames may split a UTF-8 row.
export async function readHistoryLines(
  handle: FileHandle, size: number, compressed: boolean, current: () => boolean,
  visit: (bytes: Buffer, offset: number) => boolean, resume?: { offset: number; size: number },
) {
  const parts: Buffer[] = [];
  let offset = resume?.offset ?? 0;
  // Skip the already observed prefix of an unfinished oversized line.
  let position = resume && resume.size - offset > MAX_LINE ? resume.size : offset;
  let oversized = false;
  async function* chunks() {
    for (let start = position; start < size; start += CHUNK) {
      if (!current()) throw new Error('会话来源已更改');
      yield await readRange(handle, start, Math.min(CHUNK, size - start));
    }
  }
  function consume(bytes: Buffer) {
    let start = 0;
    for (let end = bytes.indexOf(10); end !== -1; end = bytes.indexOf(10, start)) {
      const tail = bytes.subarray(start, end);
      if (position + end - offset > MAX_LINE) oversized = true;
      else if (parts.length || tail.length) visit(parts.length ? Buffer.concat([...parts, tail]) : tail, offset);
      parts.length = 0;
      start = end + 1;
      offset = position + start;
    }
    position += bytes.length;
    if (position - offset > MAX_LINE) {
      oversized = true;
      parts.length = 0;
    } else if (start < bytes.length) parts.push(bytes.subarray(start));
  }
  if (compressed) await decompress(chunks(), size, current, consume);
  else for await (const bytes of chunks()) consume(bytes);
  // Archived rollouts may lack a final LF. Preserve incomplete rows for append.
  if (parts.length && visit(Buffer.concat(parts), offset)) offset = position;
  return { offset, oversized };
}
