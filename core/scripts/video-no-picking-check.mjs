// Owner decision 2026-08-01 (#119): video has no object picking, only drawn boxes.
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const core = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
let failed = 0

function source(relative) {
  return readFileSync(path.join(core, relative), 'utf8').replace(/\r\n?/g, '\n')
}

function check(name, condition, detail) {
  if (!condition) failed += 1
  console.log(`  ${condition ? 'PASS' : 'FAIL'}  ${name}`)
  if (!condition && detail !== undefined) console.log(`        ${detail}`)
}

function body(text, signature) {
  const from = text.indexOf(signature)
  if (from < 0) return ''
  const to = text.indexOf('\n}', from)
  return to > from ? text.slice(from, to) : ''
}

const editor = source('src/renderer/editor/editor.ts')

console.log('THE GATE')
check(
  'objectPickingApplies() exists and is the whole rule',
  /function objectPickingApplies\(\): boolean \{\s*return captureKind === 'image'\s*\}/.test(editor),
  'the gate must be one expression: a still picks, a video does not',
)

console.log('\nEVERY WAY IN ROUTES THROUGH IT')
check(
  'no index is built for a video',
  body(editor, 'function buildObjectIndex(').includes('if (!objectPickingApplies()) return'),
  'buildObjectIndex must refuse before it builds',
)
check(
  'and no index can be handed out for one either',
  body(editor, 'function objectIndexOf(').includes('if (!objectPickingApplies()) return null'),
  'objectIndexOf is what hover and the commit path both call',
)
check(
  'picking says nothing at all on a video',
  body(editor, 'function objectPickingCanSpeak(').includes('if (!objectPickingApplies()) return false'),
  'silence, because it is a decision and not a gap this frame happens to have',
)
check(
  'the help sheet does not promise a pick a video cannot make',
  body(editor, 'function helpContent(').includes('if (objectPickingApplies()) {'),
  "the first row used to read 'left click: pick an object' unconditionally",
)

console.log('\nWHAT A VIDEO KEEPS')
check(
  'manual boxes are untouched — right-drag still draws one',
  editor.includes("t('editor.keyRightDrag'), t('editor.helpNewBox')"),
)
check(
  'lane A still records into the pack timeline',
  source('src/main/context/runtime.ts').includes('current.controls.controlsAt(sessionMs)'),
  'removing selection is not permission to stop recording what was there',
)

console.log('\nAND WHAT A STILL KEEPS')
check(
  'a still still builds its index',
  body(editor, 'function buildObjectIndexes(').includes('buildObjectIndex(d.index, frame)'),
)

const i18n = source('src/shared/i18n.ts')
const editorHtml = source('src/renderer/editor/editor.html')
const localeBlocks = new Map()

function localeBlock(code) {
  if (localeBlocks.has(code)) return localeBlocks.get(code)
  const startMatch = new RegExp(`^const ${code}\\b`, 'm').exec(i18n)
  let block = ''
  if (startMatch) {
    const after = i18n.slice(startMatch.index + startMatch[0].length)
    const endMatch = /\n(?:const [A-Z]{2}\b|export const DICT\b)/.exec(after)
    block = endMatch ? after.slice(0, endMatch.index) : after
  }
  localeBlocks.set(code, block)
  return block
}

function localeEntry(code, key) {
  const entry = new RegExp(`'${key.replace(/\./g, '\\.')}'\\s*:\\s*'((?:\\\\.|[^'\\\\])*)'`).exec(localeBlock(code))
  return entry ? entry[1] : ''
}

function copyHolds(text, { stale, required }) {
  return text.length > 0 && !stale.test(text) && required.every((pattern) => pattern.test(text))
}

function checkLocaleCopy(key, claim, contracts) {
  const name = key.slice(key.lastIndexOf('.') + 1)
  for (const [code, contract] of Object.entries(contracts)) {
    const text = localeEntry(code, key)
    check(`i18n ${code} ${name} ${claim}`, copyHolds(text, contract), text || `missing ${key} in ${code}`)
  }
}

const tutorialClickContracts = {
  EN: { stale: /\bfollows\b/i, required: [/\bscreenshot\b/i, /\bvideo\b/i] },
  KO: { stale: /따라갑니다|따라가/, required: [/스크린샷/, /영상/] },
  JA: { stale: /追いかけ/, required: [/スクリーンショット/, /動画/] },
  ZH: { stale: /跟随/, required: [/截图/, /视频/] },
  ES: { stale: /\blo sigue\b/i, required: [/\bcaptura\b/i, /\bv[íi]deo\b/i] },
  FR: { stale: /\ble suit\b/i, required: [/\bcapture\b/i, /\bvid[ée]o\b/i] },
  DE: { stale: /\bfolgt ihm\b/i, required: [/\bscreenshot\b/i, /\bvideo\b/i] },
  PT: { stale: /\bsegui-lo\b/i, required: [/\bcaptura\b/i, /\bv[íi]deo\b/i] },
  RU: { stale: /следует/i, required: [/скриншот/i, /видео/i] },
}

const singleInstantContracts = {
  EN: { stale: /\b(?:end|scrub|playhead|pick|select)\b/i, required: [/\binstant\b/i] },
  KO: { stale: /끝|이동|되돌|선택/, required: [/캡처 순간/] },
  JA: { stale: /末尾|戻|移動|選択/, required: [/キャプチャ時点/] },
  ZH: { stale: /末尾|移到|返回|选择/, required: [/捕获瞬间/] },
  ES: { stale: /\bfinal\b|vuelve|selecci/i, required: [/\binstante\b/i] },
  FR: { stale: /\bfin\b|revenez|s[ée]lection/i, required: [/\binstant\b/i] },
  DE: { stale: /\bEnde\b|springen|ausw[äa]hl/i, required: [/Aufnahmemoment/i] },
  PT: { stale: /\bfim\b|volte|selecion/i, required: [/\binstante\b/i] },
  RU: { stale: /конец|конц|верн|выбр/i, required: [/момент/i] },
}

console.log('\nTUTORIAL COPY MATCHES VIDEO/STILL REALITY')
const htmlTutorialMatch = /<span\s+data-i18n="editor\.tutorialClickBody">([^<]+)<\/span>/.exec(editorHtml)
const htmlTutorialClickBody = htmlTutorialMatch ? htmlTutorialMatch[1].trim() : ''
check(
  'editor.html fallback tutorial click copy matches EN and drops tracking',
  htmlTutorialClickBody === localeEntry('EN', 'editor.tutorialClickBody') &&
    copyHolds(htmlTutorialClickBody, tutorialClickContracts.EN),
  htmlTutorialClickBody || 'missing data-i18n="editor.tutorialClickBody" span in editor.html',
)
checkLocaleCopy(
  'editor.tutorialClickBody',
  'distinguishes screenshot from video without tracking',
  tutorialClickContracts,
)

console.log('\nSINGLE-INSTANT COPY OFFERS NO SCRUB-TO-PICK')
checkLocaleCopy(
  'editor.objectSingleInstant',
  'states the capture instant without a scrub-to-pick gesture',
  singleInstantContracts,
)

console.log(failed === 0 ? '\nvideo-no-picking: OK' : `\nvideo-no-picking: ${failed} FAILED`)
process.exit(failed === 0 ? 0 : 1)
