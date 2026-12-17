import { Body, Controller, Get, Post, Put } from '@nestjs/common';
import { ChannelsService } from '../channels/channels.service';
import { DatabaseService } from '../database/database.service';
import { UserSettingsService } from '../settings/user-settings.service';
import { UpdateVisibleExtensionsDto } from '../settings/dto/update-visible-extensions.dto';
import type { ExtensionDefinition } from './extension.types';
import { PlatformScannerService } from './platform-scanner.service';
import { ExtensionsService } from './extensions.service';

@Controller('api/extensions')
export class ExtensionsController {
  constructor(
    private readonly extensions: ExtensionsService,
    private readonly channels: ChannelsService,
    private readonly database: DatabaseService,
    private readonly scanner: PlatformScannerService,
    private readonly settings: UserSettingsService,
  ) {}

  @Get()
  async list() {
    const channelData = await this.channels.snapshot();
    const snapshot = this.scanner.snapshot();
    const settings = this.settings.snapshot();
    const counts = this.database.countEventsByClient();
    const configurableExtensions = this.extensions.configurableKeys(snapshot, settings, counts);
    const visibleExtensions = this.extensions.effectiveVisibleKeys(snapshot, settings, configurableExtensions);
    return {
      channels: channelData,
      sessionSources: this.extensions.sessionSources(),
      extensions: this.extensions.cards(snapshot.platforms).map((definition) => ({
        ...this.card(definition, settings.monitorVerification[definition.key]),
        event_count: counts.get(definition.key) ?? 0,
      })),
      visibleEventCount: visibleExtensions.reduce((total, key) => total + (counts.get(key) ?? 0), 0),
      otherEventCount: counts.get('other') ?? 0,
      configurableExtensions,
      visibleExtensions,
      scanScope: snapshot.scanScope,
      scanStatus: snapshot.scanStatus,
      scannedAt: snapshot.scannedAt,
      device: snapshot.device,
    };
  }

  @Post('scan')
  async scan() {
    await this.scanner.scan();
    return this.list();
  }

  @Put('preferences')
  savePreferences(@Body() body: UpdateVisibleExtensionsDto) {
    const configurableExtensions = this.extensions.configurableKeys(
      this.scanner.snapshot(), this.settings.snapshot(), this.database.countEventsByClient(),
    );
    const visibleExtensions = this.settings.updateVisibleExtensions(body.visibleExtensions, configurableExtensions);
    return { visibleExtensions };
  }

  private card(definition: ExtensionDefinition & {
    detected: boolean;
    cliAvailable: boolean;
    running: boolean;
    monitorConfigured: boolean;
    detectionSignals: string[];
  }, verification?: {
    monitorVerified: true;
    lastVerifiedAt: string;
    verificationSource: string;
  }) {
    return {
      key: definition.key,
      product: definition.product,
      runtime: definition.runtime,
      label: definition.label,
      adapter: definition.adapter,
      detected: definition.detected,
      cliAvailable: definition.cliAvailable,
      running: definition.running,
      monitorConfigured: definition.monitorConfigured,
      monitorVerified: verification?.monitorVerified === true,
      lastVerifiedAt: verification?.lastVerifiedAt || null,
      verificationSource: verification?.verificationSource || null,
      detectionSignals: definition.detectionSignals,
    };
  }

}
