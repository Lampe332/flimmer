// Polled only in Flimmer's hidden Watchly scan. Never render provider UI in the app.
(() => {
  if (location.origin !== 'https://watchly.bz' || !/^\/(movie|tv)\/\d+\/watch$/.test(location.pathname)) return null
  const state = window.__flimmerWatchly ??= { phase: 'sources', servers: [], active: '', started: Date.now() }
  const wanted = '__SERVER__'
  const button = name => document.querySelector('#watch-trigger-' + name + ':not(:disabled)')
  const popup = name => document.querySelector('#watch-popup-' + name)
  // Older Android WebViews lack the native popover API. The menu component
  // still accepts its open-change event and populates the same buttons.
  const native = typeof HTMLElement.prototype.showPopover === 'function'
  const toggle = (name, open) => {
    const menu = popup(name)
    if (!menu) return
    if (!native) menu.dispatchEvent(new CustomEvent('open-change', { detail: { open } }))
    else if (!open) menu.hidePopover()
    else if (!menu.matches(':popover-open')) button(name)?.click()
  }
  const finish = (lang = '', cues = []) => {
    state.phase = 'done'
    return { active: state.active, servers: state.servers, lang, cues }
  }
  if (state.phase === 'done') return null
  if (state.active && Date.now() - state.started > 5200) return finish()
  if (state.phase === 'sources') {
    const rows = Array.from(popup('sources')?.querySelectorAll('.source-row button') || [])
    if (!rows.length) {
      toggle('sources', true)
      return null
    }
    const name = row => row.querySelector('span')?.firstChild?.textContent?.trim()
    const active = rows.find(row => row.getAttribute('aria-pressed') === 'true')
    if (!active || active.disabled) return null
    state.servers = rows.map(name).filter(Boolean)
    const target = rows.find(row => name(row) === wanted)
    if (target && target !== active && !state.tried && !target.disabled && !/retry|erneut/i.test(target.querySelector('small')?.textContent || '')) {
      state.tried = Date.now()
      target.click()
      return null
    }
    if (state.tried && target !== active && Date.now() - state.tried < 1800) return null
    state.active = name(active)
    toggle('sources', false)
    state.phase = 'captions'
    state.started = Date.now()
    return null
  }
  if (state.phase === 'captions') {
    const menu = popup('subtitles')
    if (!menu?.querySelector('button')) {
      toggle('subtitles', true)
      return null
    }
    const rows = Array.from(menu.querySelectorAll('button'))
    const german = rows.find(b => /^(German|Deutsch)\s*\d+/i.test(b.textContent.trim()))
    const english = rows.find(b => /^(English|Englisch)\s*\d+/i.test(b.textContent.trim()))
    const choice = german || (Date.now() - state.started > 2200 && english)
    if (!choice) return null
    state.lang = german ? 'de' : 'en'
    choice.click()
    state.phase = 'file'
    return null
  }
  if (state.phase === 'file') {
    const buttons = Array.from(popup('subtitles')?.querySelectorAll('button') || [])
    const back = buttons.findIndex(b => /^(Languages|Sprachen)$/i.test(b.textContent.trim()))
    const file = back >= 0 && buttons.slice(back + 1).find(b => !b.disabled && b.textContent.trim())
    if (!file) return null
    file.click()
    state.phase = 'cues'
    return null
  }
  const tracks = Array.from(document.querySelector('video')?.textTracks || [])
  const track = tracks.find(t => t.language === state.lang && t.cues?.length)
  if (!track) return null
  if (track.cues.length > 12000) return finish()
  return finish(state.lang, Array.from(track.cues, c => [Math.round(c.startTime * 1000), Math.round(c.endTime * 1000), c.text]))
})()
