import { BadRequestException, Controller, Get, Header, Param, Query, UseGuards } from '@nestjs/common';
import { SessionSourceAccess } from '../session-sources/session-sources.controller';
import { validId } from './codex-history-file';
import { SessionsService } from './sessions.service';

function pagination(query: Record<string, unknown>) {
  const { limit = '30', offset = '0' } = query;
  if (typeof limit !== 'string' || !/^\d+$/.test(limit) || Number(limit) < 1 || Number(limit) > 100
    || typeof offset !== 'string' || !/^\d+$/.test(offset) || !Number.isSafeInteger(Number(offset))) {
    throw new BadRequestException('每页限 1 至 100 条，偏移量须为非负整数');
  }
  return { limit: Number(limit), offset: Number(offset) };
}

@UseGuards(SessionSourceAccess)
@Controller('api/sessions/codex')
export class SessionsController {
  constructor(private readonly sessions: SessionsService) {}

  @Get()
  @Header('Cache-Control', 'no-store')
  list(@Query() query: Record<string, unknown>) {
    const { q = '' } = query;
    if (typeof q !== 'string' || q.length > 200 || Object.keys(query).some(k => !['q', 'limit', 'offset'].includes(k))) {
      throw new BadRequestException('请提供有效查询参数，搜索词限 200 字');
    }
    return this.sessions.list(pagination(query), q);
  }

  @Get(':threadId')
  @Header('Cache-Control', 'no-store')
  detail(@Param('threadId') threadId: string, @Query() query: Record<string, unknown>) {
    if (!validId(threadId) || Object.keys(query).some(k => !['limit', 'offset'].includes(k))) {
      throw new BadRequestException('请提供有效的会话标识和分页参数');
    }
    return this.sessions.detail(threadId, pagination(query));
  }
}
