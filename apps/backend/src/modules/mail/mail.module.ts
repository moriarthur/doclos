import { Module } from '@nestjs/common';
import { MailService } from './mail.service';

// Standalone mail module — exported so the auth module can inject MailService.
@Module({
  providers: [MailService],
  exports: [MailService],
})
export class MailModule {}
