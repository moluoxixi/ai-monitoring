import { Body, Controller, Delete, Get, HttpCode, Param, Post, Put, Query } from '@nestjs/common';
import { ChannelsService } from './channels.service';
import { BindChannelDto } from './dto/bind-channel.dto';

@Controller('api/channels')
export class ChannelsController {
  constructor(private readonly channels: ChannelsService) {}

  @Get()
  getChannels(@Query('force') force?: string) {
    return this.channels.status(force === 'true');
  }

  @Post(':channel/binding/start')
  async startBinding(@Param('channel') channel: string, @Query('sessionId') sessionId?: string) {
    return this.channels.startBinding(channel, sessionId);
  }

  @Post(':channel/binding/wait')
  async waitBinding(@Param('channel') channel: string, @Query('sessionId') sessionId?: string) {
    return this.channels.waitBinding(channel, sessionId);
  }

  @Put(':channel/binding')
  async bindCredential(@Param('channel') channel: string, @Body() body: BindChannelDto) {
    return this.channels.bindCredential(channel, body.values || body.credential || '');
  }

  @Delete(':channel/binding/session')
  @HttpCode(200)
  async cancelBinding(@Param('channel') channel: string, @Query('sessionId') sessionId?: string) {
    await this.channels.cancelBinding(channel, sessionId);
    return { ok: true, channel };
  }

  @Delete(':channel/binding')
  @HttpCode(200)
  async unbind(@Param('channel') channel: string) {
    return { ok: true, channel, removed: await this.channels.unbind(channel) };
  }
}
