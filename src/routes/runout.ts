// The run-out of the print that runs: what the touch panel and the app show of it, and the answer to "was the spool
// empty?" (to-do `print-multi-spool-runout`).

import { createRoute } from '@hono/zod-openapi';
import { allow } from '../lib/auth.ts';
import { unavailable } from '../lib/errors.ts';
import { createRouter, errorResponses, jsonBody, jsonContent } from '../lib/openapi.ts';
import type { RunoutService } from '../services/runout/service.ts';
import { RunoutAnswerBodySchema, RunoutStateSchema } from '../shared/runout.ts';

/** The kinds of token that see a run-out and answer: whoever stands at the panel, and admins in the app. */
export const RUNOUT_ROLES = ['admin', 'panel'] as const;

export type RunoutRouteDeps = {
  /** `null`: no print records (tests of other areas). */
  runout: RunoutService | null;
};

export function runoutRoutes({ runout }: RunoutRouteDeps) {
  const app = createRouter();
  const service = (): RunoutService => {
    if (!runout) throw unavailable((m) => m.history.off);
    return runout;
  };

  app.openapi(
    createRoute({
      method: 'get',
      path: '/api/runout',
      ...allow(...RUNOUT_ROLES),
      tags: ['History'],
      summary: 'The run-out of the print that runs',
      description:
        'Which slot of the running print ran out, whether the printer waits for it, the question whether its spool ' +
        'was empty with the answer so far, and what feeds the print since. `null` without a run-out. The live ' +
        'WebSocket sends the same as `runout` messages.',
      responses: {
        200: jsonContent(RunoutStateSchema, 'The run-out, or `null`'),
        503: errorResponses[503],
      },
    }),
    (c) => c.json(service().state(), 200),
  );

  app.openapi(
    createRoute({
      method: 'put',
      path: '/api/runout/answer',
      ...allow(...RUNOUT_ROLES),
      tags: ['History'],
      summary: 'Answer whether the spool that ran out was empty',
      description:
        'Kept with the print and sent to the app with the booking at its end: `true` sets the spool to 0 g after ' +
        'the grams were taken off, `false` books normally. It can be changed until the print ends; without an ' +
        'answer the usage is booked normally and the app asks on. Nothing is sent to the printer, and no weight ' +
        'changes now. 409 when the run-out named is not the current one any more.',
      request: { body: jsonBody(RunoutAnswerBodySchema) },
      responses: {
        200: jsonContent(RunoutStateSchema, 'The run-out with the answer'),
        400: errorResponses[400],
        409: errorResponses[409],
        503: errorResponses[503],
      },
    }),
    (c) => {
      const { id, empty } = c.req.valid('json');
      return c.json(service().answer(id, empty), 200);
    },
  );

  return app;
}
