import { Global, MiddlewareConsumer, Module, NestModule } from '@nestjs/common';
import { TenantContextMiddleware } from './tenant-context.middleware';
import { TenantContextService } from './tenant-context.service';

@Global()
@Module({
  providers: [TenantContextService, TenantContextMiddleware],
  exports: [TenantContextService, TenantContextMiddleware],
})
export class TenantContextModule implements NestModule {
  configure(consumer: MiddlewareConsumer) {
    // Named wildcard syntax is required by path-to-regexp v8/Nest 11.
    // Braces preserve matching of both the API root and all nested routes.
    consumer.apply(TenantContextMiddleware).forRoutes('{*splat}');
  }
}
