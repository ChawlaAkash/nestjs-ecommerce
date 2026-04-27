import { Module } from '@nestjs/common';
import { OpenCageService } from './opencage.service';

@Module({
  providers: [OpenCageService],
  exports: [OpenCageService],
})
export class OpenCageModule {}
