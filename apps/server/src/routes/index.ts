import type { FastifyInstance } from 'fastify';
import type { AppContext } from '../context.js';
import { registerHealthRoutes } from './health.js';
import { registerAuthRoutes } from './auth.js';
import { registerProjectRoutes } from './projects.js';
import { registerGraphRoutes } from './graph.js';
import { registerFileRoutes } from './files.js';
import { registerVersionRoutes } from './versions.js';
import { registerJobRoutes } from './jobs.js';
import { registerModelSettingsRoutes } from './model-settings.js';
import { registerAdminRoutes } from './admin.js';

export function registerRoutes(app: FastifyInstance, ctx: AppContext): void {
  registerHealthRoutes(app, ctx);
  registerAuthRoutes(app, ctx);
  registerProjectRoutes(app, ctx);
  registerGraphRoutes(app, ctx);
  registerFileRoutes(app, ctx);
  registerVersionRoutes(app, ctx);
  registerJobRoutes(app, ctx);
  registerAdminRoutes(app, ctx);
  registerModelSettingsRoutes(app, ctx);
}
