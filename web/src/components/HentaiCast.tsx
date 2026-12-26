import { useInfiniteQuery, useQuery } from '@tanstack/react-query'
import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react'
import { Link, useLocation, useNavigate } from 'react-router'
import { useI18n } from '../i18n'
import { catalogImage, mediaTags, tagKey, mediaTitle, type Media } from '../lib/hentaiApi'
import { useHentaiPrefs } from '../lib/hentaiPrefs'
import { plain } from '../lib/hubMarks'
import { blockedTags, useMarks } from '../lib/localMarks'
import { CatalogArt } from './HentaiHomeArt'
import Icon from './Icon'
import Row from './Row'
import '../person.css'
import './HentaiCast.css'

type Person = NonNullable<Media['characters']>['nodes'][number]
type Actor = Person & { languageV2: string | null }
type CharacterInfo = {
  node: { age: string | null; description: string | null }
  voiceActors: Actor[]
}
type VoiceInfo = {
  homeTown: string | null
  dateOfBirth: Media['startDate']
  description: string | null
  characterMedia: {
    pageInfo: { hasNextPage: boolean }
    edges: { node: Media; characters: Person[] }[]
  }
}

const nameOf = (p: Person) => p?.name?.full || p?.name?.native
const named = (p: Person) => !!nameOf(p) && Number.isSafeInteger(p.id) && p.id > 0
const options = { retry: false, refetchOnWindowFocus: false, staleTime: 5 * 60_000 }
const languages: Record<string, string> = {
  Japanese: 'Japanisch', English: 'Englisch', German: 'Deutsch', French: 'Französisch',
  Italian: 'Italienisch', Spanish: 'Spanisch', Portuguese: 'Portugiesisch', Korean: 'Koreanisch',
  Chinese: 'Chinesisch', Mandarin: 'Mandarin', Russian: 'Russisch', Thai: 'Thailändisch',
}

async function credit<T>(path: string, signal: AbortSignal): Promise<T> {
  const response = await fetch('/api/hentai/title/' + path, { signal, cache: 'no-store' })
  if (!response.ok) throw new Error(String(response.status))
  return response.json()
}

export default function HentaiCast({ media }: { media: Media }) {
  const { lang } = useI18n()
  const de = lang === 'de'
  const { online } = useHentaiPrefs()
  const location = useLocation()
  const navigate = useNavigate()
  const opener = useRef<HTMLButtonElement | null>(null)
  const roles: Record<string, string> = de
    ? { MAIN: 'Hauptrolle', SUPPORTING: 'Nebenrolle', BACKGROUND: 'Am Rande' }
    : { MAIN: 'Main role', SUPPORTING: 'Supporting', BACKGROUND: 'Background' }
  const cast = (media.characters?.nodes ?? []).map((person, i) => ({
    ...person, role: roles[media.characters?.edges?.[i]?.role ?? ''],
  })).filter(named)
  if (!online || !cast.length) return null

  // Keep names, portraits and profile data out of the URL and browser history.
  const state = location.state?.cast
  const selected = cast.find(p => p.id === state?.character)
  const open = (character: number, actor?: number) => {
    void navigate({ pathname: location.pathname, search: location.search }, {
      state: { cast: { character, actor, scroll: window.scrollY } }, preventScrollReset: true,
    })
  }
  return <>
    <Row title={de ? 'Figuren' : 'Characters'}>
      {cast.map(person => <button type="button" key={person.id} className="person person-btn" aria-haspopup="dialog"
        onClick={event => { opener.current = event.currentTarget; open(person.id) }}>
        <span className="person-img"><CatalogArt src={catalogImage(person.image?.large)} /></span>
        <span className="person-name">{nameOf(person)}</span>
        {person.role && <span className="person-role">{person.role}</span>}
      </button>)}
    </Row>
    {selected && <CastPanel title={media.id} person={selected} actorId={state.actor}
      scroll={state.scroll} openActor={id => open(selected.id, id)} opener={opener.current} />}
  </>
}

function CastPanel({ title, person, actorId, openActor, opener, scroll }: {
  title: number; person: Person & { role?: string }; actorId?: number
  openActor: (id: number) => void; opener: HTMLButtonElement | null; scroll: number
}) {
  const { lang, t } = useI18n()
  const de = lang === 'de'
  const navigate = useNavigate()
  const label = useId()
  const dialog = useRef<HTMLDialogElement>(null)
  const panel = useRef<HTMLDivElement>(null)
  const path = title + '/cast/' + person.id
  const q = useQuery({
    ...options, queryKey: ['hentai', 'cast', title, person.id],
    queryFn: ({ signal }) => credit<CharacterInfo>(path, signal),
  })
  const actors = q.data?.voiceActors?.filter(named) ?? []
  const actor = actors.find(p => p.id === actorId)
  const language = (a: Actor) => de && a.languageV2 ? languages[a.languageV2] ?? a.languageV2 : a.languageV2

  useLayoutEffect(() => {
    const el = dialog.current!
    const html = document.documentElement
    const prev = html.style.overflow
    html.style.overflow = 'hidden'
    el.showModal()
    return () => {
      el.close()
      html.style.overflow = prev
      opener?.focus({ preventScroll: true })
    }
  }, [opener])
  useEffect(() => {
    // Flimmer's ScrollManager scrolls to the top on every history push.
    window.scrollTo(0, scroll)
    panel.current?.scrollTo(0, 0)
    panel.current?.focus({ preventScroll: true })
  }, [actorId, scroll])

  const profile = actor ?? person
  const photo = catalogImage(profile.image?.large)
  return <dialog className="person-layer hc-cast" ref={dialog} aria-labelledby={label}
    onCancel={event => { event.preventDefault(); void navigate(-1) }}>
    <div className="person-scrim" aria-hidden="true" onClick={() => void navigate(-1)} />
    <div className="person-panel" tabIndex={-1} ref={panel}>
      <div className="hc-cast-tools">
        {actorId && <button type="button" className="person-chip hc-cast-back" onClick={() => void navigate(-1)}>
          <Icon name="arrowLeft" size={18} />{t('player.back')}
        </button>}
        <button type="button" className="person-close" onClick={() => void navigate(actorId ? -2 : -1)} aria-label={t('person.close')}>
          <Icon name="close" size={20} />
        </button>
      </div>
      <header className="person-head">
        {photo && <img className="person-glow" src={photo} alt="" referrerPolicy="no-referrer" />}
        <div className="person-photo"><CatalogArt src={photo} eager /></div>
        <div className="person-id">
          <p className="person-kicker">{actor ? (de ? 'Stimme von ' : 'Voice of ') + nameOf(person) : person.role}</p>
          <h2 className="person-title" id={label}>{nameOf(profile)}</h2>
          {profile.name.native && profile.name.native !== nameOf(profile) && <p>{profile.name.native}</p>}
          {!actor && q.data?.node.age && <p>{de ? 'Alter' : 'Age'} · {q.data.node.age}</p>}
          {actor && <p>{language(actor)}</p>}
        </div>
      </header>
      {q.isPending || q.isError ? <QueryState error={q.isError} retry={q.refetch} />
        : actor ? <Roles title={title} path={path + '/voice/' + actor.id} />
          : <>
            <section className="person-works">
              <h3 className="person-h">{de ? 'Synchronstimmen' : 'Voice actors'}</h3>
              {actors.map(a => <button type="button" key={a.id} className="hc-cast-entry" onClick={() => openActor(a.id)}>
                <CatalogArt src={catalogImage(a.image?.large)} />
                <span>{nameOf(a)}<small>{language(a)}</small></span><Icon name="right" size={18} />
              </button>)}
              {!actors.length && <p className="person-empty">{de ? 'Keine Stimmen hinterlegt.' : 'No voice actors listed.'}</p>}
            </section>
            <Bio text={q.data.node.description} />
          </>}
    </div>
  </dialog>
}

function QueryState({ error, retry }: { error: boolean; retry: () => void }) {
  const de = useI18n().lang === 'de'
  return <div className="person-works" role="status">
    {error ? <button type="button" className="person-chip" onClick={() => retry()}>
      {de ? 'Laden fehlgeschlagen. Erneut versuchen' : 'Could not load. Retry'}
    </button> : de ? 'Wird geladen …' : 'Loading…'}
  </div>
}

function Bio({ text }: { text: string | null }) {
  const { t } = useI18n()
  const [expanded, setExpanded] = useState(false)
  const bio = plain(text).replace(/~![\s\S]*?!~/g, '').replace(/\[([^\]]+)\]\([^)]+\)/g, '$1').trim()
  if (!bio) return null
  return <section className="person-bio">
    <p>{expanded || bio.length <= 300 ? bio : bio.slice(0, 300) + '…'}</p>
    {bio.length > 300 && <button type="button" className="person-more" aria-expanded={expanded}
      onClick={() => setExpanded(!expanded)}>{expanded ? t('person.less') : t('person.more')}</button>}
  </section>
}

function Roles({ title, path }: { title: number; path: string }) {
  const { lang, t } = useI18n()
  const de = lang === 'de'
  useMarks()
  const blocked = new Set(blockedTags('hentais').map(tagKey))
  const q = useInfiniteQuery({
    ...options, queryKey: ['hentai', 'voice', path], initialPageParam: 1,
    queryFn: ({ signal, pageParam }) => credit<VoiceInfo>(path + '/' + pageParam, signal),
    getNextPageParam: (last, _, page) => last.characterMedia.pageInfo?.hasNextPage && page < 100 ? page + 1 : undefined,
  })
  const pages = q.data?.pages ?? []
  const staff = pages[0]
  if (!staff) return <QueryState error={q.isError} retry={q.refetch} />
  const seen = new Set<string>()
  const credits = pages.flatMap(page => page.characterMedia.edges)
    .filter(({ node }) => node.id !== title && !mediaTags(node).some(tag => blocked.has(tagKey(tag))))
    .flatMap(({ node, characters }) => characters.filter(named).map(person => {
      const key = node.id + '-' + person.id
      if (seen.has(key)) return null
      seen.add(key)
      const detail = <>
        <CatalogArt src={catalogImage(person.image?.large)} />
        <span>{nameOf(person)}<small>{mediaTitle(node, lang)}{node.startDate?.year && ' · ' + node.startDate.year}</small></span>
      </>
      return node.isAdult
        ? <Link key={key} className="hc-cast-entry" to={'/hentais/online/' + node.id}>{detail}<Icon name="right" size={18} /></Link>
        : <div key={key} className="hc-cast-entry">{detail}</div>
    })).filter(Boolean)
  return <>
    {(staff.dateOfBirth?.year || staff.homeTown || staff.description) && <div className="person-bio">
      {staff.dateOfBirth?.year && <p>{t('person.born')} · {staff.dateOfBirth.year}</p>}
      {staff.homeTown && <p>{staff.homeTown}</p>}
      <Bio text={staff.description} />
    </div>}
    <section className="person-works">
      <h3 className="person-h">{de ? 'Weitere Rollen' : 'Other roles'}</h3>
      {credits}
      {!credits.length && <p className="person-empty">{de ? 'Keine weiteren Rollen auf dieser Seite.' : 'No other roles on this page.'}</p>}
      {q.isFetchNextPageError ? <QueryState error retry={q.fetchNextPage} />
        : q.hasNextPage && <button type="button" className="person-chip" disabled={q.isFetchingNextPage} onClick={() => void q.fetchNextPage()}>
          {q.isFetchingNextPage ? '…' : de ? 'Weitere Rollen laden' : 'Load more roles'}
        </button>}
    </section>
  </>
}
