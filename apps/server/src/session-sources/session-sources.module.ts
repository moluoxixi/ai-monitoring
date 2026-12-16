import { Global, Module } from '@nestjs/common';
import { SessionSourcesService } from './session-sources.service';

// One registry for the extension catalog, preferences, storage and all file readers.
@Global()
@Module({
  providers: [SessionSourcesService],
  exports: [SessionSourcesService],
})
export class SessionSourcesModule {}
