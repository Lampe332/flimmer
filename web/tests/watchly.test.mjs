import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { Script, createContext } from 'node:vm'

const code = readFileSync(new URL('../../server/src/watchly.js', import.meta.url), 'utf8')

function scan(servers, requested, native = true) {
  let active = servers[0]
  let open = ''
  let language = false
  let selected = false
  const buttons = servers.map((name) => ({
    getAttribute: () => String(active === name),
    querySelector: (tag) => tag === 'span' ? { firstChild: { textContent: name } } : null,
    click: () => { active = name; open = '' },
  }))
  const menu = (name) => ({
    matches: () => open === name,
    hidePopover: () => { open = '' },
    dispatchEvent: ({ detail }) => { open = detail.open ? name : '' },
    querySelector: () => open === name,
    querySelectorAll: () => {
      if (open !== name) return []
      if (name === 'sources') return buttons
      if (!language) return [{ textContent: 'German2', click: () => { language = true } }]
      return [{ textContent: 'Languages' }, { textContent: 'Example', click: () => { selected = true } }]
    },
  })
  const document = {
    querySelector: (css) => {
      if (css === 'video') return { textTracks: selected ? [{ language: 'de', cues: [{ startTime: 1, endTime: 2.5, text: 'Hallo' }] }] : [] }
      const name = css.includes('sources') ? 'sources' : 'subtitles'
      return css.includes('trigger') ? { click: () => { open = name } } : menu(name)
    },
  }
  const context = createContext({
    location: { origin: 'https://watchly.bz', pathname: '/tv/1396/watch' },
    document, window: {}, HTMLElement: { prototype: native ? { showPopover() {} } : {} },
    CustomEvent: class { constructor(_, options) { this.detail = options.detail } },
  })
  const poll = new Script(code.replace('__SERVER__', requested))
  for (let i = 0; i < 20; i++) {
    const result = poll.runInContext(context)
    if (result) return JSON.parse(JSON.stringify(result))
  }
  assert.fail('scan did not finish')
}

test('Watchly prefers Venus and preserves timing in milliseconds', () => {
  assert.deepEqual(scan(['Mercury', 'Venus'], 'Venus'), {
    active: 'Venus', servers: ['Mercury', 'Venus'], lang: 'de', cues: [[1000, 2500, 'Hallo']],
  })
})
test('Watchly keeps the available source when Venus is missing', () => {
  assert.equal(scan(['Mars'], 'Venus').active, 'Mars')
})
test('Watchly honours a manual switch on older Android WebViews', () => {
  assert.equal(scan(['Venus', 'Saturn'], 'Saturn', false).active, 'Saturn')
})
