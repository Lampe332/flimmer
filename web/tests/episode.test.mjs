import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'

const script = readFileSync(new URL('../../server/src/episode.js', import.meta.url), 'utf8')

function page(hostname, hash, slot = true) {
  const origin = 'https://' + hostname
  const location = { origin, hostname, hash, href: origin + '/example' + hash }
  const top = { location }
  const window = hostname === 'zona-hd.org' ? top : {frameElement: {closest: () => slot}}
  const delayed = []
  let tab = null
  const attrs = {}
  const player = {setAttribute: (k,v) => attrs[k] = v, scrollIntoView() {}}
  const frame = {src: 'https://player.example/play?lang=ru', dataset: {src:'//player.example/play?lang=ru'}}
  const trailer = {dataset:{src:'https://example.org/trailer'}}
  const tabs = ['Плеер 1', 'Плеер 2', 'Трейлер'].map(textContent => ({textContent,click: () => {tab=textContent}}))
  const root = {
    querySelectorAll: sel => sel.includes('button') ? tabs : [null,frame,trailer].map(el => ({querySelector:()=>el})),
    scrollIntoView() {}
  }
  const document = {
    addEventListener: (type,cb) => delayed.push(cb),
    querySelector: sel => sel.includes('video-player') ? player : sel.includes('iframe') ? frame : root
  }
  class MutationObserver { observe() {} disconnect() {} }
  runInNewContext(script, {window,top,location,document,MutationObserver,URL,setTimeout:fn=>delayed.push(fn)})
  for (const cb of delayed) cb()
  return {attrs, frame, tab, trailer}
}

test('GoKino targets the requested episode within the player slot only', () => {
  const {frame} = page('gokino.tv','#flimmer-s2e3')
  assert.equal(frame.src,'https://player.example/play?lang=ru&season=2&episode=3')
  assert.equal(page('gokino.tv','#flimmer-s2e3',false).frame.src,'https://player.example/play?lang=ru')
})

test('Zona-HD selects the same episode on both players and never clicks the trailer', () => {
  const {attrs,frame,tab,trailer} = page('zona-hd.org','#flimmer-s1e12')
  assert.deepEqual(attrs, {season:'1', episode:'12'})
  assert.equal(tab,'Плеер 2')
  assert.equal(frame.dataset.src,'https://player.example/play?lang=ru&season=1&episode=12')
  assert.equal(trailer.dataset.src,'https://example.org/trailer')
})

test('Invalid fragments, other origins and films cannot cause arbitrary episode selection', () => {
  for (const hash of ['#flimmer-s0e1','#flimmer-s1e0','#flimmer-s1e3&extra','#flimmer-s1e','']) {
    assert.equal(page('zona-hd.org',hash).tab,null)
  }
  assert.deepEqual(page('zona-hd.org','#myPlayer').attrs, {})
  assert.equal(page('not-gokino.tv','#flimmer-s2e3').frame.src,'https://player.example/play?lang=ru')
})
