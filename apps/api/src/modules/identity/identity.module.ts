import { DevicesController } from './devices.controller';
import { MfaController } from './mfa.controller';
import { Module } from '@nestjs/common';
import { IdentityController } from './identity.controller';

@Module({ controllers: [IdentityController, DevicesController, MfaController] })
export class IdentityModule {}
