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

const SOURCEMAP_UPLOAD_RE = /^\/api\/error-apps\/(app_[0-9a-f]{16})\/sourcemaps$/;
const JS_EXT_RE = /\.(?:[cm]?js)$/i;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const JS_DEBUG_ID_RE = /^[ \t]*\/\/[#@][ \t]*debugId=([^\s]+)[ \t]*$/;
const JS_SOURCE_MAP_URL_RE = /^[ \t]*\/\/[#@][ \t]*sourceMappingURL=([^\s]+)[ \t]*$/;

function parseMultipart(body, contentType) {
  const m = /boundary=(?:"([^"]+)"|([^\s;]+))/.exec(contentType || '');
  if (!m) throw new Error('missing multipart boundary');
  const boundary = m[1] || m[2];
  const delim = Buffer.from(`--${boundary}`);
  const parts = [];

  let idx = body.indexOf(delim);
  while (idx !== -1) {
    let start = idx + delim.length;
    if (body[start] === 45 && body[start + 1] === 45) break;
    if (body[start] === 13 && body[start + 1] === 10) start += 2;
    const nextIdx = body.indexOf(delim, start);
    if (nextIdx === -1) break;
    let end = nextIdx;
    if (end >= 2 && body[end - 2] === 13 && body[end - 1] === 10) end -= 2;

    const chunk = body.subarray(start, end);
    const sep = chunk.indexOf('\r\n\r\n');
    if (sep !== -1) {
      const headerText = chunk.subarray(0, sep).toString('utf8');
      const data = chunk.subarray(sep + 4);
      const disp = /content-disposition:\s*form-data;\s*([^\r\n]+)/i.exec(headerText)?.[1] ?? '';
      const field = /\bname="([^"]+)"/.exec(disp)?.[1] ?? '';
      const filename = /\bfilename="([^"]+)"/.exec(disp)?.[1] ?? null;
      parts.push({ field, filename, bytes: data });
    }
    idx = nextIdx;
  }
  return parts;
}

function handleSourcemapUpload(appKey, req, rawBuf) {
  let rawParts;
  try {
    rawParts = parseMultipart(rawBuf, req.headers['content-type']);
  } catch (err) {
    return { status: 400, body: { error: String(err) }, upload: null };
  }

  const files = rawParts.filter((p) => p.field === 'file');
  const names = rawParts.filter((p) => p.field === 'name').map((p) => p.bytes.toString('utf8'));
  const releasePart = rawParts.find((p) => p.field === 'release');
  const release = releasePart ? releasePart.bytes.toString('utf8') : null;
  const debugIdPart = rawParts.find((p) => p.field === 'debug_id');

  if (files.length === 0) {
    return { status: 400, body: { error: "At least one 'file' upload is required." }, upload: null };
  }
  if (names.length > 0 && names.length !== files.length) {
    return { status: 400, body: { error: "Pass one 'name' per 'file' part." }, upload: null };
  }

  const parts = files.map((f, i) => ({
    name: names[i] ?? f.filename ?? '',
    filename: f.filename ?? '',
    bytes: f.bytes,
    isJs: JS_EXT_RE.test(f.filename ?? ''),
  }));

  const mapParts = parts.filter((p) => !p.isJs);
  const jsParts = parts.filter((p) => p.isJs);
  if (mapParts.length === 0) {
    return { status: 400, body: { error: "At least one source map 'file' upload is required." }, upload: null };
  }
  if (debugIdPart && mapParts.length > 1) {
    return { status: 400, body: { error: "'debug_id' can only be specified for a single map." }, upload: null };
  }

  const seenDebugIds = new Set();
  const mapNorms = new Set();
  const responseData = [];
  for (const mp of mapParts) {
    let parsed;
    try {
      parsed = JSON.parse(mp.bytes.toString('utf8'));
    } catch {
      return { status: 400, body: { error: 'Source map must be valid UTF-8 JSON.' }, upload: null };
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { status: 400, body: { error: 'Source map must be a JSON object.' }, upload: null };
    }
    if ('sections' in parsed) {
      return { status: 400, body: { error: "Indexed source maps ('sections') are not supported." }, upload: null };
    }
    if (parsed.version !== 3) {
      return { status: 400, body: { error: 'Source map version must be 3.' }, upload: null };
    }
    if (typeof parsed.mappings !== 'string' || !Array.isArray(parsed.sources)) {
      return { status: 400, body: { error: "Source map must include 'mappings' and 'sources'." }, upload: null };
    }
    const dbg = parsed.debug_id || parsed.debugId || null;
    if (dbg) {
      if (seenDebugIds.has(dbg)) {
        return { status: 400, body: { error: `Duplicate debug_id '${dbg}' in the same upload.` }, upload: null };
      }
      seenDebugIds.add(dbg);
    }
    const mapNorm = (mp.name.endsWith('.map') ? mp.name.slice(0, -4) : mp.name).replace(/^~\/+/, '');
    mapNorms.add(mapNorm);
    responseData.push({
      id: `sm_${responseData.length}`,
      name: mp.name.endsWith('.map') ? mp.name.slice(0, -4) : mp.name,
      release,
      debug_id: dbg,
      size: mp.bytes.byteLength,
    });
  }

  for (const jp of jsParts) {
    const tail = jp.bytes.subarray(Math.max(0, jp.bytes.byteLength - 4096)).toString('utf8');
    let debugId = null;
    let sourceMapUrl = null;
    const lines = tail.split(/\r?\n/);
    for (let i = lines.length - 1; i >= 0; i--) {
      const trimmed = lines[i].trim();
      if (!trimmed) continue;
      if (!trimmed.startsWith('//')) break;
      if (!debugId) {
        const m = JS_DEBUG_ID_RE.exec(lines[i]);
        if (m) {
          debugId = m[1];
          continue;
        }
      }
      if (!sourceMapUrl) {
        const m = JS_SOURCE_MAP_URL_RE.exec(lines[i]);
        if (m) {
          sourceMapUrl = m[1];
          continue;
        }
      }
    }
    if (!debugId || !UUID_RE.test(debugId)) {
      return { status: 400, body: { error: "Uploaded JS file must contain a trailing '//# debugId=<uuid>' comment." }, upload: null };
    }
    if (!sourceMapUrl) {
      return { status: 400, body: { error: "Uploaded JS file must contain a trailing '//# sourceMappingURL=<name>' comment." }, upload: null };
    }
    const smNoMap = sourceMapUrl.split('?', 1)[0].split('#', 1)[0].replace(/\.map$/i, '');
    const jsDir = path.posix.dirname(jp.name.replace(/^~\/+/, ''));
    const targetNorm = smNoMap.startsWith('/') || smNoMap.startsWith('~')
      ? smNoMap.replace(/^~?\/+/, '')
      : path.posix.normalize(path.posix.join(jsDir, smNoMap));
    if (!mapNorms.has(targetNorm)) {
      return { status: 400, body: { error: `JS file references '${sourceMapUrl}', which does not match any uploaded source map.` }, upload: null };
    }
  }

  return {
    status: 201,
    body: { data: responseData },
    upload: {
      appKey,
      authorization: req.headers.authorization ?? null,
      release,
      parts,
    },
  };
}

export async function startSink({ saveDir } = {}) {
  /** Every request the sink received, in arrival order. */
  const requests = [];
  /** Source map uploads received on POST /api/error-apps/<key>/sourcemaps. */
  const sourcemapUploads = [];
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
      const rawBuf = Buffer.concat(chunks);
      const url = new URL(req.url, 'http://sink.invalid');
      const smMatch = req.method === 'POST' ? SOURCEMAP_UPLOAD_RE.exec(url.pathname) : null;
      if (smMatch) {
        const handled = handleSourcemapUpload(smMatch[1], req, rawBuf);
        if (handled.upload) {
          sourcemapUploads.push(handled.upload);
        }
        res.writeHead(handled.status, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(handled.body));
        notify();
        return;
      }

      const raw = rawBuf.toString('utf8');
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
    sourcemapUploads,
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
