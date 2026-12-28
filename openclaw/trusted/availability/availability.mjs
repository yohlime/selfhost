#!/usr/bin/env node
// Trusted availability evaluator for OpenClaw scheduled condition triggers.
// Production executable/data live under the read-only trusted mount; mutable
// override data is read as bounded JSON from Main's workspace. No dynamic
// imports, child processes, environment path overrides, or cache publication.
import fs from 'node:fs';
import path from 'node:path';
import { TextDecoder } from 'node:util';
import { fileURLToPath } from 'node:url';

export const TZ = 'Asia/Manila';
export const QUIET = Object.freeze({ startH: 22, endH: 7 });
export const MAX_JSON_BYTES = 64 * 1024;

export const PRODUCTION_PATHS = Object.freeze({
  trustedDir: '/opt/openclaw-trusted/availability',
  holidays: '/opt/openclaw-trusted/availability/holidays-ph.json',
  overridesDir: '/home/node/.openclaw/workspace/scripts',
  overrides: '/home/node/.openclaw/workspace/scripts/availability-overrides.json',
});

const HOLIDAYS_SCHEMA = 'ph-national-holidays.v1';
const OVERRIDES_SCHEMA = 'availability-overrides.v1';
const ALLOWED_TYPES = new Set(['vacation', 'ooo', 'focus']);
const ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const TIMESTAMP_RE = /^(\d{4}-\d{2}-\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d{1,9})?(Z|[+-]\d{2}:\d{2})$/;

function invalid(label, message) {
  throw new Error(`${label}: ${message}`);
}

function isPlainRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function hasOwn(obj, key) {
  return Object.prototype.hasOwnProperty.call(obj, key);
}

function exactKeys(obj, required, optional, label) {
  if (!isPlainRecord(obj)) invalid(label, 'must be an object');
  const allowed = new Set([...required, ...optional]);
  for (const key of Object.keys(obj)) {
    if (!allowed.has(key)) invalid(label, `unexpected field ${key}`);
  }
  for (const key of required) {
    if (!hasOwn(obj, key)) invalid(label, `missing field ${key}`);
  }
}

/** Strict JSON parser: rejects duplicate keys, non-finite numbers, control characters, and trailing data. */
export function parseStrictJson(text, label = 'JSON') {
  if (typeof text !== 'string') invalid(label, 'must be text');
  let pos = 0;
  const fail = () => invalid(label, 'invalid JSON');

  function ws() {
    while (pos < text.length) {
      const c = text.charCodeAt(pos);
      if (c === 0x20 || c === 0x09 || c === 0x0a || c === 0x0d) pos++;
      else break;
    }
  }
  function parseString() {
    if (text[pos] !== '"') fail();
    pos++;
    let out = '';
    while (pos < text.length) {
      const c = text[pos++];
      if (c === '"') return out;
      if (c.charCodeAt(0) < 0x20) fail();
      if (c === '\\') {
        if (pos >= text.length) fail();
        const e = text[pos++];
        if (e === '"' || e === '\\' || e === '/') out += e;
        else if (e === 'b') out += '\b';
        else if (e === 'f') out += '\f';
        else if (e === 'n') out += '\n';
        else if (e === 'r') out += '\r';
        else if (e === 't') out += '\t';
        else if (e === 'u') {
          const hex = text.slice(pos, pos + 4);
          if (!/^[0-9a-fA-F]{4}$/.test(hex)) fail();
          out += String.fromCharCode(Number.parseInt(hex, 16));
          pos += 4;
        } else fail();
      } else {
        out += c;
      }
    }
    fail();
  }
  function parseNumber() {
    const match = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/.exec(text.slice(pos));
    if (!match) fail();
    const token = match[0];
    pos += token.length;
    const number = Number(token);
    if (!Number.isFinite(number)) fail();
    return number;
  }
  function parseValue(depth) {
    if (depth > 64) fail();
    ws();
    const c = text[pos];
    if (c === '"') return parseString();
    if (c === '{') return parseObject(depth + 1);
    if (c === '[') return parseArray(depth + 1);
    if (text.startsWith('true', pos)) { pos += 4; return true; }
    if (text.startsWith('false', pos)) { pos += 5; return false; }
    if (text.startsWith('null', pos)) { pos += 4; return null; }
    if (c === '-' || (c >= '0' && c <= '9')) return parseNumber();
    fail();
  }
  function parseArray(depth) {
    pos++;
    const out = [];
    ws();
    if (text[pos] === ']') { pos++; return out; }
    for (;;) {
      out.push(parseValue(depth));
      ws();
      const c = text[pos++];
      if (c === ']') return out;
      if (c !== ',') fail();
      ws();
    }
  }
  function parseObject(depth) {
    pos++;
    const out = Object.create(null);
    ws();
    if (text[pos] === '}') { pos++; return out; }
    for (;;) {
      ws();
      const key = parseString();
      if (hasOwn(out, key)) fail();
      ws();
      if (text[pos++] !== ':') fail();
      out[key] = parseValue(depth);
      ws();
      const c = text[pos++];
      if (c === '}') return out;
      if (c !== ',') fail();
      ws();
    }
  }

  const value = parseValue(0);
  ws();
  if (pos !== text.length) fail();
  return value;
}

function isLeapYear(year) {
  return year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
}

function daysInMonth(year, month) {
  if (month === 2) return isLeapYear(year) ? 29 : 28;
  if ([4, 6, 9, 11].includes(month)) return 30;
  return 31;
}

function requireCanonicalDate(value, label) {
  if (typeof value !== 'string' || !DATE_RE.test(value)) invalid(label, 'must be a canonical YYYY-MM-DD date');
  const year = Number(value.slice(0, 4));
  const month = Number(value.slice(5, 7));
  const day = Number(value.slice(8, 10));
  if (year < 1 || year > 9999 || month < 1 || month > 12 || day < 1 || day > daysInMonth(year, month)) {
    invalid(label, 'is not a valid calendar date');
  }
  return value;
}

function nextDay(date) {
  let year = Number(date.slice(0, 4));
  let month = Number(date.slice(5, 7));
  let day = Number(date.slice(8, 10));
  day++;
  if (day > daysInMonth(year, month)) {
    day = 1;
    month++;
    if (month > 12) { month = 1; year++; }
  }
  if (year > 9999) invalid('expiry', 'date is out of range');
  return `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

function canonicalExpiry(endInclusive) {
  return `${nextDay(endInclusive)}T00:00:00+08:00`;
}

function requireTimestamp(value, label) {
  if (typeof value !== 'string') invalid(label, 'must be an ISO timestamp with timezone');
  const match = TIMESTAMP_RE.exec(value);
  if (!match) invalid(label, 'must be an ISO timestamp with timezone');
  requireCanonicalDate(match[1], label);
  const hour = Number(match[2]), minute = Number(match[3]), second = Number(match[4]);
  if (hour > 23 || minute > 59 || second > 59) invalid(label, 'has an invalid time');
  if (match[5] !== 'Z') {
    const off = match[5].slice(1).split(':').map(Number);
    if (off[0] > 23 || off[1] > 59) invalid(label, 'has an invalid timezone offset');
  }
  if (!Number.isFinite(Date.parse(value))) invalid(label, 'is not a valid timestamp');
  return value;
}

export function validateHolidaysDocument(raw) {
  const label = 'holidays-ph.json';
  if (!isPlainRecord(raw)) invalid(label, 'must be an object');
  exactKeys(raw, new Set(['schema', 'provenance', 'holidays']), new Set(), label);
  if (raw.schema !== HOLIDAYS_SCHEMA) invalid(label, 'schema mismatch');
  if (!isPlainRecord(raw.provenance)) invalid(label, 'provenance must be an object');
  if (!isPlainRecord(raw.holidays)) invalid(label, 'holidays must be an object');

  const provenance = {};
  for (const key of Object.keys(raw.provenance)) {
    if (key === 'note') {
      if (typeof raw.provenance.note !== 'string') invalid(label, 'provenance.note must be text');
      provenance.note = raw.provenance.note;
      continue;
    }
    if (!/^\d{4}$/.test(key)) invalid(label, 'provenance has an unexpected field');
    const entry = raw.provenance[key];
    exactKeys(entry, new Set(['source', 'url', 'verified_at']), new Set(), `${label} provenance[${key}]`);
    if (typeof entry.source !== 'string' || !entry.source.trim()) invalid(label, 'provenance.source must be non-empty');
    if (typeof entry.url !== 'string' || !entry.url.trim()) invalid(label, 'provenance.url must be non-empty');
    requireCanonicalDate(entry.verified_at, `${label} provenance[${key}].verified_at`);
    provenance[key] = { source: entry.source, url: entry.url, verified_at: entry.verified_at };
  }

  const holidays = {};
  for (const year of Object.keys(raw.holidays)) {
    if (!/^\d{4}$/.test(year)) invalid(label, 'holiday year key is invalid');
    if (!hasOwn(provenance, year)) invalid(label, `holiday year ${year} lacks provenance`);
    const entry = raw.holidays[year];
    exactKeys(entry, new Set(['regular', 'special_nonworking']), new Set(), `${label} holidays[${year}]`);
    const seen = new Set();
    const normalized = {};
    for (const field of ['regular', 'special_nonworking']) {
      if (!Array.isArray(entry[field])) invalid(label, `${field} must be an array`);
      normalized[field] = entry[field].map((date, index) => {
        const checked = requireCanonicalDate(date, `${label} holidays[${year}].${field}[${index}]`);
        if (!checked.startsWith(`${year}-`)) invalid(label, 'holiday date does not match its year');
        if (seen.has(checked)) invalid(label, 'duplicate or overlapping holiday date');
        seen.add(checked);
        return checked;
      });
    }
    holidays[year] = normalized;
  }
  return { schema: HOLIDAYS_SCHEMA, provenance, holidays };
}

function requireText(value, label, nonempty = false) {
  if (typeof value !== 'string' || (nonempty && !value.trim())) invalid(label, nonempty ? 'must be non-empty text' : 'must be text');
  return value;
}

export function validateOverridesDocument(raw) {
  const label = 'availability-overrides.json';
  if (!isPlainRecord(raw)) invalid(label, 'must be an object');
  exactKeys(raw, new Set(['schema', 'tz', 'overrides']), new Set(), label);
  if (raw.schema !== OVERRIDES_SCHEMA) invalid(label, 'schema mismatch');
  if (raw.tz !== TZ) invalid(label, `tz must be ${TZ}`);
  if (!Array.isArray(raw.overrides)) invalid(label, 'overrides must be an array');

  const required = new Set(['id', 'type', 'start', 'end_inclusive', 'expires_at', 'source', 'created_at']);
  const optional = new Set(['start_note', 'note']);
  const normalized = [];
  const seenIds = new Set();
  const intervals = [];

  raw.overrides.forEach((item, index) => {
    const at = `${label} overrides[${index}]`;
    exactKeys(item, required, optional, at);
    if (typeof item.id !== 'string' || !ID_RE.test(item.id)) invalid(at, 'id is invalid');
    if (seenIds.has(item.id)) invalid(at, 'duplicate override id');
    seenIds.add(item.id);
    if (typeof item.type !== 'string' || !ALLOWED_TYPES.has(item.type)) invalid(at, 'type is invalid');
    const start = item.start === null ? null : requireCanonicalDate(item.start, `${at}.start`);
    const end = requireCanonicalDate(item.end_inclusive, `${at}.end_inclusive`);
    if (start !== null && start > end) invalid(at, 'start must not be after end_inclusive');
    if (typeof item.expires_at !== 'string' || item.expires_at !== canonicalExpiry(end)) {
      invalid(at, 'expires_at must be the canonical expiry after end_inclusive');
    }
    requireText(item.source, `${at}.source`, true);
    requireTimestamp(item.created_at, `${at}.created_at`);
    if (hasOwn(item, 'note')) requireText(item.note, `${at}.note`);
    if (hasOwn(item, 'start_note')) requireText(item.start_note, `${at}.start_note`);

    const out = {
      id: item.id,
      type: item.type,
      start,
      end_inclusive: end,
      expires_at: item.expires_at,
      source: item.source,
      created_at: item.created_at,
    };
    if (hasOwn(item, 'start_note')) out.start_note = item.start_note;
    if (hasOwn(item, 'note')) out.note = item.note;
    normalized.push(out);
    intervals.push({ start: start ?? '0000-01-01', end, label: item.id });
  });

  intervals.sort((a, b) => (a.start < b.start ? -1 : a.start > b.start ? 1 : a.end < b.end ? -1 : a.end > b.end ? 1 : 0));
  for (let i = 1; i < intervals.length; i++) {
    if (intervals[i].start <= intervals[i - 1].end) invalid(label, 'overlapping overrides');
  }
  return { schema: OVERRIDES_SCHEMA, tz: TZ, overrides: normalized };
}

function assertSafeDirectoryChain(directory) {
  const resolved = path.resolve(directory);
  const root = path.parse(resolved).root;
  const parts = resolved.slice(root.length).split(path.sep).filter(Boolean);
  let current = root;
  for (const part of parts) {
    current = path.join(current, part);
    let stat;
    try {
      stat = fs.lstatSync(current);
    } catch {
      invalid('trusted input', 'parent directory is missing or unreadable');
    }
    if (stat.isSymbolicLink() || !stat.isDirectory()) invalid('trusted input', 'parent path must contain only real directories');
  }
}

/**
 * Read one bounded JSON file from an exact trusted parent directory.
 * Uses an O_NOFOLLOW fd under a pinned directory and enforces the byte limit
 * while reading. Test fixtures call this with temporary paths; the production
 * entrypoint uses only PRODUCTION_PATHS and never accepts path overrides.
 */
export function readJsonFile(filePath, { allowedDir, allowedName, maxBytes = MAX_JSON_BYTES, label = 'trusted input' } = {}) {
  if (typeof filePath !== 'string' || typeof allowedDir !== 'string' || typeof allowedName !== 'string') {
    invalid(label, 'invalid file configuration');
  }
  const dir = path.resolve(allowedDir);
  const file = path.resolve(filePath);
  if (path.dirname(file) !== dir || path.basename(file) !== allowedName) {
    invalid(label, 'path is outside the fixed location');
  }
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1 || maxBytes > MAX_JSON_BYTES) {
    invalid(label, 'invalid size limit');
  }
  assertSafeDirectoryChain(dir);

  let dirFd;
  let fd;
  try {
    const dirFlags = fs.constants.O_RDONLY | (fs.constants.O_DIRECTORY ?? 0) | (fs.constants.O_NOFOLLOW ?? 0);
    try {
      dirFd = fs.openSync(dir, dirFlags);
    } catch {
      invalid(label, 'parent directory cannot be opened safely');
    }
    const dirStat = fs.fstatSync(dirFd);
    if (!dirStat.isDirectory()) invalid(label, 'parent is not a directory');

    const openPath = process.platform === 'linux'
      ? `/proc/self/fd/${dirFd}/${allowedName}`
      : file;
    const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0);
    try {
      fd = fs.openSync(openPath, flags);
    } catch {
      invalid(label, 'missing, unreadable, symlinked, or special file');
    }
    const initial = fs.fstatSync(fd);
    if (!initial.isFile()) invalid(label, 'must be a regular file');
    if (initial.nlink > 1) invalid(label, 'hard-linked file is not allowed');
    if (initial.size > maxBytes) invalid(label, 'exceeds size limit');

    const chunks = [];
    const buffer = Buffer.allocUnsafe(16 * 1024);
    let total = 0;
    for (;;) {
      let count;
      try {
        count = fs.readSync(fd, buffer, 0, buffer.length, null);
      } catch {
        invalid(label, 'read failed');
      }
      if (count === 0) break;
      total += count;
      if (total > maxBytes) invalid(label, 'exceeds size limit');
      chunks.push(Buffer.from(buffer.subarray(0, count)));
    }
    const after = fs.fstatSync(fd);
    if (!after.isFile()) invalid(label, 'must remain a regular file');
    if (after.nlink > 1) invalid(label, 'hard-linked file is not allowed');
    assertSafeDirectoryChain(dir);

    const bytes = Buffer.concat(chunks, total);
    let text;
    try {
      text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
    } catch {
      invalid(label, 'file is not valid UTF-8');
    }
    return parseStrictJson(text, label);
  } finally {
    if (fd !== undefined) { try { fs.closeSync(fd); } catch { /* ignore */ } }
    if (dirFd !== undefined) { try { fs.closeSync(dirFd); } catch { /* ignore */ } }
  }
}

function loadDocumentsFrom({ holidaysPath, overridesPath, holidaysDir, overridesDir }) {
  const holidaysRaw = readJsonFile(holidaysPath, {
    allowedDir: holidaysDir,
    allowedName: 'holidays-ph.json',
    label: 'holidays-ph.json',
  });
  const overridesRaw = readJsonFile(overridesPath, {
    allowedDir: overridesDir,
    allowedName: 'availability-overrides.json',
    label: 'availability-overrides.json',
  });
  return {
    holidays: validateHolidaysDocument(holidaysRaw),
    overrides: validateOverridesDocument(overridesRaw),
  };
}

function loadProductionDocuments() {
  // Production code path is intentionally fixed; no env, CLI, or caller paths.
  return loadDocumentsFrom({
    holidaysPath: PRODUCTION_PATHS.holidays,
    overridesPath: PRODUCTION_PATHS.overrides,
    holidaysDir: PRODUCTION_PATHS.trustedDir,
    overridesDir: PRODUCTION_PATHS.overridesDir,
  });
}

/**
 * Test-only fixture loader. Every path/root is explicit; the production
 * entrypoint above never calls this and never accepts injection.
 */
export function loadAvailabilityFixture({ holidaysPath, overridesPath, holidaysDir, overridesDir } = {}) {
  if ([holidaysPath, overridesPath, holidaysDir, overridesDir].some((value) => typeof value !== 'string')) {
    invalid('fixture configuration', 'requires explicit holidaysPath, overridesPath, holidaysDir, overridesDir');
  }
  return loadDocumentsFrom({ holidaysPath, overridesPath, holidaysDir, overridesDir });
}

function manilaParts(date) {
  const formatter = new Intl.DateTimeFormat('en-CA', {
    timeZone: TZ,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  });
  const parts = Object.fromEntries(formatter.formatToParts(date).map((x) => [x.type, x.value]));
  return {
    date: `${parts.year}-${parts.month}-${parts.day}`,
    hour: Number(parts.hour) % 24,
    minute: Number(parts.minute),
  };
}

export function statusFor(state) {
  // What gated work nudges need: available + workday outside quiet hours.
  return Boolean(state.user_available && state.workday && !state.quiet_hours);
}

export function evaluateAvailability(now, holidaysRaw, overridesRaw) {
  if (!(now instanceof Date) || !Number.isFinite(now.getTime())) invalid('evaluation instant', 'must be a valid Date');
  const holidays = validateHolidaysDocument(holidaysRaw);
  const overrides = validateOverridesDocument(overridesRaw);
  const { date, hour } = manilaParts(now);

  let uncertainty = null;
  const year = date.slice(0, 4);
  const holidayYear = hasOwn(holidays.holidays, year) ? holidays.holidays[year] : null;
  const isHoliday = holidayYear
    ? holidayYear.regular.includes(date) || holidayYear.special_nonworking.includes(date)
    : null;
  if (isHoliday === null) uncertainty = 'holiday_source_unverified';
  const provenance = hasOwn(holidays.provenance, year) ? holidays.provenance[year] : null;
  if (!provenance) throw new Error('holiday provenance is unavailable');

  const dow = new Date(`${date}T12:00:00+08:00`).getDay();
  const isWeekend = dow === 0 || dow === 6;
  const isQuiet = hour >= QUIET.startH || hour < QUIET.endH;

  let active = null;
  for (const override of overrides.overrides) {
    const startOk = !override.start || date >= override.start;
    const endOk = date <= override.end_inclusive;
    if (startOk && endOk) { active = override; break; }
  }
  const userAvailable = !active;
  let status;
  let reason;
  if (active) { status = active.type; reason = `override:${active.id}`; }
  else if (isHoliday) { status = 'holiday'; reason = 'national_holiday'; }
  else if (isWeekend) { status = 'weekend'; reason = 'weekend'; }
  else if (isQuiet) { status = 'quiet_hours'; reason = 'quiet_hours'; }
  else { status = 'available'; reason = 'available'; }

  const workday = !isWeekend && !isHoliday;
  return {
    schema: 'openclaw.availability.v1',
    as_of: now.toISOString(),
    tz: TZ,
    status,
    reason,
    user_available: userAvailable,
    override: active
      ? { type: active.type, end_inclusive: active.end_inclusive, expires_at: active.expires_at, id: active.id }
      : null,
    workday,
    holiday: isHoliday,
    quiet_hours: isQuiet,
    personal_continue: true,
    uncertainty,
    holidays_provenance: `${provenance.source} (verified ${provenance.verified_at})`,
  };
}

function main() {
  const args = process.argv.slice(2);
  let at = null;
  let check = null;
  let from = null;
  let to = null;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--at') at = args[++i];
    else if (args[i] === '--check') check = args[++i];
    else if (args[i] === '--from') from = args[++i];
    else if (args[i] === '--to') to = args[++i];
    else if (args[i] === '--write') {
      console.error('availability caches are not published; --write was removed');
      process.exit(2);
    }
  }
  let now;
  if (at) {
    now = new Date(at);
    if (!Number.isFinite(now.getTime())) {
      console.error('bad --at');
      process.exit(2);
    }
  } else {
    now = new Date();
  }
  let state;
  try {
    const docs = loadProductionDocuments();
    state = evaluateAvailability(now, docs.holidays, docs.overrides);
  } catch (error) {
    console.error(JSON.stringify({
      error: 'authoritative_input_malformed_or_missing',
      detail: error instanceof Error ? error.message : 'invalid authoritative input',
    }));
    process.exit(2);
  }
  if (check === 'work' || check === 'workday') {
    const fire = statusFor(state);
    console.log(JSON.stringify({ fire, status: state.status, workday: state.workday, reason: state.reason }));
    process.exit(fire ? 0 : 1);
  }
  if (check === 'window') {
    const date = manilaParts(now).date;
    const inWindow = Boolean(from && to && date >= from && date <= to);
    const fire = inWindow && state.user_available && !state.quiet_hours;
    console.log(JSON.stringify({ fire, date, window: [from, to], status: state.status }));
    process.exit(fire ? 0 : 1);
  }
  console.log(JSON.stringify(state, null, 1));
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
