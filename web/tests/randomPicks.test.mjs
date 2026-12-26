// node --import ./tests/ts.mjs --test tests/randomPicks.test.mjs (Node 24+)
import test from 'node:test'
import assert from 'node:assert/strict'
import { draw, grownUp, randomTitles, spreadPages } from '../src/lib/randomPicks.ts'

const title = (id, tags = []) => ({ id, isAdult: true, genres: [], tags: tags.map((name) => ({ name })) })

test('pages come from all over the catalogue', () => {
  for (let i = 0; i < 200; i++) {
    const p = spreadPages(60, 3)
    assert.ok(p[0] >= 1 && p[0] <= 20 && p[1] > 20 && p[1] <= 40 && p[2] > 40 && p[2] <= 60, String(p))
  }
})

test('titles shown lately come last and none twice', () => {
  const pool = [1, 2, 3, 4, 4, 1].map((id) => title(id))
  const got = draw(pool, new Set(), [1, 3]).map((m) => m.id)
  assert.equal(got.length, 4)
  assert.deepEqual(got.slice(0, 2).sort(), [2, 4])
})

test('a matching taste makes a title likelier, not certain', () => {
  const pool = Array.from({ length: 20 }, (_, i) => title(i, i === 0 ? ['Elf', 'Maid'] : []))
  let first = 0
  for (let i = 0; i < 2000; i++) if (draw(pool, new Set(['elf', 'maid']), [])[0].id === 0) first++
  assert.ok(first > 250 && first < 700, String(first))
})

test('empty pages past the end fall back to the front', async () => {
  const asked = []
  globalThis.fetch = async (url) => {
    const page = Number(new URL(url, 'http://x').searchParams.get('page'))
    asked.push(page)
    return { ok: true, json: async () => ({ items: page <= 12 ? Array.from({ length: 40 }, (_, i) => title(page * 100 + i)) : [], hasNextPage: false, page }) }
  }
  const got = await randomTitles('any', { allow: (m) => m.id % 2 === 0, taste: new Set() })
  assert.ok(asked.length >= 3 && got.length >= 20 && got.every((m) => m.id % 2 === 0))
})

test('school-age characters are never drawn', () => {
  const named = (romaji, description = '', tags = []) => ({ ...title(1, tags), title: { romaji }, synonyms: [], description })
  for (const m of [named('1LDK+JK'), named('Houkago Club'), named('A', 'Two high school friends'), named('A', 'She is 16 years old'), named('A', '', ['School Club']), named('X Gakuen')]) assert.equal(grownUp(m), false)
  for (const m of [named('Night Office', 'A detective and his boss'), named('A', 'She is 26 years old', ['Office Lady'])]) assert.equal(grownUp(m), true)
})
