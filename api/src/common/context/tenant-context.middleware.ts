import { Injectable, NestMiddleware } from '@nestjs/common';
import { FastifyReply, FastifyRequest } from 'fastify';
import { RequestTenantContext } from './tenant-context.interface';
import { TenantContextService } from './tenant-context.service';

@Injectable()
export class TenantContextMiddleware implements NestMiddleware {
  constructor(private readonly tenantContext: TenantContextService) {}

  use(_req: FastifyRequest, _res: FastifyReply, next: () => void) {
    const initialContext: RequestTenantContext = {
      isSuperAdmin: false,
    };

    this.tenantContext.run(initialContext, () => {
      next();
    });
  }
}
