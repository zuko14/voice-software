import type { FastifyInstance } from 'fastify';
import { TemplateList } from '../../contracts/api.ts';
import { templates } from '../../agents/templates/index.ts';
import { route } from '../route.ts';

// The list only: the spec, facts and goldens of a template are not for the client to read, they are copied into a new agent (P1-04).
export function templateRoutes(app: FastifyInstance): void {
  route(app, { method: 'GET', url: '/api/v1/templates', auth: 'viewer', reply: TemplateList, handler: async () => ({
    items: templates.map(({ key, industry, name, description, direction }) => ({ key, industry, name, description, direction })),
  }) });
}
