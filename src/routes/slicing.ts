// Slicing on the server (AP-60), for the slicing view of the app. Admin only: the app's browser reaches the bridge
// over the VPN with the admin token, as for the extended printer control; the panel and the slicer's key get none of it.
//   GET  /api/slicing/profiles        the process profiles that fit the printer preset, and what a slicing takes
//   GET  /api/slicings                the latest slicings, optionally of one print request, and the one under way
//   POST /api/slicings                slice a model of a print request (answers at once; progress over the WebSocket)
//   GET  /api/slicings/{id}           one slicing
//   POST /api/slicings/{id}/cancel    cancel a slicing that fetches or slices
//   GET  /api/slicings/{id}/preview   the layers of the sliced result as a BLP file, for the check step
//
// A finished slicing names an ordinary job (`job_id`): on hold, with its pre-flight. Releasing it, confirming the
// plate and starting stay the queue's (`src/routes/jobs.ts`, `src/routes/plate.ts`). Nothing here starts a print.

import { createRoute, z } from '@hono/zod-openapi';
import type { Context } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { promisify } from 'node:util';
import { gunzip } from 'node:zlib';
import { allow } from '../lib/auth.ts';
import { payloadTooLarge, unavailable } from '../lib/errors.ts';
import { requestMessages } from '../lib/language.ts';
import { createRouter, errorResponses, jsonBody, jsonContent, jsonSchemaOf } from '../lib/openapi.ts';
import { serializeSlicing } from '../services/slicing/serialize.ts';
import type { SlicingService } from '../services/slicing/service.ts';
import type { SlicingRecord } from '../services/slicing/store.ts';
import type { Language } from '../shared/i18n/core.ts';
import { ErrorResponseSchema } from '../shared/schemas.ts';
import {
  SLICING_MAX_MODEL_BYTES,
  SlicingIdParamSchema,
  SlicingListQuerySchema,
  SlicingListSchema,
  SlicingPreviewHeaderSchema,
  SlicingProfileListSchema,
  SlicingSchema,
  StartSlicingBodySchema,
} from '../shared/slicing.ts';

export type SlicingRouteDeps = {
  /** `null`: this bridge has no slicer set up; every route answers 503. */
  slicing: SlicingService | null;
  /** The language of the texts of a slicing when the request names none. */
  defaultLanguage: Language;
};

/** Who may slice; the live feed's `slicing` messages go to the same kinds. */
export const SLICING_ROLES = ['admin'] as const;

/** The body of a start is a few hundred bytes, with a filament per colour a few thousand. */
const MAX_BODY_BYTES = 16 * 1024;
/** A preview is a few megabytes unpacked; more than this is no file the bridge wrote. */
const MAX_PREVIEW_BYTES = 256 * 1024 * 1024;
const gunzipAsync = promisify(gunzip);

const errorContent = { 'application/json': { schema: ErrorResponseSchema } };
const offResponse = {
  503: {
    description: 'This bridge has no slicer set up (`SLICER_ENABLED`) (`unavailable`)',
    content: errorContent,
  },
} as const;

export function slicingRoutes({ slicing, defaultLanguage }: SlicingRouteDeps) {
  const app = createRouter();
  const admin = allow(...SLICING_ROLES);
  const limit = bodyLimit({
    maxSize: MAX_BODY_BYTES,
    onError: () => {
      throw payloadTooLarge((m) => m.errors.bodyTooLarge);
    },
  });
  // The header of a preview file is JSON inside a binary answer: documented as a component of its own.
  app.openAPIRegistry.registerComponent(
    'schemas',
    'SlicingPreviewHeader',
    jsonSchemaOf(SlicingPreviewHeaderSchema),
  );
  const service = (): SlicingService => {
    if (!slicing) throw unavailable((m) => m.slicing.off);
    return slicing;
  };
  /** A slicing for the response, its texts in the language of the request. */
  const shown = (c: Context) => {
    const m = requestMessages(c, defaultLanguage);
    const jobExists = (id: number) => service().jobExists(id);
    return (record: SlicingRecord) => serializeSlicing(record, m, jobExists);
  };

  app.openapi(
    createRoute({
      method: 'get',
      path: '/api/slicing/profiles',
      ...admin,
      tags: ['Slicing'],
      summary: 'The process profiles for slicing',
      description:
        'The OrcaSlicer process presets on the server **for the nozzle in the printer**: the presets the server ' +
        'brings (`server`) – OrcaSlicer’s own for the P2S and that nozzle, each without and with tree supports, ' +
        'named after them (`0.20mm High Quality @BBL P2S (server)`, `0.30mm Standard @BBL P2S 0.6 nozzle ' +
        '(server)`) – and the owner’s own for it, mirrored from OrcaSlicer on the desktop (`desktop`). `nozzle` ' +
        'names the nozzle the list is for – its diameter and whether it is a standard or a high-flow one: the ' +
        'one the printer reports, else, while the printer is off, the one it reported last. Nobody chooses it. ' +
        'While it is not known (`known: false`: no nozzle was ever reported, or one of a kind the bridge cannot ' +
        'read) the list is empty and a slicing is refused. The files are read at every call, so a preset ' +
        'saved on the desktop shows as soon as its sync arrived. A preset is listed by what its files say: layer ' +
        'height and supports come from the preset and the presets it inherits as far as those are files; system ' +
        'presets are packed inside OrcaSlicer and not read. A desktop preset with the name of a server preset is ' +
        'not listed. To choose by facets instead of names: `layer_height_mm`, `variant` (`high_quality`, ' +
        '`standard`, `balanced_quality`: OrcaSlicer’s word after the layer height) and `tree_supports`; each is ' +
        '`null` where neither the files nor the names say it. The server’s presets say all of them. `speed` and ' +
        '`quality` are kept for clients from before `variant`.',
      responses: { 200: jsonContent(SlicingProfileListSchema, 'The profiles'), ...offResponse },
    }),
    async (c) => c.json(await service().profiles(), 200),
  );

  app.openapi(
    createRoute({
      method: 'get',
      path: '/api/slicings',
      ...admin,
      tags: ['Slicing'],
      summary: 'The latest slicings',
      description:
        'The newest first, at most 50; with `request_id`, those of one print request – what the slicing view ' +
        'shows after a reload. The bridge keeps the 20 latest ended slicings with their previews; the jobs they ' +
        'became live on in the queue.',
      request: { query: SlicingListQuerySchema },
      responses: {
        200: jsonContent(SlicingListSchema, 'The slicings'),
        400: errorResponses[400],
        ...offResponse,
      },
    }),
    (c) => {
      const { slicings, activeId } = service().list({ requestId: c.req.valid('query').request_id });
      return c.json({ slicings: slicings.map(shown(c)), active_id: activeId }, 200);
    },
  );

  app.openapi(
    createRoute({
      method: 'post',
      path: '/api/slicings',
      ...admin,
      // The token kind first: no body is read for a token that may not slice.
      middleware: [admin.middleware, limit] as const,
      tags: ['Slicing'],
      summary: 'Slice a model of a print request',
      description:
        'Begins a slicing and answers at once (202) with it, `fetching`. The bridge then fetches the model from ' +
        `the app with its own token (an STL of at most ${SLICING_MAX_MODEL_BYTES / (1024 * 1024)} MiB), slices it ` +
        'with OrcaSlicer on the server – the chosen profile, the filament of the chosen slot, the plate on the ' +
        'bed, turned as asked and set down on the bed, `copies` times with OrcaSlicer arranging them (at most ' +
        '`max_copies` of the profile list; when not all fit it ends `failed` with `copies_do_not_fit`, whose ' +
        '`detail` says how many do: `16 of 40`), beside them further STLs of the request (`others`, at most ' +
        '`max_models` in all) – and queues the result as an ordinary job: on hold, linked ' +
        'to the print request, with the chosen spools, the release pre-flight run. Follow it ' +
        'by the `slicing` messages of the live WebSocket or `GET /api/slicings/{id}`; `done` names the job ' +
        '(`job_id`). **Nothing is released or started:** the job waits for a person’s release and the plate ' +
        'confirmation like every other. One slicing at a time: 409 while another runs. 409 also when the bridge ' +
        'does not know the plate on the bed (the model is sliced for it), does not know the slot, or the slot is ' +
        'empty or of unknown material; 400 for a profile that does not exist (any more). **The model is sliced ' +
        'for the nozzle in the printer** (`nozzle` of the profile list and of the slicing), with the printer ' +
        'preset, the profile and the filament preset for it. Two refusals carry a code a client acts on, as ' +
        '`details[0].path` of the 409: `slicing.nozzle_unknown` – the bridge does not know the nozzle (the ' +
        'printer never reported one, or one of a kind it cannot read): switch the printer on; ' +
        '`slicing.profile_wrong_nozzle` – the profile is for another nozzle than the one in the printer (the ' +
        'nozzle was changed since the list was read): read the list again. 503 also when the server has no ' +
        'printer preset for the nozzle. What fails later – the ' +
        'app unreachable, no STL, a model OrcaSlicer cannot slice – ends the slicing as `failed` with `error`. ' +
        '**Slicing a model again:** name the job of the earlier result as `replaces_job_id`. The bridge deletes ' +
        'that job at the moment the new result enters the queue, in the same transaction, and only if it still ' +
        'waits on hold and belongs to the same `request_id`; the new job takes its place. If it was released or ' +
        'started meanwhile, has ended or belongs to another request, it stays, the new job joins the queue ' +
        'beside it and the slicing carries the warning `replaced_job_kept` with the reason as `detail` ' +
        '(`released`, `started`, `ended`, `other_request`). A refused start and a slicing that fails or is ' +
        'cancelled never touch the earlier job, so the earlier result is never lost for nothing. Only the job ' +
        'an earlier slicing of the same request and model file became can be named; any other id is ignored ' +
        '(`replaces_job_id` of the answer is then `null`), so a wrong id never deletes a file somebody ' +
        'uploaded. Do not delete the earlier job yourself before or after: between a look and a `DELETE` a ' +
        'person may have released it at the panel.',
      request: { body: jsonBody(StartSlicingBodySchema) },
      responses: {
        202: jsonContent(SlicingSchema, 'The slicing, begun'),
        400: errorResponses[400],
        409: errorResponses[409],
        413: {
          description: `The body is larger than ${MAX_BODY_BYTES} bytes (\`payload_too_large\`)`,
          content: errorContent,
        },
        503: {
          description:
            'This bridge has no slicer set up, the server has no printer preset for the nozzle in the printer, ' +
            'or the bridge is stopping (`unavailable`)',
          content: errorContent,
        },
      },
    }),
    async (c) => c.json(shown(c)(await service().start(c.req.valid('json'))), 202),
  );

  app.openapi(
    createRoute({
      method: 'get',
      path: '/api/slicings/{id}',
      ...admin,
      tags: ['Slicing'],
      summary: 'Get a slicing',
      request: { params: SlicingIdParamSchema },
      responses: {
        200: jsonContent(SlicingSchema, 'The slicing'),
        400: errorResponses[400],
        404: errorResponses[404],
        ...offResponse,
      },
    }),
    (c) => c.json(shown(c)(service().get(c.req.valid('param').id)), 200),
  );

  app.openapi(
    createRoute({
      method: 'post',
      path: '/api/slicings/{id}/cancel',
      ...admin,
      tags: ['Slicing'],
      summary: 'Cancel a slicing',
      description:
        'Stops a slicing that fetches the model or slices; it ends `cancelled`, and nothing of it is kept. 409 ' +
        'for one that has ended, and for one that is `importing`: its job exists by then – delete the job ' +
        'instead (`DELETE /api/jobs/{id}`).',
      request: { params: SlicingIdParamSchema },
      responses: {
        200: jsonContent(SlicingSchema, 'The cancelled slicing'),
        400: errorResponses[400],
        404: errorResponses[404],
        409: errorResponses[409],
        ...offResponse,
      },
    }),
    async (c) => c.json(shown(c)(await service().cancel(c.req.valid('param').id)), 200),
  );

  app.openapi(
    createRoute({
      method: 'get',
      path: '/api/slicings/{id}/preview',
      ...admin,
      tags: ['Slicing'],
      summary: 'The preview of a sliced result',
      description:
        'A file in the format "bruno layer preview" (BLP v1): per layer the paths the sliced G-code prints, by ' +
        'feature (walls, infill, surfaces, bridges, supports, skirt and brim, prime tower), with their line ' +
        'width – for a layer slider in the check step. The file: the magic `BLPV`, a major version byte (1; ' +
        'refuse another), a minor version byte, two reserved bytes, the length H of the header (uint32, little ' +
        'endian), H bytes of JSON (`SlicingPreviewHeader`), then one block per layer of `layers.bytes[i]` bytes. ' +
        'A block is its paths until it ends: `kind` (uvarint: feature id + 32 × filament index), the width in ' +
        'steps of 0.01 mm (uvarint), the number of points n ≥ 2 (uvarint), then n × `dx`, `dy` (svarint) in steps ' +
        'of `xy_quantum_mm` – the first point of a path relative to the last point of the path before it in the ' +
        'layer, the first path of a layer relative to (0, 0). Varints are LEB128, signed ones zigzag. Paths are ' +
        'simplified to 0.03 mm on a grid of 0.02 mm; a print with more than 2 million segments is reduced ' +
        '(`reduced` in the header). About a megabyte gzipped for a large print. Sent with `Content-Encoding: ' +
        'gzip` to a client that accepts it, else unpacked. A slicing has one once it is `done` ' +
        '(`result.preview`); it never changes, and goes with the slicing when that leaves the 20 latest.',
      request: { params: SlicingIdParamSchema },
      responses: {
        200: {
          description: 'The BLP file',
          content: {
            'application/octet-stream': { schema: z.any().meta({ type: 'string', format: 'binary' }) },
          },
        },
        400: errorResponses[400],
        404: {
          description: 'No such slicing, or it has no preview (`not_found`)',
          content: errorContent,
        },
        ...offResponse,
      },
    }),
    async (c) => {
      const stored = await service().preview(c.req.valid('param').id);
      const headers = {
        'Content-Type': 'application/octet-stream',
        // The preview of a slicing never changes.
        'Cache-Control': 'private, max-age=86400, immutable',
        Vary: 'Accept-Encoding',
      };
      const gzip = /\bgzip\b/i.test(c.req.header('Accept-Encoding') ?? '');
      const body = new Uint8Array(
        gzip ? stored : await gunzipAsync(stored, { maxOutputLength: MAX_PREVIEW_BYTES }),
      );
      return c.body(body, 200, gzip ? { ...headers, 'Content-Encoding': 'gzip' } : headers);
    },
  );

  return app;
}
