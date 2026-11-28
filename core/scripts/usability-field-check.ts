import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import {
  beginCaptureLatency,
  captureLatencyReport,
  formatCaptureLatency,
  markCaptureLatency,
  noteCaptureLatencyUserWait,
  type CaptureFlowKind,
} from '../src/shared/captureLatency'
// @ts-expect-error plain ESM script without declarations
import { LIMIT_MS, percentile, readLogs, summarizeLogTexts } from './usability-field.mjs'

const script = process.argv[2]
if (!script) throw new Error('usage: usability-field-check <usability-field.mjs>')

let failures = 0
function check(condition: boolean, message: string): void {
  if (condition) console.log(`  PASS  ${message}`)
  else {
    failures += 1
    console.error(`  FAIL  ${message}`)
  }
}

let clock = Date.parse('2026-11-20T01:00:00.000Z')
function logLine(message: string): string {
  clock += 1000
  return `${new Date(clock).toISOString()} INFO  ${message}`
}

function latency(kind: CaptureFlowKind, handsOff: number, waited = 0): string {
  const state = beginCaptureLatency(kind, 1000)
  if (kind !== 're-edit') {
    markCaptureLatency(state, 'frozen', 1050)
    markCaptureLatency(state, 'saved', 1100)
  }
  if (waited > 0) noteCaptureLatencyUserWait(state, waited)
  markCaptureLatency(state, 'editor-visible', 1000 + handsOff + waited)
  return logLine(formatCaptureLatency(captureLatencyReport(state)))
}

function refused(kind: CaptureFlowKind): string {
  const state = beginCaptureLatency(kind, 1000)
  markCaptureLatency(state, 'editor-visible', 900)
  return logLine(formatCaptureLatency(captureLatencyReport(state)))
}

function neverVisible(kind: CaptureFlowKind): string {
  const state = beginCaptureLatency(kind, 1000)
  markCaptureLatency(state, 'frozen', 1040)
  return logLine(formatCaptureLatency(captureLatencyReport(state)))
}

const work = mkdtempSync(path.join(tmpdir(), 'capturepack-usability-field-'))
try {
  const logs = path.join(work, 'CapturePack', 'logs')
  mkdirSync(logs, { recursive: true })
  const files: Record<string, string[]> = {
    'main.2.log': [
      latency('video', 900),
      logLine('[capture] editor closed: export'),
      latency('video', 1200),
      logLine('[capture] editor closed: cancel'),
      latency('image', 700, 4000),
      logLine('[image] editor closed: export'),
    ],
    'main.1.log': [
      latency('video', 6100),
      logLine('[capture] editor closed: export'),
      refused('video'),
      neverVisible('video'),
      latency('re-edit', 400),
      logLine('[capture] re-edit editor closed: saveAsNew'),
      logLine('[capture] latency video — editor-visible 12 ms; hands-off soon'),
      logLine('[capture] latency gif — hands-off 10 ms'),
    ],
    'main.log': [
      latency('video', 1500),
      logLine('[capture] editor closed: export'),
      latency('image', 5200),
      logLine('[image] editor closed: cancel'),
      neverVisible('image'),
      logLine('[capture] re-edit editor closed: cancel'),
    ],
    'main.6.log': [latency('video', 99999)],
    'other.log': [latency('video', 88888)],
  }
  for (const [name, lines] of Object.entries(files)) writeFileSync(path.join(logs, name), `${lines.join('\n')}\n`)

  const fingerprint = (): string =>
    readdirSync(logs)
      .sort()
      .map((name) => {
        const file = path.join(logs, name)
        const hash = createHash('sha256').update(readFileSync(file)).digest('hex')
        return `${name}:${String(statSync(file).mtimeMs)}:${hash}`
      })
      .join('|')
  const before = fingerprint()

  console.log('1. reads only main.log and main.1..5.log, never writes or launches')
  const source = readFileSync(script, 'utf8')
  check(
    !/child_process|writeFile|appendFile|rmSync|unlink|rename|mkdir|copyFile|spawn|execFile|execSync|electron/u.test(source),
    'the measurement script has no write, delete or process-launch call',
  )
  const read = readLogs(logs) as { name: string }[]
  check(
    JSON.stringify(read.map((log) => log.name)) === JSON.stringify(['main.2.log', 'main.1.log', 'main.log']),
    `reads rotated generations oldest first and ignores main.6.log/other.log (${read.map((log) => log.name).join(', ')})`,
  )

  const run = (args: string[], env: NodeJS.ProcessEnv = process.env): string =>
    execFileSync(process.execPath, [script, ...args], { encoding: 'utf8', env })
  const textOut = run([], { ...process.env, APPDATA: work })
  const jsonOut = run(['--logs', logs, '--json'])
  check(fingerprint() === before, 'every log file is byte- and mtime-identical after both runs')

  console.log('2. per-kind counts, median, p90, max and over-5000 ms')
  const summary = JSON.parse(jsonOut)
  const video = summary.kinds.video
  const image = summary.kinds.image
  const reEdit = summary.kinds['re-edit']
  check(LIMIT_MS === 5000 && summary.limitMs === 5000, 'the limit is 5000 ms')
  check(video.measured === 4 && video.medianMs === 1350 && video.maxMs === 6100, `video: 4 measured, median 1350, max 6100 (${video.measured}, ${video.medianMs}, ${video.maxMs})`)
  check(video.p90Ms === Math.round(percentile([900, 1200, 1500, 6100], 0.9)) && video.p90Ms === 4720, `video p90 4720 (${video.p90Ms})`)
  check(video.overLimit === 1, 'video: one capture over 5000 ms')
  check(image.measured === 2 && image.medianMs === 2950 && image.maxMs === 5200 && image.overLimit === 1, `image: 2 measured, median 2950, max 5200, 1 over (${image.measured}, ${image.medianMs}, ${image.maxMs}, ${image.overLimit})`)
  check(image.waitedOnUser === 1 && image.maxMs < 4700 + 4000, 'image: the user wait stays excluded and is only counted')
  check(reEdit.measured === 1 && reEdit.medianMs === 400 && reEdit.overLimit === 0, 're-edit: 1 measured at 400 ms')
  check(summary.overall.measured === 7 && summary.overall.overLimit === 2 && summary.overall.overLimitRatio === 0.2857, `overall: 7 measured, 2 over, ratio 0.2857 (${summary.overall.overLimitRatio})`)
  check(!jsonOut.includes('99999') && !jsonOut.includes('88888'), 'values from unlisted files never appear')

  console.log('3. refused, never-visible and malformed lines stay out of the numbers')
  check(video.refused === 1 && Object.keys(video.refusedReasons).length === 1, 'video: one refusal with its reason')
  check(video.editorNeverVisible === 1 && image.editorNeverVisible === 1, 'editor-never-visible counted per kind')
  check(summary.malformedLines === 2, `two malformed latency lines skipped (${summary.malformedLines})`)

  console.log('4. editor close outcomes per kind')
  check(video.closed.export === 3 && video.closed.cancel === 1, 'video: export 3, cancel 1')
  check(image.closed.export === 1 && image.closed.cancel === 1, 'image: export 1, cancel 1')
  check(reEdit.closed.saveAsNew === 1 && reEdit.closed.cancel === 1, 're-edit: saveAsNew 1, cancel 1')

  console.log('5. text and machine output, no folder path, empty logs exit 0')
  check(textOut.includes('video: 4 measured, median 1350 ms') && textOut.includes('default logs'), 'the default APPDATA folder is read and summarized as text')
  const leaks = (out: string): boolean =>
    [work, work.replace(/\\/gu, '/'), logs].some((value) => out.toLowerCase().includes(value.toLowerCase()))
  check(!leaks(textOut) && !leaks(jsonOut), 'neither output carries the logs folder path')
  const empty = path.join(work, 'empty')
  mkdirSync(empty)
  const emptyText = run(['--logs', empty])
  const emptyJson = JSON.parse(run(['--logs', empty, '--json']))
  check(emptyText.includes('측정 없음') && emptyJson.measured === false && emptyJson.overall.medianMs === null, 'no logs reports 측정 없음 and exits 0')
  const missing = run(['--logs', path.join(work, 'missing')])
  check(missing.includes('측정 없음'), 'a missing folder reports 측정 없음 and exits 0')
  check(summarizeLogTexts([]).measured === false, 'an empty log list is unmeasured')
} finally {
  rmSync(work, { recursive: true, force: true })
}

if (failures > 0) {
  console.error(`usability-field: ${String(failures)} failure(s)`)
  process.exit(1)
}
console.log('usability-field: all checks passed')
