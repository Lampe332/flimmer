// node --test tests/subLook.test.mjs (Node 24+)
import test from 'node:test'
import assert from 'node:assert/strict'
import { SUB_DEFAULT, cleanSubLook, subLookVars } from '../src/lib/subLook.ts'

test('the settings from before become one look', () => {
  assert.deepEqual(cleanSubLook(undefined, { subSize: 'm', subBg: 'dim', subColor: 'white', subEdge: false }), SUB_DEFAULT)
  const l = cleanSubLook(undefined, { subSize: 'xl', subBg: 'none', subColor: 'yellow', subEdge: true })
  assert.deepEqual([l.size, l.bgOpacity, l.color, l.outline, l.shadow], [160, 0, '#ffe14d', 1, 2])
})

test('broken values fall back one by one', () => {
  const l = cleanSubLook({ size: 900, color: 'red', bgColor: '#12AB34', font: 'x', bold: 'yes', shadow: NaN, bottom: -4 })
  assert.deepEqual([l.size, l.color, l.bgColor, l.font, l.bold, l.shadow, l.bottom], [250, '#ffffff', '#12ab34', 'app', false, 0, 0])
})

test('css variables', () => {
  const v = subLookVars({ ...SUB_DEFAULT, bgColor: '#102030', bgOpacity: 50, outline: 2, shadow: 1 })
  assert.equal(v['--sub-bg'], 'rgb(16 32 48 / 0.5)')
  assert.equal(v['--sub-shadow'].split(', ').length, 18)
  assert.equal(subLookVars({ ...SUB_DEFAULT, bgOpacity: 0 })['--sub-shadow'], 'none')
})
