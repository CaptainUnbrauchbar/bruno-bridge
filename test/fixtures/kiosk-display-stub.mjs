// Loaded into the kiosk's display helper before it starts (`node --import`, test/kiosk-runout.test.ts): stands in for
// `ddcutil` and `wlr-randr`, so the real daemon runs where there is no display. Nothing else of it is replaced.
import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { promisify } from 'node:util';

const ANSWERS = {
  ddcutil: 'Display 1\n   I2C bus:             /dev/i2c-4\n   Monitor:             WSD:WaveShare:0\n',
  'wlr-randr': 'HDMI-A-1 "stub"\n  Enabled: yes\n  Scale: 1.000000\n',
};

const execFile = () => {
  throw new Error('the stub knows only promisify(execFile)');
};
execFile[promisify.custom] = async (file) => {
  if (!(file in ANSWERS)) throw Object.assign(new Error(`no stub for ${file}`), { code: 'ENOENT' });
  return { stdout: ANSWERS[file], stderr: '' };
};
childProcess.execFile = execFile;
syncBuiltinESMExports();
