// Types of the Hono app: what middleware sets on the context for the routes.

import type { CameraViewing } from './shared/camera-viewers.ts';
import type { Language } from './shared/i18n/core.ts';
import type { Role } from './shared/roles.ts';

export type AppEnv = {
  Variables: {
    /** Set by `authenticate` for every request under /api/. */
    role: Role;
    /** Set by `authenticate` for a WebSocket handshake with a ticket: the language of the ticket's request. */
    ticketLanguage?: Language;
    /** Set by `authenticate` for a camera handshake with a ticket: what the page said about who watches. */
    ticketViewing?: CameraViewing;
  };
};
