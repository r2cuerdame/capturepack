#!/usr/bin/env node
import { existsSync, readFileSync, statSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

export const KINDS = ['video', 'image', 're-edit']
export const LIMIT_MS = 5000
export const LOG_FILES = ['main.5.log', 'main.4.log', 'main.3.log', 'main.2.log', 'main.1.log', 'main.log']

const LATENCY_MARK = '[capture] latency '
const LATENCY_LINE = /\[capture\] latency (\S+) — (.+)$/u
const HANDS_OFF = /(?:^|;\s*)hands-off ([0-9]+) ms(?:;|$)/u
const WAITED = /(?:^|;\s*)waited on user ([0-9]+) ms(?:;|$)/u
const CLOSED = [
  { kind: 're-edit', pattern: /\[capture\] re-edit editor closed: (\S+)/u },
  { kind: 'image', pattern: /\[image\] editor closed: (\S+)/u },
  { kind: 'video', pattern: /\[capture\] editor closed: (\S+)/u },
]

export function percentile(values, fraction) {
  if (values.length === 0) return null
  const sorted = [...values].sort((left, right) => left - right)
  const position = Math.max(0, Math.min(sorted.length - 1, (sorted.length - 1) * fraction))
  const lowerIndex = Math.floor(position)
  const upperIndex = Math.ceil(position)
  const lower = sorted[lowerIndex]
  const upper = sorted[upperIndex]
  if (lower === undefined || upper === undefined) return null
  if (lowerIndex === upperIndex) return lower
  return lower + (upper - lower) * (position - lowerIndex)
}

function emptyKind() {
  return { handsOffMs: [], waitedOnUser: 0, refused: 0, refusedReasons: {}, editorNeverVisible: 0, closed: {} }
}

function stats(values) {
  const round = (value) => (value === null ? null : Math.round(value))
  const over = values.filter((value) => value > LIMIT_MS).length
  return {
    measured: values.length,
    medianMs: round(percentile(values, 0.5)),
    p90Ms: round(percentile(values, 0.9)),
    maxMs: values.length === 0 ? null : Math.max(...values),
    overLimit: over,
    overLimitRatio: values.length === 0 ? null : Number((over / values.length).toFixed(4)),
  }
}

function parseLatency(line, kinds) {
  const match = LATENCY_LINE.exec(line)
  if (!match || !KINDS.includes(match[1])) return false
  const entry = kinds[match[1]]
  const body = match[2]
  if (body.startsWith('refused: ')) {
    const reason = body.slice('refused: '.length).trim()
    if (reason === '') return false
    entry.refused += 1
    entry.refusedReasons[reason] = (entry.refusedReasons[reason] ?? 0) + 1
    return true
  }
  if (/(?:^|;\s*)hands-off unmeasured\b/u.test(body)) {
    entry.editorNeverVisible += 1
    return true
  }
  const handsOff = HANDS_OFF.exec(body)
  if (!handsOff) return false
  entry.handsOffMs.push(Number(handsOff[1]))
  if (WAITED.test(body)) entry.waitedOnUser += 1
  return true
}

export function summarizeLogTexts(logs) {
  const kinds = Object.fromEntries(KINDS.map((kind) => [kind, emptyKind()]))
  let malformed = 0
  for (const { text } of logs) {
    for (const line of text.split(/\r?\n/u)) {
      if (line.includes(LATENCY_MARK)) {
        if (!parseLatency(line, kinds)) malformed += 1
        continue
      }
      for (const { kind, pattern } of CLOSED) {
        const closed = pattern.exec(line)
        if (closed) {
          kinds[kind].closed[closed[1]] = (kinds[kind].closed[closed[1]] ?? 0) + 1
          break
        }
      }
    }
  }
  const all = KINDS.flatMap((kind) => kinds[kind].handsOffMs)
  return {
    files: logs.map((log) => log.name),
    limitMs: LIMIT_MS,
    measured: all.length > 0,
    overall: stats(all),
    kinds: Object.fromEntries(KINDS.map((kind) => {
      const entry = kinds[kind]
      return [kind, {
        ...stats(entry.handsOffMs),
        waitedOnUser: entry.waitedOnUser,
        refused: entry.refused,
        refusedReasons: entry.refusedReasons,
        editorNeverVisible: entry.editorNeverVisible,
        closed: entry.closed,
      }]
    })),
    malformedLines: malformed,
  }
}

export function readLogs(directory) {
  if (!existsSync(directory) || !statSync(directory).isDirectory()) return []
  return LOG_FILES
    .map((name) => ({ name, file: path.join(directory, name) }))
    .filter(({ file }) => existsSync(file) && statSync(file).isFile())
    .map(({ name, file }) => ({ name, text: readFileSync(file, 'utf8') }))
}

export function defaultLogsDirectory(env = process.env) {
  return env.APPDATA ? path.join(env.APPDATA, 'CapturePack', 'logs') : null
}

function formatMs(value) {
  return value === null ? '-' : `${String(value)} ms`
}

function formatCounts(counts) {
  const entries = Object.entries(counts)
  return entries.length === 0 ? '-' : entries.map(([key, value]) => `${key} ${String(value)}`).join(', ')
}

export function formatSummary(summary, source) {
  const lines = [`CapturePack usability field (${source} logs; files: ${summary.files.length === 0 ? 'none' : summary.files.join(', ')})`]
  if (!summary.measured) {
    lines.push('측정 없음 — no measured capture in these logs')
  } else {
    const o = summary.overall
    lines.push(
      `all: ${String(o.measured)} measured, median ${formatMs(o.medianMs)}, p90 ${formatMs(o.p90Ms)}, max ${formatMs(o.maxMs)}, ` +
        `over ${String(summary.limitMs)} ms ${String(o.overLimit)} (${(o.overLimitRatio * 100).toFixed(1)}%)`,
    )
  }
  for (const kind of KINDS) {
    const k = summary.kinds[kind]
    lines.push(
      `${kind}: ${String(k.measured)} measured, median ${formatMs(k.medianMs)}, p90 ${formatMs(k.p90Ms)}, max ${formatMs(k.maxMs)}, ` +
        `over ${String(summary.limitMs)} ms ${String(k.overLimit)}; refused ${String(k.refused)}, editor never visible ${String(k.editorNeverVisible)}; ` +
        `closed: ${formatCounts(k.closed)}`,
    )
  }
  lines.push(`malformed latency lines skipped: ${String(summary.malformedLines)}`)
  return lines.join('\n')
}

function parseArgs(argv) {
  const options = { logs: null, json: false }
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === '--json') options.json = true
    else if (arg === '--logs') {
      const value = argv[++index]
      if (!value) throw new Error('--logs requires a directory')
      options.logs = value
    } else throw new Error(`unknown argument: ${arg}`)
  }
  return options
}

function main() {
  let options
  try {
    options = parseArgs(process.argv.slice(2))
  } catch (error) {
    console.error(String(error instanceof Error ? error.message : error))
    console.error('usage: node scripts/usability-field.mjs [--logs <dir>] [--json]')
    process.exit(2)
  }
  const source = options.logs === null ? 'default' : 'custom'
  const directory = options.logs === null ? defaultLogsDirectory() : path.resolve(options.logs)
  const summary = summarizeLogTexts(directory === null ? [] : readLogs(directory))
  if (options.json) console.log(JSON.stringify({ source, ...summary }, null, 2))
  else console.log(formatSummary(summary, source))
}

const self = typeof import.meta.url === 'string' ? fileURLToPath(import.meta.url) : null
if (self !== null && process.argv[1] && path.resolve(process.argv[1]) === self) main()
