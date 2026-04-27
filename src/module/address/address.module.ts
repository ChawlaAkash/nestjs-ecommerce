import { Module } from '@nestjs/common';
import { AddressService } from './address.service';
import { AddressController } from './address.controller';
import { OpenCageModule } from '../../common/config/opencage/opencage.module';

@Module({
  imports: [OpenCageModule],
  controllers: [AddressController],
  providers: [AddressService],
})
export class AddressModule {}
