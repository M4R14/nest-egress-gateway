import type { NestExpressApplication } from '@nestjs/platform-express';

/** Shared by main.ts and the e2e tests so both run the same app. */
export function configureApp(app: NestExpressApplication): void {
  app.disable('x-powered-by');
}
