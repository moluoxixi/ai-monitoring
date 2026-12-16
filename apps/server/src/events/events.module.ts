import { Module } from '@nestjs/common';
import { ChannelsModule } from '../channels/channels.module';
import { DatabaseModule } from '../database/database.module';
import { ExtensionsModule } from '../extensions/extensions.module';
import { CustomSessionWatcherService } from '../session-sources/custom-session-watcher.service';
import { SessionSourcesController } from '../session-sources/session-sources.controller';
import { EventsController } from './events.controller';
import { CodexSessionWatcherService } from './codex-session-watcher.service';
import { EventIngestionService } from './event-ingestion.service';
import { ClaudeDesktopTranscriptWatcherService } from './claude-desktop-audit-watcher.service';
import { HermesDesktopStateWatcherService } from './hermes-desktop-state-watcher.service';
import { QoderSessionWatcherService } from './qoder-session-watcher.service';

@Module({
  imports: [DatabaseModule, ChannelsModule, ExtensionsModule],
  controllers: [EventsController, SessionSourcesController],
  providers: [
    CodexSessionWatcherService,
    ClaudeDesktopTranscriptWatcherService,
    HermesDesktopStateWatcherService,
    QoderSessionWatcherService,
    CustomSessionWatcherService,
    EventIngestionService,
  ],
})
export class EventsModule {}
