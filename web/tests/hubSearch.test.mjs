// node --test tests/hubSearch.test.mjs (Node 24+)
import test from 'node:test'
import assert from 'node:assert/strict'
import { labelMatcher, makeSearch, searchDocument } from '../src/lib/hubSearch.ts'

const journey = searchDocument('Summer Journey 2', 'Sommerreise', 'Night Train Studio 2024',
  'An elf fights in the colosseum before returning to another world.')

test('swaps, missing letters, accidental spaces and aliases', () => {
  for (const q of ['sumemr jorney', 'summerjourney', 'su mmer journey', 'sommerreies']) {
    assert.ok(makeSearch(q)(journey) > 0, q)
  }
  assert.ok(labelMatcher('nigth trian')('Night Train Studio'))
  assert.ok(labelMatcher('Fantazy')('Fantasy'))
})

test('match German plot clues in English without guessing unrelated stories', () => {
  for (const q of ['eine Elfe in der Arena', 'ich suche die elfe die im koloseum kämpft', 'in einer anderen Welt']) {
    assert.ok(makeSearch(q)(journey) > 0, q)
  }
  assert.equal(makeSearch('Krankenhaus am Meer')(journey), 0)
})

test('exact names rank above mentions and episode digits are preserved', () => {
  const score = makeSearch('summer journey 2')
  assert.ok(score(journey) > score(searchDocument('Winter 2', '', '', 'A summer journey')))
  assert.equal(makeSearch('summer journey 3')(journey), 0)
  assert.equal(makeSearch('summer journey 2')(searchDocument('Summer Journey 20')), 0)
  assert.ok(makeSearch('night train 2024')(journey))
})

test('punctuation, accents and non-Latin titles', () => {
  assert.ok(labelMatcher('Cafe traum')('Café-Traum'))
  assert.ok(labelMatcher('星の旅')('星の旅'))
  assert.equal(labelMatcher('xxxyyyzzz')('Café-Traum'), false)
})
