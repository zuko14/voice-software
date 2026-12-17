import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import {
  CampaignAction,
  CampaignCreated,
  CampaignDetail,
  CampaignPage,
  CampaignPreview,
  CampaignRow,
  CampaignSave,
  CampaignUpdated,
} from '../../contracts/api.ts';
import { Id, PageQuery } from '../../contracts/common.ts';
import {
  actCampaign,
  createCampaign,
  getCampaign,
  listCampaigns,
  preview,
  updateCampaign,
} from '../../dialer/campaigns.ts';
import { route } from '../route.ts';

const Params = z.object({ id: Id });

export function campaignRoutes(app: FastifyInstance): void {
  // Uses deps.db after RBAC/feature check because campaigns estimate reads telephony_accounts.refill_per_sec (admin-only under RLS).
  route(app, {
    method: 'GET',
    url: '/api/v1/campaigns',
    auth: 'viewer',
    query: PageQuery,
    reply: CampaignPage,
    slow: true,
    handler: (c) => listCampaigns(c.deps.db, c.tenantId, c.query, c.deps.now()),
  });

  route(app, {
    method: 'POST',
    url: '/api/v1/campaigns',
    auth: 'supervisor',
    feature: 'campaigns',
    idempotent: true,
    body: CampaignSave,
    reply: CampaignCreated,
    slow: true,
    handler: (c) => createCampaign(c.deps.db, c.tenantId, c.body, c.userId, c.deps.now()),
  });

  route(app, {
    method: 'POST',
    url: '/api/v1/campaigns/preview',
    auth: 'supervisor',
    feature: 'campaigns',
    body: CampaignSave,
    reply: CampaignPreview,
    slow: true,
    handler: (c) => preview(c.deps.db, c.tenantId, c.body, c.deps.now()),
  });

  route(app, {
    method: 'GET',
    url: '/api/v1/campaigns/:id',
    auth: 'viewer',
    params: Params,
    reply: CampaignDetail,
    slow: true,
    handler: (c) => getCampaign(c.deps.db, c.tenantId, c.params.id, c.deps.now()),
  });

  route(app, {
    method: 'PATCH',
    url: '/api/v1/campaigns/:id',
    auth: 'supervisor',
    feature: 'campaigns',
    params: Params,
    body: CampaignSave,
    reply: CampaignUpdated,
    slow: true,
    handler: (c) => updateCampaign(c.deps.db, c.tenantId, c.params.id, c.body, c.userId, c.deps.now()),
  });

  route(app, {
    method: 'POST',
    url: '/api/v1/campaigns/:id/action',
    auth: 'supervisor',
    feature: 'campaigns',
    params: Params,
    body: CampaignAction,
    reply: CampaignRow,
    slow: true,
    handler: (c) => actCampaign(c.deps.db, c.tenantId, c.params.id, c.body.action, c.userId, c.deps.now()),
  });
}
