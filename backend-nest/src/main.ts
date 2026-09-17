import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import { ValidationPipe } from '@nestjs/common';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import type { NextFunction, Request, Response } from 'express';
import express from 'express';
import { existsSync } from 'node:fs';
import { join } from 'node:path';

import { AppModule } from './app.module';
import { loadConfig } from './config/configuration';

async function bootstrap() {
  const config = loadConfig();
  const app = await NestFactory.create(AppModule);

  // Videos are large; the default body limit is not meant for them.
  app.use(express.json({ limit: '50mb' }));
  app.use(express.urlencoded({ limit: '50mb', extended: true }));

  // Only needed when the frontend runs on the Vite dev server. In the container
  // it is served from this same origin, so nothing cross-origin happens.
  app.enableCors({
    origin: ['http://localhost:5173', 'http://127.0.0.1:5173'],
    credentials: true,
  });

  app.useGlobalPipes(
    new ValidationPipe({
      transform: true,
      whitelist: true,
      forbidNonWhitelisted: false, // multipart carries fields we do not model
    }),
  );

  const document = SwaggerModule.createDocument(
    app,
    new DocumentBuilder()
      .setTitle('AI Video Dubbing API')
      .setDescription(
        'Upload a multi-speaker video and get it back re-voiced in Hindi or ' +
          'English, with the original speech removed and each speaker given a ' +
          'distinct voice. See API.md for the full walkthrough.',
      )
      .setVersion('1.0')
      .build(),
  );
  SwaggerModule.setup('api/docs', app, document, {
    swaggerOptions: { persistAuthorization: true },
  });

  // Serve the built frontend from the same origin, so video range requests and
  // the event stream need no CORS handling at all.
  if (existsSync(config.frontendDir)) {
    app.use('/assets', express.static(join(config.frontendDir, 'assets')));
    app.use((req: Request, res: Response, next: NextFunction) => {
      // An unmatched /api path is a genuine 404, not a page - returning the SPA
      // there would hand callers HTML where they expect JSON.
      if (req.path.startsWith('/api')) return next();
      const candidate = join(config.frontendDir, req.path);
      if (req.path !== '/' && existsSync(candidate)) {
        return res.sendFile(candidate);
      }
      return res.sendFile(join(config.frontendDir, 'index.html'));
    });
  }

  await app.listen(config.port, '0.0.0.0');
  // eslint-disable-next-line no-console
  console.log(`listening on :${config.port}  (docs at /api/docs)`);
}

void bootstrap();
