import { NestFactory } from '@nestjs/core';
import { AppModule } from '../src/app.module';
import { PrismaSeedService } from '../src/prisma/prisma-seed.service';

async function main() {
  const app = await NestFactory.createApplicationContext(AppModule, {
    logger: ['log', 'warn', 'error'],
  });

  try {
    const seedService = app.get(PrismaSeedService);
    await seedService.runCanonicalSeed();
  } finally {
    await app.close();
  }
}

main().catch((err) => {
  console.error('Canonical seed failed:', err);
  process.exit(1);
});
