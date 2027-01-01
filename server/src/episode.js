// Flimmer sets a local fragment only for a matched series page. Set the requested
// episode while the regular player is mounting, before its default episode plays.
;(() => {
  if (location.origin !== 'https://zona-hd.org' && location.origin !== 'https://gokino.tv') return
  let match
  try {
    if (top.location.origin !== location.origin) return
    match = /^#flimmer-s([1-9]\d{0,3})e([1-9]\d{0,3})$/.exec(top.location.hash)
  } catch { return }
  const zona = location.hostname === 'zona-hd.org'
  if (zona ? window !== top : !window.frameElement?.closest('[data-player-slot]')) return
  if (!match && !(zona && location.hash === '#myPlayer')) return
  const episodeUrl = src => {
    const url = new URL(src, location.href)
    if (url.protocol !== 'https:' || url.origin === location.origin) return null
    url.searchParams.set('season', match[1])
    url.searchParams.set('episode', match[2])
    return url.href
  }

  // Zona-HD can send a DASH-only track to its first player. Let Flimmer also
  // consider the regular second player, never the trailer tab.
  if (zona) {
    document.addEventListener('DOMContentLoaded', () => {
      const root = document.querySelector('.page__player')
      if (!root) return
      const tabs = [...root.querySelectorAll('.tabs-block__select button')]
      const index = tabs.findIndex(b => b.textContent.trim().toLowerCase() === 'плеер 2')
      if (index < 0) return
      const frame = root.querySelectorAll('.tabs-block__content')[index]?.querySelector('iframe[data-src]')
      if (!frame) return
      if (match) {
        const src = episodeUrl(frame.dataset.src)
        if (!src) return
        frame.dataset.src = src
      }
      setTimeout(() => {
        tabs[index].click()
        root.scrollIntoView({block: 'center'})
      }, match ? 600 : 2700)
    }, {once:true})
  }
  if (!match) return
  const [, season, episode] = match
  const select = () => {
    if (zona) {
      const player = document.querySelector('.page__player video-player')
      if (!player) return
      player.setAttribute('season', season)
      player.setAttribute('episode', episode)
      player.scrollIntoView({block: 'center'})
    } else {
      const frame = document.querySelector('iframe[src]')
      if (!frame) return
      const src = episodeUrl(frame.src)
      if (!src) return
      frame.src = src
    }
    observer.disconnect()
  }
  const observer = new MutationObserver(select)
  observer.observe(document, {childList:true, subtree:true, attributes:true, attributeFilter:['src']})
  select()
  setTimeout(() => observer.disconnect(), 15000)
})();
