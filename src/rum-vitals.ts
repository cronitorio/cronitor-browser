// Core Web Vitals from PerformanceObserver, without a dependency.
//
// LCP: the last `largest-contentful-paint` entry before the first interaction or before the
// page is hidden. CLS: the largest session window of `layout-shift` entries (shifts less than
// 1 s apart, 5 s at most), reported each time the page is hidden with a new value.

export type VitalName = 'lcp' | 'cls';
export type VitalReport = (name: VitalName, value: number) => void;

interface LayoutShift extends PerformanceEntry {
  value: number;
  hadRecentInput: boolean;
}

function observe(type: string, onEntries: (entries: PerformanceEntry[]) => void): PerformanceObserver | undefined {
  try {
    if (!PerformanceObserver.supportedEntryTypes.includes(type)) return undefined;
    const observer = new PerformanceObserver((list) => onEntries(list.getEntries()));
    observer.observe({ type, buffered: true });
    return observer;
  } catch {
    return undefined;
  }
}

function onHidden(callback: () => void): void {
  const listener = (event: Event) => {
    if (event.type === 'pagehide' || document.visibilityState === 'hidden') callback();
  };
  document.addEventListener('visibilitychange', listener, true);
  window.addEventListener('pagehide', listener, true);
}

function activationStart(): number {
  try {
    const entry = performance.getEntriesByType('navigation')[0] as (PerformanceEntry & { activationStart?: number }) | undefined;
    return (entry && entry.activationStart) || 0;
  } catch {
    return 0;
  }
}

function watchLCP(report: VitalReport): void {
  // A page that loads in a background tab has no meaningful LCP.
  if (document.visibilityState === 'hidden') return;
  let value: number | undefined;
  let done = false;
  const read = (entries: PerformanceEntry[]) => {
    const last = entries[entries.length - 1];
    // For a prerendered page, the time since the visitor opened it.
    if (last && !done) value = Math.max(last.startTime - activationStart(), 0);
  };
  const observer = observe('largest-contentful-paint', read);
  if (!observer) return;
  const finish = () => {
    if (done) return;
    read(observer.takeRecords());
    done = true;
    observer.disconnect();
    // Whole milliseconds: the ingest schema reads LCP as an integer.
    if (value !== undefined) report('lcp', Math.round(value));
  };
  for (const type of ['keydown', 'click']) {
    window.addEventListener(type, finish, { once: true, capture: true });
  }
  onHidden(finish);
}

function watchCLS(report: VitalReport): void {
  let max = 0;
  let session = 0;
  let sessionStart = 0;
  let sessionEnd = 0;
  let reported: number | undefined;
  const read = (entries: PerformanceEntry[]) => {
    for (const entry of entries as LayoutShift[]) {
      if (entry.hadRecentInput) continue;
      if (session > 0 && entry.startTime - sessionEnd < 1000 && entry.startTime - sessionStart < 5000) {
        session += entry.value;
      } else {
        session = entry.value;
        sessionStart = entry.startTime;
      }
      sessionEnd = entry.startTime;
      if (session > max) max = session;
    }
  };
  const observer = observe('layout-shift', read);
  if (!observer) return;
  // A tab that opens in the background and closes unseen has no layout to shift.
  let shown = document.visibilityState !== 'hidden';
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState !== 'hidden') shown = true;
  }, true);
  onHidden(() => {
    read(observer.takeRecords());
    if (shown && max !== reported) {
      reported = max;
      report('cls', max);
    }
  });
}

export function watchWebVitals(report: VitalReport): void {
  if (typeof PerformanceObserver === 'undefined') return;
  watchLCP(report);
  watchCLS(report);
}
