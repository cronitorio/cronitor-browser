const B64_CHARS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
const B64_DECODE = new Int8Array(128).fill(-1);
for (let i = 0; i < B64_CHARS.length; i++) {
  B64_DECODE[B64_CHARS.charCodeAt(i)] = i;
}

const INT32_MIN = -0x80000000;
const INT32_MAX = 0x7fffffff;

export interface FlatSourceMap {
  version: 3;
  file?: string;
  sources: string[];
  sourcesContent?: (string | null)[];
  names: string[];
  mappings: string;
  debugId?: string;
  debug_id?: string;
}

export type FlattenResult =
  | { ok: true; map: FlatSourceMap; flattened: boolean }
  | { ok: false; reason: string };

interface DecodedSegment {
  genCol: number;
  mapped: boolean;
  sourceIdx: number;
  origLine: number;
  origCol: number;
  nameIdx: number;
}

export function encodeVlq(value: number): string {
  let vlq = value < 0 ? -value * 2 + 1 : value * 2;
  let out = '';
  do {
    let digit = vlq & 31;
    vlq = Math.floor(vlq / 32);
    if (vlq > 0) digit |= 32;
    out += B64_CHARS[digit];
  } while (vlq > 0);
  return out;
}

export function decodeVlq(text: string, start: number): { value: number; next: number } {
  const len = text.length;
  let pos = start;
  let result = 0;
  let multiplier = 1;
  let digits = 0;

  while (true) {
    if (pos >= len) {
      throw new Error('Truncated VLQ sequence in source map mappings.');
    }
    const code = text.charCodeAt(pos++);
    const digit = code < 128 ? B64_DECODE[code] : -1;
    if (digit < 0) {
      throw new Error('Invalid base64 VLQ character in source map mappings.');
    }
    result += (digit & 31) * multiplier;
    if ((digit & 32) === 0) break;
    multiplier *= 32;
    digits++;
    if (digits > 7) {
      throw new Error('VLQ integer overflow in source map mappings.');
    }
  }

  const isNegative = (result & 1) === 1;
  const magnitude = Math.floor(result / 2);
  const signed = isNegative ? -magnitude : magnitude;
  if (signed < INT32_MIN || signed > INT32_MAX) {
    throw new Error('VLQ integer overflow in source map mappings.');
  }
  return { value: signed, next: pos };
}

function resolveSourcePath(source: string, sourceRoot: string): string {
  const src = source || '';
  const root = sourceRoot || '';
  if (root && src && !src.includes('://') && !src.startsWith('/') && !src.startsWith('[project]/')) {
    return root.endsWith('/') ? `${root}${src}` : `${root}/${src}`;
  }
  return src || root;
}

interface FlattenContext {
  sources: string[];
  sourcesContent: (string | null)[];
  hasSourcesContent: boolean;
  sourceIndexByPath: Map<string, number>;
  names: string[];
  nameIndexByValue: Map<string, number>;
  lines: Map<number, DecodedSegment[]>;
  maxLine: number;
}

function addSource(ctx: FlattenContext, resolvedPath: string, content: string | null): number {
  const existing = ctx.sourceIndexByPath.get(resolvedPath);
  if (existing !== undefined) {
    if (content !== null && ctx.sourcesContent[existing] === null) {
      ctx.sourcesContent[existing] = content;
      ctx.hasSourcesContent = true;
    }
    return existing;
  }
  const idx = ctx.sources.length;
  ctx.sources.push(resolvedPath);
  ctx.sourcesContent.push(content);
  if (content !== null) ctx.hasSourcesContent = true;
  ctx.sourceIndexByPath.set(resolvedPath, idx);
  return idx;
}

function addName(ctx: FlattenContext, name: string): number {
  const existing = ctx.nameIndexByValue.get(name);
  if (existing !== undefined) return existing;
  const idx = ctx.names.length;
  ctx.names.push(name);
  ctx.nameIndexByValue.set(name, idx);
  return idx;
}

interface SectionOffset {
  line: number;
  col: number;
}

function isAtOrPast(line: number, col: number, limit: SectionOffset | null): boolean {
  if (!limit) return false;
  return line > limit.line || (line === limit.line && col >= limit.col);
}

function minOffset(a: SectionOffset | null, b: SectionOffset | null): SectionOffset | null {
  if (!a) return b;
  if (!b) return a;
  if (a.line < b.line || (a.line === b.line && a.col <= b.col)) return a;
  return b;
}

function pushSegment(ctx: FlattenContext, genLine: number, seg: DecodedSegment): void {
  let lineArr = ctx.lines.get(genLine);
  if (!lineArr) {
    lineArr = [];
    ctx.lines.set(genLine, lineArr);
    if (genLine > ctx.maxLine) ctx.maxLine = genLine;
  }
  lineArr.push(seg);
}

function appendFlatLeaf(
  ctx: FlattenContext,
  leaf: Record<string, unknown>,
  offsetLine: number,
  offsetCol: number,
  endLimit: SectionOffset | null,
): void {
  if (leaf.version !== 3) {
    throw new Error('Section source map version must be 3.');
  }
  const mappings = leaf.mappings;
  const rawSources = leaf.sources;
  if (typeof mappings !== 'string' || !Array.isArray(rawSources)) {
    throw new Error("Section source map must include string 'mappings' and array 'sources'.");
  }

  const sourceRoot = typeof leaf.sourceRoot === 'string' ? leaf.sourceRoot : '';
  const rawContents = Array.isArray(leaf.sourcesContent) ? leaf.sourcesContent : null;
  const rawNames = Array.isArray(leaf.names) ? leaf.names : [];

  const localToMergedSource = new Int32Array(rawSources.length);
  for (let i = 0; i < rawSources.length; i++) {
    const rawSrc = typeof rawSources[i] === 'string' ? (rawSources[i] as string) : '';
    const content = rawContents && typeof rawContents[i] === 'string' ? (rawContents[i] as string) : null;
    localToMergedSource[i] = addSource(ctx, resolveSourcePath(rawSrc, sourceRoot), content);
  }

  const localToMergedName = new Int32Array(rawNames.length);
  for (let i = 0; i < rawNames.length; i++) {
    const rawName = typeof rawNames[i] === 'string' ? (rawNames[i] as string) : '';
    localToMergedName[i] = addName(ctx, rawName);
  }

  let localLine = 0;
  let localGenCol = 0;
  let sourceIdx = 0;
  let origLine = 0;
  let origCol = 0;
  let nameIdx = 0;

  let pos = 0;
  const len = mappings.length;
  let hasStartOnFirstLine = false;

  while (pos < len) {
    const ch = mappings.charCodeAt(pos);
    if (ch === 59) {
      localLine++;
      localGenCol = 0;
      pos++;
      continue;
    }
    if (ch === 44) {
      pos++;
      continue;
    }

    const d0 = decodeVlq(mappings, pos);
    localGenCol += d0.value;
    pos = d0.next;

    const genLine = offsetLine + localLine;
    const genCol = localLine === 0 ? localGenCol + offsetCol : localGenCol;

    let seg: DecodedSegment;
    if (pos >= len || mappings.charCodeAt(pos) === 44 || mappings.charCodeAt(pos) === 59) {
      seg = { genCol, mapped: false, sourceIdx: -1, origLine: -1, origCol: -1, nameIdx: -1 };
    } else {
      const d1 = decodeVlq(mappings, pos);
      sourceIdx += d1.value;
      pos = d1.next;

      const d2 = decodeVlq(mappings, pos);
      origLine += d2.value;
      pos = d2.next;

      const d3 = decodeVlq(mappings, pos);
      origCol += d3.value;
      pos = d3.next;

      let segName = -1;
      if (pos < len && mappings.charCodeAt(pos) !== 44 && mappings.charCodeAt(pos) !== 59) {
        const d4 = decodeVlq(mappings, pos);
        nameIdx += d4.value;
        pos = d4.next;
        if (nameIdx >= 0 && nameIdx < localToMergedName.length) {
          segName = localToMergedName[nameIdx];
        }
      }

      if (pos < len && mappings.charCodeAt(pos) !== 44 && mappings.charCodeAt(pos) !== 59) {
        throw new Error('Unexpected trailing data in VLQ segment.');
      }

      if (sourceIdx >= 0 && sourceIdx < localToMergedSource.length && origLine >= 0 && origCol >= 0) {
        seg = {
          genCol,
          mapped: true,
          sourceIdx: localToMergedSource[sourceIdx],
          origLine,
          origCol,
          nameIdx: segName,
        };
      } else {
        seg = { genCol, mapped: false, sourceIdx: -1, origLine: -1, origCol: -1, nameIdx: -1 };
      }
    }

    if (pos < len && mappings.charCodeAt(pos) === 44) {
      pos++;
    }

    if (isAtOrPast(genLine, genCol, endLimit)) {
      continue;
    }

    if (localLine === 0 && localGenCol === 0) {
      hasStartOnFirstLine = true;
    }
    pushSegment(ctx, genLine, seg);
  }

  // Terminate an earlier section's mapping on the same line when this mid-line section starts unmapped.
  if (offsetCol > 0 && !hasStartOnFirstLine && !isAtOrPast(offsetLine, offsetCol, endLimit)) {
    pushSegment(ctx, offsetLine, {
      genCol: offsetCol,
      mapped: false,
      sourceIdx: -1,
      origLine: -1,
      origCol: -1,
      nameIdx: -1,
    });
  }
}

function collectSections(
  ctx: FlattenContext,
  mapObj: Record<string, unknown>,
  baseLine: number,
  baseCol: number,
  endLimit: SectionOffset | null,
): void {
  if (mapObj.version !== 3) {
    throw new Error('Section source map version must be 3.');
  }
  const sections = mapObj.sections;
  if (!Array.isArray(sections)) {
    appendFlatLeaf(ctx, mapObj, baseLine, baseCol, endLimit);
    return;
  }

  const parsedSections: Array<{ map: Record<string, unknown>; start: SectionOffset }> = [];
  for (const rawSection of sections) {
    if (!rawSection || typeof rawSection !== 'object') {
      throw new Error('Indexed source map contains an invalid section.');
    }
    const section = rawSection as Record<string, unknown>;
    if (typeof section.url === 'string' && !section.map) {
      throw new Error(`Indexed source map section references external URL '${section.url}', which cannot be flattened.`);
    }
    if (!section.map || typeof section.map !== 'object') {
      throw new Error('Indexed source map section is missing an inline map.');
    }
    const offset = section.offset as Record<string, unknown> | undefined;
    if (
      !offset ||
      typeof offset !== 'object' ||
      typeof offset.line !== 'number' ||
      typeof offset.column !== 'number' ||
      !Number.isInteger(offset.line) ||
      !Number.isInteger(offset.column) ||
      offset.line < 0 ||
      offset.column < 0
    ) {
      throw new Error('Indexed source map section has an invalid offset.');
    }

    const startLine = baseLine + offset.line;
    const startCol = offset.line === 0 ? baseCol + offset.column : offset.column;
    parsedSections.push({
      map: section.map as Record<string, unknown>,
      start: { line: startLine, col: startCol },
    });
  }

  if (
    baseCol > 0 &&
    !isAtOrPast(baseLine, baseCol, endLimit) &&
    (parsedSections.length === 0 ||
      parsedSections[0].start.line > baseLine ||
      parsedSections[0].start.col > baseCol)
  ) {
    pushSegment(ctx, baseLine, {
      genCol: baseCol,
      mapped: false,
      sourceIdx: -1,
      origLine: -1,
      origCol: -1,
      nameIdx: -1,
    });
  }

  for (let i = 0; i < parsedSections.length; i++) {
    const cur = parsedSections[i];
    const nextStart = i + 1 < parsedSections.length ? parsedSections[i + 1].start : null;
    const childLimit = minOffset(endLimit, nextStart);
    collectSections(ctx, cur.map, cur.start.line, cur.start.col, childLimit);
  }
}

function encodeLines(ctx: FlattenContext): string {
  if (ctx.maxLine < 0) return '';

  let prevSource = 0;
  let prevOrigLine = 0;
  let prevOrigCol = 0;
  let prevName = 0;

  const lineStrings = new Array<string>(ctx.maxLine + 1);

  for (let line = 0; line <= ctx.maxLine; line++) {
    const segs = ctx.lines.get(line);
    if (!segs || segs.length === 0) {
      lineStrings[line] = '';
      continue;
    }

    let needsSort = false;
    for (let i = 1; i < segs.length; i++) {
      if (segs[i].genCol < segs[i - 1].genCol) {
        needsSort = true;
        break;
      }
    }
    if (needsSort) {
      segs.sort((a, b) => a.genCol - b.genCol);
    }

    let prevGenCol = 0;
    const encodedSegs = new Array<string>(segs.length);
    for (let i = 0; i < segs.length; i++) {
      const seg = segs[i];
      let s = encodeVlq(seg.genCol - prevGenCol);
      prevGenCol = seg.genCol;
      if (seg.mapped) {
        s += encodeVlq(seg.sourceIdx - prevSource);
        prevSource = seg.sourceIdx;
        s += encodeVlq(seg.origLine - prevOrigLine);
        prevOrigLine = seg.origLine;
        s += encodeVlq(seg.origCol - prevOrigCol);
        prevOrigCol = seg.origCol;
        if (seg.nameIdx >= 0) {
          s += encodeVlq(seg.nameIdx - prevName);
          prevName = seg.nameIdx;
        }
      }
      encodedSegs[i] = s;
    }
    lineStrings[line] = encodedSegs.join(',');
  }

  return lineStrings.join(';');
}

/**
 * Flattens an indexed Source Map v3 (`sections`) into a regular flat v3 map in memory.
 * Non-indexed v3 maps are validated and returned unchanged.
 */
export function flattenSourceMap(raw: Record<string, unknown>): FlattenResult {
  if (!raw || typeof raw !== 'object') {
    return { ok: false, reason: 'Source map is not a JSON object.' };
  }
  if (raw.version !== 3) {
    return { ok: false, reason: 'Source map version must be 3.' };
  }

  if (!('sections' in raw)) {
    if (typeof raw.mappings !== 'string' || !Array.isArray(raw.sources)) {
      return { ok: false, reason: "Source map must include string 'mappings' and array 'sources'." };
    }
    return { ok: true, map: raw as unknown as FlatSourceMap, flattened: false };
  }

  const ctx: FlattenContext = {
    sources: [],
    sourcesContent: [],
    hasSourcesContent: false,
    sourceIndexByPath: new Map(),
    names: [],
    nameIndexByValue: new Map(),
    lines: new Map(),
    maxLine: -1,
  };

  try {
    collectSections(ctx, raw, 0, 0, null);
  } catch (err) {
    return { ok: false, reason: err instanceof Error ? err.message : String(err) };
  }

  const flat: FlatSourceMap = {
    version: 3,
    sources: ctx.sources,
    names: ctx.names,
    mappings: encodeLines(ctx),
  };

  if (typeof raw.file === 'string') flat.file = raw.file;
  if (ctx.hasSourcesContent) flat.sourcesContent = ctx.sourcesContent;
  if (typeof raw.debugId === 'string') flat.debugId = raw.debugId;
  if (typeof raw.debug_id === 'string') flat.debug_id = raw.debug_id;

  return { ok: true, map: flat, flattened: true };
}
