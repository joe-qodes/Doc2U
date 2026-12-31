import { DevicesController } from './devices.controller';
import { Module } from '@nestjs/common';
import { IdentityController } from './identity.controller';

@Module({ controllers: [IdentityController, DevicesController] })
export class IdentityModule {}
