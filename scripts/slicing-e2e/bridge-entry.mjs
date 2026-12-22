// Runs the bridge's real entry (src/index.ts) and lets the parent stop it cleanly on Windows, where a signal to a
// child is always a hard kill: an IPC message 'stop' raises the bridge's own SIGTERM handler.
import { pathToFileURL } from 'node:url';
import { join } from 'node:path';

process.on('message', (message) => {
  if (message === 'stop') process.emit('SIGTERM');
});
process.argv = [process.argv[0], join(process.env.BRIDGE_DIR, 'src', 'index.ts')];
await import(pathToFileURL(process.argv[1]).href);
