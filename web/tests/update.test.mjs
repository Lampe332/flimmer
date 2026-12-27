// node --import ./tests/ts.mjs --test tests/update.test.mjs
import test from 'node:test'
import assert from 'node:assert/strict'
import { noteLines, opensByItself } from '../src/lib/updateRules.ts'

test('release notes: points and sub points, no headings, no downloads', () => {
  const notes = `## What's new?\r
\r
- 🎉 Subtitles: **Bigger** text\r
  - Pick \`Made live\` in the [player](https://example.org/x_y)\r
* 🦺 Fix for *old* phones\r
  that goes on here\r
\r
Just a sentence.\r
\r
## Downloads\r
\r
- \`Flimmer_1.5.0_x64-setup.exe\`: Windows\r
- \`Flimmer-1.5.0.apk\`: Android\r
\r
## Thanks\r
- Everyone`
  assert.deepEqual(noteLines(notes), [
    { text: '🎉 Subtitles: Bigger text', sub: false },
    { text: 'Pick Made live in the player', sub: true },
    { text: '🦺 Fix for old phones that goes on here', sub: false },
    { text: 'Everyone', sub: false },
  ])
})

test('release notes: HTML, file names and odd input stay plain text', () => {
  assert.deepEqual(noteLines('- <img src=x onerror=alert(1)> in Flimmer_1.5.0_x64\n---\n- - -\n- 2 * 3 * 4\n- ![shot](a.png)'), [
    { text: '<img src=x onerror=alert(1)> in Flimmer_1.5.0_x64', sub: false },
    { text: '2 * 3 * 4', sub: false },
  ])
  assert.deepEqual(noteLines('  - indented from the start'), [{ text: 'indented from the start', sub: false }])
  for (const none of [null, '', 'No list here.', '## Downloads\n- a file']) assert.deepEqual(noteLines(none), [])
})

test('the window opens by itself once per version', () => {
  const u = { supported: true, current: '1.4.0', auto: true, version: '1.5.0', notes: null, seen: false, state: 'idle', bytes: 0, total: 9, error: null }
  assert.equal(opensByItself(u, null), true)
  assert.equal(opensByItself(u, '1.4.9'), true)
  assert.equal(opensByItself(u, '1.5.0'), false)
  for (const off of [{ seen: true }, { auto: false }, { version: null }, { supported: false }]) assert.equal(opensByItself({ ...u, ...off }, null), false)
  assert.equal(opensByItself(undefined, null), false)
})
