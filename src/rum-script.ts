// The script that `https://rum.cronitor.io/script.js` serves. A site loads it with
//
//   <script async src="https://rum.cronitor.io/script.js"></script>
//   <script>
//     window.monitorio = window.monitorio || function() { (window.monitorio.q = window.monitorio.q || []).push(arguments); };
//     monitorio('config', { clientKey: '...' });
//   </script>
//
// Existing `window.cronitor` snippets continue to work identically. The inline stub queues
// commands until this script runs. This script runs the queue and then takes the place of the
// stub. Neither order of the two scripts loses a command.
import { applyDeviceToggle, captureError, config, log, track } from './rum-core.js';
import type { MonitorioRUMConfig, MonitorioRUMEvent } from './rum-core.js';
import { SDK_VERSION } from './version.js';

type Queue = ArrayLike<unknown>[];

/** Runs one command. A command from a page must never throw into that page. */
function monitorio(command?: unknown, value?: unknown, dimensions?: unknown): void {
  try {
    if (command === 'config') {
      if (value && typeof value === 'object') config(value as MonitorioRUMConfig);
      else log('Passed empty config params');
    } else if (command === 'track') {
      track(value as string, (dimensions || {}) as Partial<MonitorioRUMEvent>);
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
monitorio.version = SDK_VERSION;

function start(): void {
  const target = window as unknown as {
    monitorio?: { q?: Queue; version?: string } | typeof monitorio;
    cronitor?: { q?: Queue; version?: string } | typeof monitorio;
  };
  // A second tag for this script (a tag manager plus a template) must not replace the
  // running one: it would start with no configuration.
  if (
    (target.monitorio && 'version' in target.monitorio) ||
    (target.cronitor && 'version' in target.cronitor)
  ) {
    return;
  }
  const queued: Queue = [
    ...((target.monitorio && (target.monitorio as { q?: Queue }).q) || []),
    ...((target.cronitor && (target.cronitor as { q?: Queue }).q) || []),
  ];
  applyDeviceToggle();
  target.monitorio = monitorio;
  target.cronitor = monitorio;
  for (let i = 0; i < queued.length; i++) {
    monitorio(queued[i][0], queued[i][1], queued[i][2]);
  }
}

start();
