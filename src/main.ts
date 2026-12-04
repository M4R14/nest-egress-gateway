import { NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { AppModule } from './app.module';
import { configureApp } from './app.setup';

async function bootstrap() {
  const app = await NestFactory.create<NestExpressApplication>(
    AppModule.forRoot({ configPath: process.env.EGRESS_CONFIG ?? 'config/providers.yaml' }),
    // Bodies must reach the provider as raw bytes, so nothing may parse them.
    { bodyParser: false },
  );
  configureApp(app);
  app.enableShutdownHooks();
  await app.listen(Number(process.env.PORT ?? 4100));
}

void bootstrap();
