import {
  BadRequestException, Body, CanActivate, Controller, Delete, ExecutionContext, ForbiddenException, Get, Header,
  Injectable, Param, ParseIntPipe, Post, Put, Query, Req, UseGuards,
} from '@nestjs/common';
import type { Request } from 'express';
import { isLoopbackAddress } from '../auth/auth.guard';
import { AppConfigService } from '../config/app-config.service';
import { recordValue } from '../utils/event-record';
import { CustomSessionWatcherService } from './custom-session-watcher.service';
import { pickDirectory } from './directory-picker';
import { parseRule, previewRule } from './session-rule';
import { SessionSourcesService } from './session-sources.service';

@Injectable()
export class SessionSourceAccess implements CanActivate {
  constructor(private readonly config: AppConfigService) {}

  canActivate(context: ExecutionContext): boolean {
    // The global auth guard has already validated the configured token or dashboard cookie.
    if (this.config.ingestToken) return true;
    const request = context.switchToHttp().getRequest<Request>();
    if (!isLoopbackAddress(request.socket.remoteAddress)) return false;
    const { origin, host } = request.headers;
    return !!host && /^(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?$/i.test(host)
      && (!origin || origin === 'http://' + host || origin === 'https://' + host);
  }
}

@UseGuards(SessionSourceAccess)
@Controller('api/session-sources')
export class SessionSourcesController {
  constructor(
    private readonly sources: SessionSourcesService,
    private readonly config: AppConfigService,
    private readonly watcher: CustomSessionWatcherService,
  ) {}

  @Get()
  @Header('Cache-Control', 'no-store')
  list() {
    return this.sources.catalog();
  }

  @Put()
  async save(@Body() body: unknown) {
    const { id } = recordValue(body);
    const catalog = this.sources.save(body);
    const saved = id === undefined ? catalog.sources.at(-1) : catalog.sources.find(source => source.id === id);
    if (saved?.enabled && saved.rule.preset === 'custom') {
      await this.watcher.readyFor(saved.id);
      return this.sources.catalog();
    }
    return catalog;
  }

  @Delete(':id')
  remove(@Param('id') id: string, @Query('revision', ParseIntPipe) revision: number) {
    return this.sources.remove(id, revision);
  }

  @Post('preview')
  @Header('Cache-Control', 'no-store')
  preview(@Body() body: unknown) {
    const { rule, filename, sample } = recordValue(body);
    if (typeof filename !== 'string' || typeof sample !== 'string') throw new BadRequestException('请提供样本相对路径和内容');
    return previewRule(parseRule(rule), filename, sample);
  }

  @Post('pick-directory')
  async pick(@Req() request: Request) {
    const host = '127.0.0.1:' + this.config.port;
    if (!isLoopbackAddress(request.socket.remoteAddress) || request.headers.host !== host
      || request.headers.origin !== 'http://' + host) {
      throw new ForbiddenException('请在本机桌面应用中选择目录');
    }
    const path = await pickDirectory();
    return { root: path === null ? null : this.sources.grant(path) };
  }
}
