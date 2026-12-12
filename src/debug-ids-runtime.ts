import type { MonitorioEvent, DebugImage } from './types.js';
import { extractTopFilenameFromStack } from './stack.js';

// Cache parsed stackKey -> resolved filename across events.
const parsedStackCache = new Map<string, string | null>();
const filenameToDebugId = new Map<string, string>();

function collectRegistry(reg: unknown): void {
  if (!reg || typeof reg !== 'object') return;
  const map = reg as Record<string, unknown>;
  for (const stackKey of Object.keys(map)) {
    const debugId = map[stackKey];
    if (typeof debugId !== 'string' || !debugId) continue;

    let filename: string | null | undefined = parsedStackCache.get(stackKey);
    if (filename === undefined) {
      filename = extractTopFilenameFromStack(stackKey);
      parsedStackCache.set(stackKey, filename);
    }
    if (filename) {
      filenameToDebugId.set(filename, debugId);
    }
  }
}

export function getDebugIdMap(): Map<string, string> {
  const g = globalThis as Record<string, unknown>;
  // Read Sentry's and legacy Cronitor globals first so _monitorioDebugIds takes precedence if multiple exist.
  collectRegistry(g._sentryDebugIds);
  collectRegistry(g._cronitorDebugIds);
  collectRegistry(g._monitorioDebugIds);
  return filenameToDebugId;
}

export function attachDebugMeta(event: MonitorioEvent): void {
  const values = event.exception?.values;
  if (!values || values.length === 0) return;

  const debugMap = getDebugIdMap();
  if (debugMap.size === 0) return;

  const seenFiles = new Set<string>();
  const images: DebugImage[] = [];

  for (const exc of values) {
    const frames = exc.stacktrace?.frames;
    if (!frames) continue;
    for (const frame of frames) {
      const codeFile = frame.abs_path || frame.filename;
      if (!codeFile || seenFiles.has(codeFile)) continue;
      const debugId = debugMap.get(codeFile) || debugMap.get(frame.filename);
      if (debugId) {
        seenFiles.add(codeFile);
        images.push({
          type: 'sourcemap',
          code_file: frame.filename,
          debug_id: debugId,
        });
      }
    }
  }

  if (images.length > 0) {
    event.debug_meta = { images };
  }
}

export function resetDebugIdCache(): void {
  parsedStackCache.clear();
  filenameToDebugId.clear();
}
