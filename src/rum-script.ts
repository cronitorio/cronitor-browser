// The script that `https://rum.cronitor.io/script.js` serves. A site loads it with
//
//   <script async src="https://rum.cronitor.io/script.js"></script>
//   <script>
//     window.cronitor = window.cronitor || function() { (window.cronitor.q = window.cronitor.q || []).push(arguments); };
//     cronitor('config', { clientKey: '...' });
//   </script>
//
// The inline stub queues commands until this script runs. This script runs the queue and
// then takes the place of the stub. Neither order of the two scripts loses a command.
import { applyDeviceToggle, captureError, config, log, track } from './rum-core.js';
import type { CronitorRUMConfig, CronitorRUMEvent } from './rum-core.js';
import { SDK_VERSION } from './version.js';

type Queue = ArrayLike<unknown>[];

/** Runs one command. A command from a page must never throw into that page. */
function cronitor(command?: unknown, value?: unknown, dimensions?: unknown): void {
  try {
    if (command === 'config') {
      if (value && typeof value === 'object') config(value as CronitorRUMConfig);
      else log('Passed empty config params');
    } else if (command === 'track') {
      track(value as string, (dimensions || {}) as Partial<CronitorRUMEvent>);
    } else if (command === 'captureError') {
      captureError();
    } else {
      log('Unknown command', command, true);
    }
  } catch (err) {
    log('Command failed', err, true);
  }
}

// The CDN keeps this script for a day. The version says which one a page got.
cronitor.version = SDK_VERSION;

function start(): void {
  const target = window as unknown as { cronitor?: { q?: Queue; version?: string } | typeof cronitor };
  // A second tag for this script (a tag manager plus a template) must not replace the
  // running one: it would start with no configuration.
  if (target.cronitor && 'version' in target.cronitor) return;
  const queued: Queue = (target.cronitor && (target.cronitor as { q?: Queue }).q) || [];
  applyDeviceToggle();
  target.cronitor = cronitor;
  for (let i = 0; i < queued.length; i++) {
    cronitor(queued[i][0], queued[i][1], queued[i][2]);
  }
}

start();
