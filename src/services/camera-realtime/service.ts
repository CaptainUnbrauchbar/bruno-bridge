// The camera for viewers outside the VPN, the bridge's side (camera contract 1, `docs/CAMERA_CHANNEL.md` of the main
// repository): the control channel to the app's Durable Object, the printer status on it (after `hello`, every 30 s,
// and at once when the state, the job, the request or the filament colour changes), and the publisher, which runs
// while the app asks for feeds (`camera.start` / `camera.stop`). When the channel has been gone for 60 s the
// publisher stops by itself, so a lost app never leaves the camera running at home. The app's list of who watches
// (`camera.viewers`) goes to the bridge's own (src/services/camera/viewers.ts). No Hono.

import type { Logger } from '../../lib/log.ts';
import {
  AppMessageSchema,
  appViewers,
  type BridgeMessage,
  CAMERA_CONTRACT,
  type PrinterStatus,
} from '../../shared/camera-channel.ts';
import type { PrinterReading } from '../../shared/printer.ts';
import { VERSION } from '../../version.ts';
import type { CameraViewers } from '../camera/viewers.ts';
import type { JobRecord } from '../queue/store.ts';
import type { Channel } from './channel.ts';
import type { PublisherControl, PublisherState } from './publisher.ts';
import { changedAtOnce, printerStatusOf } from './status.ts';

export const CAMERA_SERVICE_TIMING = {
  /** The status goes at least this often. */
  statusEveryMs: 30_000,
  /** How often the status is looked at for a change that goes at once. */
  lookEveryMs: 2_000,
  /** The publisher stops this long after the channel was lost. */
  orphanStopMs: 60_000,
} as const;

export type CameraServiceDeps = {
  log: Logger;
  reading: () => PrinterReading;
  activeJob: () => JobRecord | null;
  /** Made with the service's handlers (see `createChannel`). */
  channel: (handlers: {
    onOpen(): void;
    onClose(): void;
    onMessage(message: Record<string, unknown>): void;
  }) => Channel;
  /** Made with the service's state handler (see `createPublisherControl`). */
  publisher: (onState: (state: PublisherState) => void) => PublisherControl;
  /**
   * Whether the service says `hello` itself (default): not when it is an area of the shared channel
   * (`createControlHub`), which says it once for every area.
   */
  hello?: boolean;
  /** Takes the app's list of who watches; without it the list is ignored. */
  viewers?: Pick<CameraViewers, 'fromApp' | 'appLost'> | null;
  now?: () => number;
};

export type CameraService = {
  start(): void;
  close(): Promise<void>;
  /** For the bridge's own status: the channel and the publisher. */
  state(): { connected: boolean; publisher: PublisherState };
};

export function createCameraService(deps: CameraServiceDeps): CameraService {
  const now = deps.now ?? Date.now;
  const { log } = deps;
  let lastStatus: PrinterStatus | null = null;
  let lastStatusAt = 0;
  let lookTimer: NodeJS.Timeout | null = null;
  let orphanTimer: NodeJS.Timeout | null = null;

  const publisher = deps.publisher((state) => {
    send({ type: 'camera.state', publishing: state.publishing, feeds: state.feeds, error: state.error });
  });

  const channel = deps.channel({
    onOpen() {
      if (orphanTimer) clearTimeout(orphanTimer);
      orphanTimer = null;
      if (deps.hello !== false)
        send({ type: 'hello', contract: CAMERA_CONTRACT, bridge_version: VERSION, features: ['camera'] });
      const state = publisher.state();
      send({ type: 'camera.state', publishing: state.publishing, feeds: state.feeds, error: state.error });
      sendStatus(true);
    },
    onClose() {
      deps.viewers?.appLost();
      if (orphanTimer) return;
      orphanTimer = setTimeout(() => {
        orphanTimer = null;
        if (!channel.connected() && publisher.state().publishing) {
          log.info('The camera channel is gone for 60 s; the publisher stops');
        }
        if (!channel.connected()) publisher.setFeeds([]);
      }, CAMERA_SERVICE_TIMING.orphanStopMs);
      orphanTimer.unref();
    },
    onMessage(message) {
      const parsed = AppMessageSchema.safeParse(message);
      // Other types (a newer app) are not this bridge's business.
      if (!parsed.success) return;
      switch (parsed.data.type) {
        case 'camera.start':
          return publisher.setFeeds(parsed.data.feeds);
        case 'camera.stop':
          return publisher.setFeeds([]);
        case 'camera.viewers':
          deps.viewers?.fromApp(appViewers(parsed.data.viewers));
      }
    },
  });

  function send(message: BridgeMessage): void {
    channel.send(message);
  }

  function sendStatus(force: boolean): void {
    if (!channel.connected()) return;
    let status: PrinterStatus;
    try {
      status = printerStatusOf(deps.reading(), deps.activeJob(), now());
    } catch (err) {
      log.warn('The printer status for the camera channel could not be read', {
        error: err instanceof Error ? err.message : 'error',
      });
      return;
    }
    const due =
      force ||
      changedAtOnce(lastStatus, status) ||
      now() - lastStatusAt >= CAMERA_SERVICE_TIMING.statusEveryMs;
    if (!due) return;
    if (channel.send({ type: 'printer.status', status } satisfies BridgeMessage)) {
      lastStatus = status;
      lastStatusAt = now();
    }
  }

  return {
    start() {
      channel.start();
      lookTimer = setInterval(() => sendStatus(false), CAMERA_SERVICE_TIMING.lookEveryMs);
      lookTimer.unref();
    },
    async close() {
      if (lookTimer) clearInterval(lookTimer);
      if (orphanTimer) clearTimeout(orphanTimer);
      lookTimer = null;
      orphanTimer = null;
      channel.stop();
      await publisher.close();
    },
    state: () => ({ connected: channel.connected(), publisher: publisher.state() }),
  };
}
