#!/usr/bin/env node
/**
 * shortlist.mjs — zero-token shortlist of the pending inbox (fork search optimization).
 *
 * WHY. The expensive step of career-ops is the full A-H evaluation: every
 * posting loads ~80 KB of mode instructions plus the JD into the model. Upstream
 * already ships three cheap signals, but nothing chains them, so in practice the
 * agent evaluates the inbox top to bottom:
 *
 *   lib/inbox-rank.mjs  title / place / pay fit from config/profile.yml   (no network)
 *   fetch-jd path       full JD text from the ATS's public JSON API      (no tokens)
 *   prescore.mjs        title, requirements-vs-cv.md, domain, comp       (no tokens)
 *
 * This script runs them as one funnel:
 *
 *   1. Rank every pending row of data/pipeline.md by title/place/pay fit.
 *   2. Fetch the JD of the best `--fetch` rows in parallel (polite per-host
 *      limit), detecting closed postings on the way.
 *   3. Pre-score each fetched JD against cv.md and the profile.
 *   4. Print a ranked shortlist: the `--top` roles worth a full AI evaluation,
 *      the closed ones, and the likely discards, each with its reason.
 *
 * It never edits data/pipeline.md, never logs a discard and never calls a model:
 * it recommends, the user (or the agent, with the user) decides. Its only write
 * is data/shortlist.md (skip with --no-write). JD text is untrusted: it is only
 * scored with regexes here, never shown to a model, and every field printed is
 * collapsed to one plain line.
 *
 * Usage:
 *   node shortlist.mjs                 # rank, fetch 40, recommend 10
 *   node shortlist.mjs --top 5 --fetch 25
 *   node shortlist.mjs --no-fetch      # title/place/pay only, no network
 *   node shortlist.mjs --json          # machine-readable result on stdout
 *   node shortlist.mjs --no-write      # do not write data/shortlist.md
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve, sep } from 'node:path';

import { fetchJdViaKnownApi } from './browser-extract.mjs';
import { fetchJdFromPage } from './lib/jd-page-fetch.mjs';
import { fitTargetsFromProfile, scorePosting } from './lib/inbox-rank.mjs';
import { isMainModule } from './lib/is-main-module.mjs';
import { renameSyncWithRetry } from './lib/rename-retry.mjs';
import { entryPosting, pipelineEntries } from './lib/pipeline-md.mjs';
import { loadYaml } from './lib/yaml-document.mjs';
import { getCareerOpsRoot, getProfilePath, resolvePipelinePath } from './path-resolver.mjs';
import { parsePriorityOverrides, prescore, resolveThreshold, sanitizeField } from './prescore.mjs';

export const DEFAULTS = Object.freeze({ fetch: 40, top: 10, concurrency: 6, perHost: 2 });
const LIMITS = Object.freeze({ fetch: 300, top: 100, concurrency: 16 });
const JD_TEXT_CAP = 20_000;
const FETCH_TIMEOUT_MS = 15_000;
/** Weight of the JD-based pre-score in the final rank; the rest is title/place/pay fit. */
export const PRESCORE_WEIGHT = 0.7;

const USAGE = `Usage: node shortlist.mjs [options]

Zero-token shortlist of data/pipeline.md: rank by fit, fetch the best JDs from
the ATS APIs, pre-score them against cv.md, recommend the roles worth a full
AI evaluation. Never edits the inbox.

Options:
  --fetch N        JDs to fetch for the top-ranked rows (default ${DEFAULTS.fetch}, max ${LIMITS.fetch})
  --top N          roles to recommend (default ${DEFAULTS.top}, max ${LIMITS.top})
  --concurrency N  parallel fetches (default ${DEFAULTS.concurrency}, max ${LIMITS.concurrency})
  --no-fetch       skip the network: rank by title/place/pay only
  --json           print the result as JSON
  --no-write       do not write data/shortlist.md
  --help, -h       this message

Defaults can also be set in config/profile.yml under shortlist: {fetch, top, concurrency}.`;

// ── Pure helpers (exported for tests) ───────────────────────────────

/** One-line, length-capped text safe to print in a markdown table. */
export function cell(value, max = 80) {
  const text = sanitizeField(value).replace(/[|`<>]/g, ' ').replace(/\s{2,}/g, ' ').trim();
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

/** @param {string} raw @param {number} fallback @param {number} max */
export function boundedInt(raw, fallback, max) {
  if (raw === undefined || raw === null || raw === '') return fallback;
  const n = Number(raw);
  return Number.isSafeInteger(n) && n >= 0 ? Math.min(n, max) : fallback;
}

/**
 * Pending postings of a pipeline.md text, with the labeled cells scan.mjs writes.
 * @param {string} text
 */
export function pendingPostings(text) {
  const out = [];
  for (const entry of pipelineEntries(text)) {
    if (entry.finished) continue;
    const posting = entryPosting(entry);
    if (!posting) continue;
    const labels = {};
    let pay = '';
    const urlIndex = entry.cells.indexOf(posting.url);
    entry.cells.forEach((value, i) => {
      const m = /^(posted|trust|yrs|note|rank):\s*(.*)$/i.exec(value);
      if (m) labels[m[1].toLowerCase()] = m[2].trim();
      else if (urlIndex === 0 && i === 4 && /\d/.test(value)) pay = value;
    });
    out.push({ ...posting, pay, postedAt: /^\d{4}-\d{2}-\d{2}/.exec(labels.posted ?? '')?.[0] ?? '', rankStamp: labels.rank ?? null, line: entry.index + 1 });
  }
  return out;
}

/** Higher fit first, unknown fit last, newer posting first, file order last. */
export function rankByFit(postings, targets) {
  return postings
    .map((p, index) => ({ ...p, index, fit: scorePosting({ title: p.role, location: p.location, pay: p.pay, rankStamp: p.rankStamp }, targets) }))
    .sort((a, b) => {
      const fa = a.fit?.score ?? -1;
      const fb = b.fit?.score ?? -1;
      if (fa !== fb) return fb - fa;
      if (a.postedAt !== b.postedAt) return (b.postedAt || '') > (a.postedAt || '') ? 1 : -1;
      return a.index - b.index;
    });
}

/**
 * Final score of one row: pre-score dominates when a JD was read.
 * @returns {number|null}
 */
export function finalScore(row) {
  const fit = row.fit?.score;
  const pre = row.prescore?.score;
  if (typeof pre === 'number') {
    return Math.round((PRESCORE_WEIGHT * pre + (1 - PRESCORE_WEIGHT) * (typeof fit === 'number' ? fit : pre)) * 10) / 10;
  }
  return typeof fit === 'number' ? fit : null;
}

/** A pre-score below the threshold WITH evidence against it (prescore's own rule 1 and 2). */
export function isLikelyDiscard(result, threshold) {
  if (!result || result.score >= threshold || !result.dominantNegative) return false;
  // `disabled` only means the pipeline gate is off; the evidence still stands.
  // Every other override (no-evidence, comp-only, priority-list,
  // not-configured, signal-failed) is prescore saying "do not skip this one".
  return result.override == null || result.override === 'disabled';
}

/**
 * Split ranked rows into the three lists the user acts on.
 * @param {Array<object>} rows @param {number} top @param {number} threshold
 */
export function buildShortlist(rows, top, threshold) {
  const closed = rows.filter((r) => r.jd?.closed);
  const discards = rows.filter((r) => !r.jd?.closed && isLikelyDiscard(r.prescore, threshold));
  const candidates = rows
    .filter((r) => !r.jd?.closed && !isLikelyDiscard(r.prescore, threshold))
    .map((r) => ({ ...r, final: finalScore(r) }))
    .sort((a, b) => {
      // A row whose JD was read beats an unread row of equal score: more evidence.
      const fa = a.final ?? -1;
      const fb = b.final ?? -1;
      if (fa !== fb) return fb - fa;
      return Number(Boolean(b.prescore)) - Number(Boolean(a.prescore)) || a.index - b.index;
    });
  // No fit signal and no JD: nothing says it is worth an evaluation. Listed apart
  // so it never fills the top just because the inbox is short.
  const scored = candidates.filter((r) => r.final != null);
  const unknown = candidates.filter((r) => r.final == null);
  return { recommended: scored.slice(0, top), rest: scored.slice(top), unknown, closed, discards };
}

/**
 * Run async tasks with a global limit and a per-host limit.
 * @template T
 * @param {Array<{host: string, run: () => Promise<T>}>} tasks
 * @returns {Promise<T[]>}
 */
export async function pool(tasks, limit, perHost) {
  const results = new Array(tasks.length);
  const active = new Map();
  const waiting = tasks.map((t, i) => ({ ...t, i }));
  let running = 0;
  return new Promise((resolveAll) => {
    if (waiting.length === 0) return resolveAll(results);
    let done = 0;
    const pump = () => {
      for (let k = 0; k < waiting.length && running < limit;) {
        const task = waiting[k];
        if ((active.get(task.host) ?? 0) >= perHost) { k++; continue; }
        waiting.splice(k, 1);
        running++;
        active.set(task.host, (active.get(task.host) ?? 0) + 1);
        Promise.resolve().then(task.run).then(
          (value) => { results[task.i] = value; },
          (err) => { results[task.i] = { error: String(err?.message ?? err) }; },
        ).finally(() => {
          running--;
          active.set(task.host, active.get(task.host) - 1);
          if (++done === tasks.length) resolveAll(results);
          else pump();
        });
      }
    };
    pump();
  });
}

function hostOf(url) {
  try { return new URL(url).hostname.toLowerCase(); } catch { return ''; }
}

/** A `local:jds/x.md` ref, read only from DATA_ROOT/jds. */
function readLocalJd(ref, dataRoot) {
  const name = ref.slice('local:jds/'.length);
  const base = resolve(dataRoot, 'jds');
  const file = resolve(base, name);
  if (!file.startsWith(base + sep) || !existsSync(file)) return null;
  return { text: readFileSync(file, 'utf-8').slice(0, JD_TEXT_CAP), method: 'local' };
}

/** @returns {Promise<{text?: string, closed?: boolean, evidence?: string, method?: string}|null>} */
async function fetchJd(url) {
  const result = (await fetchJdViaKnownApi(url, JD_TEXT_CAP, FETCH_TIMEOUT_MS)) ?? (await fetchJdFromPage(url, JD_TEXT_CAP, FETCH_TIMEOUT_MS));
  if (!result) return null;
  if (result.closed) return { closed: true, evidence: result.evidence, method: result.method };
  const header = result.title && result.method !== 'ld+json' ? `${result.title}\n\n` : '';
  return { text: header + String(result.text ?? ''), method: result.method };
}

// ── Rendering ───────────────────────────────────────────────────────

const fmt = (n) => (typeof n === 'number' ? n.toFixed(1) : '–');

function why(row) {
  const parts = [];
  if (row.fit?.reason) parts.push(row.fit.reason);
  if (row.prescore?.dominantNegative) parts.push(`${row.prescore.dominantNegative.signal}: ${row.prescore.dominantNegative.reason}`);
  else if (row.prescore) parts.push('JD sin señales en contra');
  else if (row.jdStatus) parts.push(row.jdStatus);
  return cell(parts.join(' · '), 140);
}

export function renderMarkdown(result, generatedAt) {
  const { recommended, rest, closed, discards, stats } = result;
  const lines = [
    '# Shortlist',
    '',
    `Generado: ${generatedAt} UTC · pendientes: ${stats.pending} · JDs leídas: ${stats.fetched} · sin tokens de IA`,
    '',
    `## Evaluar primero (${recommended.length})`,
    '',
    'Pasa estas a `/career-ops pipeline` o `/career-ops {url}`. Puntaje 0-5: 70% pre-score de la JD + 30% encaje título/lugar/salario.',
    '',
    '| # | Puntaje | Empresa | Rol | Lugar | Por qué | URL |',
    '|---|---------|---------|-----|-------|---------|-----|',
    ...recommended.map((r, i) => `| ${i + 1} | ${fmt(r.final)}${r.prescore ? '' : ' (sin JD)'} | ${cell(r.company, 40)} | ${cell(r.role, 60)} | ${cell(r.location, 30)} | ${why(r)} | ${cell(r.url, 200)} |`),
    '',
  ];
  if (discards.length) {
    lines.push(`## Probables descartes (${discards.length})`, '', 'El pre-score encontró evidencia en contra. Nada se marcó: revísalas si quieres.', '');
    lines.push(...discards.map((r) => `- ${fmt(r.prescore.score)} · ${cell(r.company, 40)} · ${cell(r.role, 60)} · ${why(r)} · ${cell(r.url, 200)}`), '');
  }
  if (closed.length) {
    lines.push(`## Ya cerradas (${closed.length})`, '', 'La propia oferta dice que está cerrada: no gastes una evaluación en ellas.', '');
    lines.push(...closed.map((r) => `- ${cell(r.company, 40)} · ${cell(r.role, 60)} · ${cell(r.jd.evidence ?? 'closed', 80)} · ${cell(r.url, 200)}`), '');
  }
  if (rest.length) lines.push(`Otras ${rest.length} pendientes quedan por debajo del corte.`, '');
  if (result.unknown?.length) {
    lines.push(`## Sin datos para puntuar (${result.unknown.length})`, '', 'El título no coincide con tus roles objetivo y no se pudo leer la JD. Míralas por encima o ajusta target_roles en config/profile.yml.', '');
    lines.push(...result.unknown.map((r) => `- ${cell(r.company, 40)} · ${cell(r.role, 60)} · ${cell(r.url, 200)}`), '');
  }
  return lines.join('\n');
}

// ── Main ────────────────────────────────────────────────────────────

function readText(path) {
  try { return existsSync(path) ? readFileSync(path, 'utf-8') : ''; } catch { return ''; }
}

function flag(args, name) {
  const i = args.indexOf(name);
  return i === -1 ? undefined : args[i + 1];
}

export async function run(args = process.argv.slice(2), { fetcher = fetchJd, now = new Date() } = {}) {
  const known = new Set(['--fetch', '--top', '--concurrency', '--no-fetch', '--json', '--no-write', '--help', '-h']);
  const valued = new Set(['--fetch', '--top', '--concurrency']);
  for (let i = 0; i < args.length; i++) {
    if (!known.has(args[i])) throw Object.assign(new Error(`unknown option: ${args[i]}\n\n${USAGE}`), { usage: true });
    if (valued.has(args[i])) {
      if (args[i + 1] === undefined || !/^\d+$/.test(args[i + 1])) throw Object.assign(new Error(`${args[i]} expects a whole number`), { usage: true });
      i++;
    }
  }
  if (args.includes('--help') || args.includes('-h')) return { help: USAGE };

  const dataRoot = getCareerOpsRoot();
  let profile = null;
  try { profile = loadYaml(readText(getProfilePath())) || null; } catch { profile = null; }
  if (profile && (typeof profile !== 'object' || Array.isArray(profile))) profile = null;
  const conf = profile?.shortlist && typeof profile.shortlist === 'object' ? profile.shortlist : {};
  const opts = {
    fetch: args.includes('--no-fetch') ? 0 : boundedInt(flag(args, '--fetch') ?? conf.fetch, DEFAULTS.fetch, LIMITS.fetch),
    top: boundedInt(flag(args, '--top') ?? conf.top, DEFAULTS.top, LIMITS.top),
    concurrency: Math.max(1, boundedInt(flag(args, '--concurrency') ?? conf.concurrency, DEFAULTS.concurrency, LIMITS.concurrency)),
  };

  const pipelinePath = resolvePipelinePath(dataRoot);
  const pipelineText = readText(pipelinePath);
  const cvText = readText(join(dataRoot, 'cv.md'));
  const priorityCompanies = parsePriorityOverrides(readText(join(dataRoot, 'modes', '_brief.md')));
  const threshold = resolveThreshold(profile, null);
  const targets = fitTargetsFromProfile(profile);

  const ranked = rankByFit(pendingPostings(pipelineText), targets);
  const toFetch = ranked.slice(0, opts.fetch);

  const outcomes = await pool(toFetch.map((row) => ({
    host: row.url.startsWith('local:') ? 'local' : hostOf(row.url),
    run: () => (row.url.startsWith('local:') ? readLocalJd(row.url, dataRoot) : fetcher(row.url)),
  })), opts.concurrency, DEFAULTS.perHost);

  let fetched = 0;
  toFetch.forEach((row, i) => {
    const jd = outcomes[i];
    if (!jd || jd.error) { row.jdStatus = 'JD no disponible vía API (revisar a mano)'; return; }
    row.jd = { closed: Boolean(jd.closed), evidence: jd.evidence, method: jd.method };
    if (jd.closed || !jd.text) return;
    fetched++;
    try {
      row.prescore = prescore({ jdText: jd.text, cvText, profile, title: row.role || null, company: row.company || null, priorityCompanies, threshold });
    } catch (err) {
      row.jdStatus = `pre-score falló (${cell(err?.message ?? err, 60)})`;
    }
  });

  const result = { ...buildShortlist(ranked, opts.top, threshold), stats: { pending: ranked.length, fetched, threshold, ...opts } };
  const markdown = renderMarkdown(result, now.toISOString().slice(0, 16).replace('T', ' '));

  let written = null;
  if (!args.includes('--no-write') && ranked.length > 0) {
    const out = join(dataRoot, 'data', 'shortlist.md');
    mkdirSync(dirname(out), { recursive: true });
    const tmp = `${out}.${process.pid}.tmp`;
    writeFileSync(tmp, `${markdown}\n`);
    renameSyncWithRetry(tmp, out);
    written = out;
  }
  return { result, markdown, written, pipelinePath };
}

function toJson(result) {
  const slim = (r) => ({
    url: r.url, company: cell(r.company, 120), role: cell(r.role, 160), location: cell(r.location, 80),
    final: r.final ?? finalScore(r), fit: r.fit?.score ?? null, prescore: r.prescore?.score ?? null,
    reason: why(r), closed: Boolean(r.jd?.closed), line: r.line,
  });
  return {
    stats: result.stats,
    recommended: result.recommended.map(slim),
    discards: result.discards.map(slim),
    closed: result.closed.map(slim),
    rest: result.rest.length,
    unknown: result.unknown.map(slim),
  };
}

if (isMainModule(import.meta.url)) {
  const args = process.argv.slice(2);
  run(args).then((out) => {
    if (out.help) { console.log(out.help); return; }
    if (out.result.stats.pending === 0) {
      console.log(`No hay postulaciones pendientes en ${out.pipelinePath}. Corre primero: node scan.mjs`);
      return;
    }
    if (args.includes('--json')) console.log(JSON.stringify(toJson(out.result), null, 2));
    else {
      console.log(out.markdown);
      if (out.written) console.log(`\nGuardado en ${out.written}`);
    }
  }).catch((err) => {
    console.error(`shortlist: ${err?.message ?? err}`);
    process.exitCode = err?.usage ? 1 : 2;
  });
}
