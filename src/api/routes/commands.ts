import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { CallCommand, CallCommandList, CallCommandReply } from '../../contracts/api.ts';
import { Id } from '../../contracts/common.ts';
import { AppError } from '../../lib/errors.ts';
import { route } from '../route.ts';

const TERMINAL_STATUSES = new Set(['completed', 'failed', 'busy', 'no_answer', 'canceled']);

function commandArgs(body: z.infer<typeof CallCommand>): Record<string, unknown> {
  switch (body.command) {
    case 'transfer':
      return body.to ? { to: body.to } : {};
    case 'whisper':
      return { text: body.text };
    case 'say_line':
      return { line: body.line };
    case 'hangup':
    case 'monitor_start':
    case 'monitor_stop':
      return {};
  }
}

export function commandRoutes(app: FastifyInstance): void {
  route(app, {
    method: 'POST',
    url: '/api/v1/calls/:id/commands',
    auth: 'supervisor',
    params: z.object({ id: Id }),
    body: CallCommand,
    reply: CallCommandReply,
    handler: async (c) => {
      if (c.body.command === 'transfer') {
        await c.db.query(`select pg_advisory_xact_lock(hashtext($1))`, [`call_transfer:${c.params.id}`]);
      }

      const [call] = await c.db.query<{ id: string; status: string }>(
        `select id, status from public.calls where tenant_id = $1 and id = $2`,
        [c.tenantId, c.params.id],
      );
      if (!call) throw new AppError('not_found', 'Call not found');

      let immediateResult: string | null = null;
      if (TERMINAL_STATUSES.has(call.status)) {
        immediateResult = 'call_ended';
      } else if (c.body.command === 'transfer') {
        if (call.status === 'transferring') {
          immediateResult = 'already_transferring';
        } else {
          const [existing] = await c.db.query<{ id: string }>(
            `select id::text as id from public.call_commands
             where tenant_id = $1 and call_id = $2 and command = 'transfer'
               and (handled_at is null or result = 'ok')
             limit 1`,
            [c.tenantId, call.id],
          );
          if (existing) immediateResult = 'already_transferring';
        }
      }

      const args = commandArgs(c.body);
      const handledAt = immediateResult ? c.deps.now() : null;
      const [inserted] = await c.db.query<{ id: string }>(
        `insert into public.call_commands (tenant_id, call_id, command, args, issued_by, handled_at, result)
         values ($1, $2, $3, $4::jsonb, $5, $6, $7)
         returning id::text as id`,
        [c.tenantId, call.id, c.body.command, JSON.stringify(args), c.userId, handledAt, immediateResult],
      );

      await c.audit(`call.command.${c.body.command}`, `calls:${call.id}`, {
        command_id: inserted?.id ?? null,
        command: c.body.command,
        ...args,
        ...(immediateResult && { result: immediateResult }),
      });

      return {
        ok: true as const,
        id: inserted?.id ?? '',
        handled_at: handledAt ? handledAt.toISOString() : null,
        result: immediateResult,
      };
    },
  });

  route(app, {
    method: 'GET',
    url: '/api/v1/calls/:id/commands',
    auth: 'supervisor',
    params: z.object({ id: Id }),
    reply: CallCommandList,
    handler: async (c) => {
      const [call] = await c.db.query<{ id: string }>(
        `select id from public.calls where tenant_id = $1 and id = $2`,
        [c.tenantId, c.params.id],
      );
      if (!call) throw new AppError('not_found', 'Call not found');

      const rows = await c.db.query<{
        id: string;
        command: string;
        args: Record<string, unknown> | null;
        handled_at: Date | null;
        result: string | null;
        created_at: Date;
      }>(
        `select id::text as id, command, args, handled_at, result, created_at
         from public.call_commands
         where tenant_id = $1 and call_id = $2
         order by id desc
         limit 25`,
        [c.tenantId, c.params.id],
      );

      return {
        items: rows.map((r) => ({
          id: r.id,
          command: r.command,
          args: r.args ?? {},
          handled_at: r.handled_at ? r.handled_at.toISOString() : null,
          result: r.result,
          created_at: r.created_at.toISOString(),
        })),
      };
    },
  });
}
