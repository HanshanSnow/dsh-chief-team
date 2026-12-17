import { createGateway } from './gateway.mjs';
import { LlmAdapter, createUserMessage } from '@deepseek-ai/dsh-llm';
import { defineDomain, domainTable } from '@deepseek-ai/dsh-storage-domain';
import { z } from 'zod';
import { start } from './runtime.mjs';
import { handler } from './http.mjs';
export const name = 'chief-team';
export const inject = [
  'llm',
  'systemPrompt',
  'agents',
  'subagents',
  'tools',
  'workingDirectory',
  'sessionQuery',
  'storageDomain',
  'webServer',
  'connection',
];
const row = z
  .object({
    provider: z.string(),
    model: z.string(),
    calls: z.number(),
    retries: z.number(),
    partial: z.boolean(),
  })
  .passthrough();
const work = z
  .object({
    id: z.string(),
    name: z.string(),
    provider: z.string(),
    model: z.string(),
    task: z.string(),
    revision: z.number(),
    status: z.string(),
    usage: z.array(row),
  })
  .passthrough();
const spec = defineDomain({
  name: 'chief_team',
  version: 1,
  tables: {
    settings: domainTable(z.object({ revision: z.number().int(), teams: z.array(z.json()) })),
    records: domainTable(
      z.object({
        parent: z.string(),
        team: z.string(),
        revision: z.number().int(),
        workers: z.array(work),
        usage: z.array(row),
        changes: z.array(z.json()),
        // Additive, backwards-readable v1 record, no destructive on-disk migration.
        board: z.json().optional(),
      }),
    ),
  },
});
export async function apply(ctx) {
  const domain = await ctx.storageDomain.open(spec);
  let service;
  ctx.effect(
    () => async () => {
      try {
        await service?.close();
      } finally {
        await domain.close();
      }
    },
    'chief-team: storage',
  );
  service = start(ctx, LlmAdapter, domain, createGateway(ctx), createUserMessage);
  ctx.effect(
    () =>
      ctx.webServer.register({
        kind: 'exact',
        path: '/chief-team/api',
        auth: 'required',
        handler: handler(service.dispatch),
      }),
    'chief-team: API',
  );
}
