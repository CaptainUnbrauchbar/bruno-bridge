// The bridge's control channel shared by its areas (camera contract 1, section 2; docs/SLICING_CHANNEL.md of the main
// repository): one WebSocket to the app, one `hello` naming every area this bridge speaks, and each message handed to
// every area, which takes what it knows. An area gets a `Channel` of its own whose `start` and `stop` do nothing: the
// hub opens and closes the connection. No Hono.

import { CAMERA_CONTRACT } from '../../shared/camera-channel.ts';
import { VERSION } from '../../version.ts';
import type { Channel } from './channel.ts';

export type ChannelArea = {
  onOpen(): void;
  onClose(): void;
  onMessage(message: Record<string, unknown>): void;
};

export type ControlHub = {
  /** Joins an area: its handlers hear every open, close and message; its channel sends on the hub's. */
  area(feature: string, handlers: ChannelArea): Channel;
  start(): void;
  stop(): void;
  connected(): boolean;
};

export function createControlHub(open: (handlers: ChannelArea) => Channel): ControlHub {
  const areas: { feature: string; handlers: ChannelArea }[] = [];
  const each = (call: (handlers: ChannelArea) => void) => {
    for (const area of areas) call(area.handlers);
  };
  const channel = open({
    onOpen() {
      channel.send({
        type: 'hello',
        contract: CAMERA_CONTRACT,
        bridge_version: VERSION,
        features: areas.map((area) => area.feature),
      });
      each((handlers) => handlers.onOpen());
    },
    onClose: () => each((handlers) => handlers.onClose()),
    onMessage: (message) => each((handlers) => handlers.onMessage(message)),
  });
  return {
    area(feature, handlers) {
      areas.push({ feature, handlers });
      return {
        start: () => {},
        stop: () => {},
        send: (message) => channel.send(message),
        connected: () => channel.connected(),
      };
    },
    start: () => channel.start(),
    stop: () => channel.stop(),
    connected: () => channel.connected(),
  };
}
