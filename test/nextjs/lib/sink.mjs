// Local envelope sink: the only "ingest" the fixture application ever talks to.
// It listens on 127.0.0.1, records every request and lets a scenario await the
// events that carry its scenario id.
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';

function parseEnvelope(raw) {
  // An envelope is: header line, then (item header line, payload line) pairs.
  const lines = raw.split('\n');
  const header = JSON.parse(lines[0]);
  const items = [];
  for (let i = 1; i + 1 < lines.length; i += 2) {
    if (!lines[i]) break;
    items.push({ header: JSON.parse(lines[i]), payload: JSON.parse(lines[i + 1]), rawPayload: lines[i + 1] });
  }
  return { header, items };
}

export async function startSink({ saveDir } = {}) {
  /** Every request the sink received, in arrival order. */
  const requests = [];
  const waiters = new Set();
  /** How long the sink holds its answer back (a slow ingest). The request is recorded at once. */
  let responseDelayMs = 0;

  const notify = () => {
    for (const check of waiters) check();
  };

  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      const url = new URL(req.url, 'http://sink.invalid');
      const record = {
        index: requests.length,
        receivedAt: Date.now(),
        method: req.method,
        path: url.pathname,
        query: Object.fromEntries(url.searchParams),
        queryString: url.search.slice(1),
        headers: req.headers,
        raw,
        envelope: null,
        event: null,
        parseError: null,
        /** True once the sender has received the whole answer. */
        answered: false,
        /** True when the sender closed the connection before the answer. */
        aborted: false,
      };
      res.on('finish', () => {
        record.answered = true;
        notify();
      });
      res.on('close', () => {
        if (!record.answered) record.aborted = true;
        notify();
      });
      if (req.method === 'POST') {
        try {
          record.envelope = parseEnvelope(raw);
          const item = record.envelope.items.find((it) => it.header.type === 'event');
          record.event = item ? item.payload : null;
        } catch (err) {
          record.parseError = String(err);
        }
      }
      requests.push(record);
      if (saveDir) {
        const stem = path.join(saveDir, `${String(record.index).padStart(3, '0')}`);
        fs.writeFileSync(`${stem}.envelope`, raw);
        fs.writeFileSync(
          `${stem}.meta.json`,
          JSON.stringify(
            {
              method: record.method,
              path: record.path,
              query_string: record.queryString,
              headers: record.headers,
              received_at: new Date(record.receivedAt).toISOString(),
            },
            null,
            2,
          ),
        );
      }
      // Same answer as the real ingest edge: 200 with the event id, CORS open.
      const answer = () => {
        if (res.destroyed) return;
        res.writeHead(200, {
          'Content-Type': 'application/json',
          'Access-Control-Allow-Origin': '*',
          'Access-Control-Allow-Headers': '*',
          'Access-Control-Allow-Methods': 'POST, OPTIONS',
        });
        res.end(JSON.stringify({ id: record.event?.event_id ?? null }));
      };
      if (responseDelayMs > 0) setTimeout(answer, responseDelayMs);
      else answer();
      notify();
    });
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const { port } = server.address();

  /** Requests whose body mentions the scenario id. */
  const matching = (sid) => requests.filter((r) => r.raw.includes(sid));

  /**
   * Resolves with the matching requests as soon as `count` of them exist.
   * No polling and no fixed sleep: the sink wakes the waiter on every arrival.
   */
  function waitFor(sid, count = 1, timeoutMs = 10_000) {
    return new Promise((resolve, reject) => {
      let timer;
      const check = () => {
        const found = matching(sid);
        if (found.length >= count) {
          clearTimeout(timer);
          waiters.delete(check);
          resolve(found);
        }
      };
      timer = setTimeout(() => {
        waiters.delete(check);
        const found = matching(sid);
        reject(
          new Error(
            `the sink received ${found.length} of ${count} expected event(s) for "${sid}" within ${timeoutMs} ms` +
              ` (${requests.length} request(s) in total)`,
          ),
        );
      }, timeoutMs);
      waiters.add(check);
      check();
    });
  }

  /**
   * Resolves with the matching requests once `count` of them exist and the
   * sender of each has received its answer: the deliveries are complete.
   */
  function waitForAnswered(sid, count = 1, timeoutMs = 10_000) {
    return new Promise((resolve, reject) => {
      let timer;
      const done = () => {
        clearTimeout(timer);
        waiters.delete(check);
      };
      const check = () => {
        const found = matching(sid);
        const aborted = found.filter((r) => r.aborted);
        if (aborted.length > 0) {
          done();
          reject(new Error(`the sender closed ${aborted.length} delivery connection(s) for "${sid}" before the sink answered`));
        } else if (found.length >= count && found.every((r) => r.answered)) {
          done();
          resolve(found);
        }
      };
      timer = setTimeout(() => {
        waiters.delete(check);
        const found = matching(sid);
        reject(
          new Error(
            `${found.filter((r) => r.answered).length} of ${count} expected delivery(ies) for "${sid}" were complete ` +
              `within ${timeoutMs} ms (${found.length} received)`,
          ),
        );
      }, timeoutMs);
      waiters.add(check);
      check();
    });
  }

  return {
    port,
    url: `http://127.0.0.1:${port}`,
    requests,
    matching,
    waitFor,
    waitForAnswered,
    setResponseDelay: (ms) => {
      responseDelayMs = ms;
    },
    close: () =>
      new Promise((resolve) => {
        server.closeAllConnections?.();
        server.close(() => resolve());
      }),
  };
}
