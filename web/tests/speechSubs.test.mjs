// node --test tests/speechSubs.test.mjs (Node 24+)
import test from 'node:test'
import assert from 'node:assert/strict'
import { firstGap, runSpeech } from '../src/components/player/speechSubs.ts'
import { chooseSubtitle } from '../src/components/player/subtitles.ts'

test('the next window starts where nobody listened yet', () => {
  const done = [{ from: 50, until: 78 }, { from: 0, until: 25 }, { from: 25, until: 50 }]
  assert.equal(firstGap(done, 3), 78)
  assert.equal(firstGap(done, 90), 90)
  assert.equal(firstGap([{ from: 30, until: 58 }], 10), 10)
})

test('works ahead of the picture, rests, and follows a jump', async () => {
  const el = Object.assign(new EventTarget(), { currentTime: 0, duration: 1400, readyState: 4, ended: false })
  const langs = [], asked = [], cues = [], waits = []
  globalThis.fetch = async (url) => {
    const from = Number(new URL(url, 'http://x').searchParams.get('from'))
    asked.push(from)
    langs.push(new URL(url, 'http://x').searchParams.get('lang'))
    return { ok: true, json: async () => ({ lang: 'ja', until: from + 28, cues: [{ start: from + 1, end: from + 3, text: 'a' }] }) }
  }
  const tick = () => new Promise((r) => setTimeout(r, 20))
  const stop = runSpeech({ el, store: { done: [], cues: [] }, media: '/api/local/a.mp4', hls: false, to: 'de',
    add: (c) => cues.push(...c), onWait: (w) => waits.push(w), onFault: assert.fail })
  await tick()
  assert.deepEqual(asked, [0, 28, 56, 84, 112, 140, 168])
  assert.deepEqual(langs.slice(0, 3), [null, 'ja', 'ja'])
  assert.equal(waits[0], true)
  assert.equal(waits.at(-1), false)
  el.currentTime = 700
  el.dispatchEvent(new Event('seeking'))
  await tick()
  assert.equal(asked[7], 699)
  assert.equal(cues.length, asked.length)
  stop()
  const n = asked.length
  el.currentTime = 1200
  el.dispatchEvent(new Event('seeking'))
  await tick()
  assert.equal(asked.length, n)
})

test('reports a source whose sound cannot be read after one more try', async () => {
  const el = Object.assign(new EventTarget(), { currentTime: 0, duration: 100, readyState: 4, ended: false })
  let n = 0
  globalThis.fetch = async () => (n++, { ok: false, json: async () => ({ code: 'speech_audio' }) })
  const fault = await new Promise((onFault) => runSpeech({ el, store: { done: [], cues: [] }, media: 'x', hls: true, to: 'de', add() {}, onWait() {}, onFault }))
  assert.deepEqual([fault, n], ['audio', 2])
})

test('never starts by itself', () => {
  const list = [{ id: 8000, lang: 'de', source: 'speech' }]
  const o = { want: 'de', fallback: 'en', audioLang: 'ja', memory: null, skip: new Set() }
  const match = (a, b) => a === b
  assert.equal(chooseSubtitle(list, o, match), -1)
  assert.equal(chooseSubtitle(list, { ...o, memory: { lang: 'de', source: 'hls', hi: false, forced: false } }, match), -1)
  assert.equal(chooseSubtitle(list, { ...o, memory: { lang: 'de', source: 'speech', hi: false, forced: false } }, match), 8000)
})
