import { Module } from '@nestjs/common';
import { ScheduleModule } from '@nestjs/schedule';
import { AuthModule } from './auth/auth.module';
import { ChannelsModule } from './channels/channels.module';
import { ConfigModule } from './config/config.module';
import { DashboardModule } from './dashboard/dashboard.module';
import { DatabaseModule } from './database/database.module';
import { DeliveriesModule } from './deliveries/deliveries.module';
import { EventsModule } from './events/events.module';
import { ExtensionsController } from './extensions/extensions.controller';
import { ExtensionsModule } from './extensions/extensions.module';
import { SessionSourcesModule } from './session-sources/session-sources.module';
import { SessionsModule } from './sessions/sessions.module';
import { SettingsModule } from './settings/settings.module';
import { RepliesModule } from './replies/replies.module';

@Module({
  imports: [
    ConfigModule,
    SessionSourcesModule,
    SettingsModule,
    AuthModule,
    ScheduleModule.forRoot(),
    ExtensionsModule,
    DatabaseModule,
    ChannelsModule,
    EventsModule,
    SessionsModule,
    DeliveriesModule,
    RepliesModule,
    DashboardModule,
  ],
  controllers: [ExtensionsController],
})
export class AppModule {}
