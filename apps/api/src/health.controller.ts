import { Controller, Get } from '@nestjs/common';

@Controller('health')
export class HealthController {
  @Get()
  check() {
    return {
      status: 'ok',
      service: 'doc2u-api',
      timestamp: new Date().toISOString(),
    };
  }
}
