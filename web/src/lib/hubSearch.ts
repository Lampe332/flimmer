// A query is evaluated against the already available catalogue. No search
// terms, viewing data or descriptions are sent to a spelling service.
export const foldSearch = (s: string) => s.toLowerCase().normalize('NFKD')
  .replace(/\p{M}/gu, '').replace(/ß/g, 'ss').replace(/[’'`]/g, '')
  .replace(/[^\p{L}\p{N}]+/gu, ' ').trim()

// A short bilingual vocabulary for common settings, jobs and plot clues.
// These are only search equivalents. Tags stay exact.
const groups = [
  'isekai wiedergeburt wiedergeboren reincarnation reincarnated reborn anotherworld',
  'welt world worlds', 'fremd fremde fremden andere anderen another different',
  'held helden heldin hero heroes heroine', 'heiler heilerin heilen heilt heal healing healer',
  'magie magier magisch magische magic wizard magician mage sorcerer', 'hexe witch witches',
  'elf elfe elfen elves elven', 'demon damon daemon damonen damonin demons',
  'konig koenig king', 'konigin koenigin queen', 'prinzessin princess', 'prinz prince',
  'ritter ritterin knight knights', 'krieger kriegerin warrior warriors', 'schwert sword swords',
  'konigreich koenigreich kingdom', 'schloss burg castle palace konigspalast palast', 'drache drachen dragon dragons',
  'gottin goettin goddess', 'engel angel', 'vampir vampire', 'monster monsters',
  'wald forest woods', 'dorf village', 'stadt city town', 'insel island', 'meer ocean sea', 'berg berge mountain mountains', 'see lake',
  'strand beach seaside', 'sommer summer', 'urlaub vacation holiday', 'hotel inn',
  'zug train', 'bahnhof station', 'zeit time', 'zeitreise zeitreisen timetravel',
  'vergangenheit past', 'zukunft future', 'rache revenge vengeance',
  'kampf kampft kaempft kampfen kaempfen fight fights fighting battle combat',
  'kolosseum koloseum colosseum coliseum arena', 'abenteuer adventure adventurer abenteurer', 'rettet retten save saves rescue rescues',
  'aufwacht aufwach erwacht wacht wakes awakens', 'portal portale portalwelt transported',
  'verliert verloren lost loses', 'gedachtnis erinnerung erinnerungen memory memories amnesia',
  'kaiser imperator emperor', 'imperium reich empire',
  'roboter robot mecha', 'raumschiff spaceship', 'weltraum weltall space', 'spiel game games',
  'verwandelt verwandlung transformation transforms', 'bibliothek library', 'buch book books',
  'sportlerin athlet athlete', 'musik music', 'band musiker musician', 'schwimmen swimming pool schwimmbad',
  'laden geschaft shop store', 'kochin koch cook chefkoch', 'stadtchen kleinstadt smalltown', 'liebe love romance romantic romantik',
  'freund freundin freunde friends friend', 'nachbar nachbarin nachbarn neighbor neighbour neighbors',
  'frau frauen woman women wife', 'mann manner men man husband', 'paar couple',
  'hochzeit heirat heiraten wedding marriage married', 'geheimnis secret mystery',
  'arbeit arbeitet work works working job', 'buro buero office workplace burokauffrau', 'angestellter angestellte worker employee', 'firma company business',
  'chefin chef boss manager', 'kollegin kollege coworker colleague', 'sekretarin secretary',
  'arzt arztin aerztin doctor physician', 'nurse nurses krankenschwester pflegerin', 'klinik hospital krankenhaus clinic',
  'universitat uni university college campus', 'schule school academy akademie',
  'lehrerin lehrer teacher professor', 'polizei police officer', 'dieb thief',
  'restaurant cafe', 'waitress kellnerin', 'hausmadchen dienstmadchen maid maids',
  'haare haar haaren hair haired', 'lang lange langen long', 'kurz kurze kurzen short', 'blond blonde blonden blondes', 'rot rote roten rotes red redhead',
  'blau blaue blauen blaues blue', 'rosa pink', 'grun grune grunen green',
  'schwarz schwarze schwarzen black', 'weiss weisse weissen white', 'silber silver',
  'brille glasses', 'augen eyes', 'sport sports', 'komodie komoedie comedy funny lustig',
]
const concepts = new Map<string, string>()
for (const group of groups) {
  const names = group.split(' ')
  for (const name of names) concepts.set(name, names[0]!)
}

const filler = new Set(('ich suche such den die das der dem des nach einen ein einem eine einer eines wo wie was von vom mit und oder als ' +
  'ist sind im in am an auf bei finde findest kennst mich mir welchen welcher dieser dieses aus zu zur zum fur fuer da kommt wird sich er sie es hat habe haben geht uber um so dieser ' +
  'anime hentai serie film folge gibt bitte war dort man so etwas ' +
  'the of and a an for where about in with into from at is are who has that to episode show').split(' '))

export type SearchDocument = {
  heading: string
  compact: string
  fields: string[][]
}

function terms(text: string) {
  const normalized = foldSearch(text)
  const expanded = clues(normalized)
  const tokens = expanded === normalized ? normalized : normalized + ' ' + expanded
  return [...new Set(tokens.split(' ').filter(Boolean))]
}

export function searchDocument(title: string, aliases = '', facets = '', description = ''): SearchDocument {
  const heading = foldSearch(title)
  return {
    heading,
    compact: heading.replaceAll(' ', ''),
    fields: [terms(heading), terms(aliases), terms(facets), terms(description)],
  }
}

// Bounded optimal string alignment. A swap of adjacent letters costs one edit.
function close(a: string, b: string, limit: number) {
  if (Math.abs(a.length - b.length) > limit || !limit || b.length > 52) return false
  let prev2 = new Uint8Array(b.length + 1)
  let prev = Uint8Array.from(prev2, (_, i) => i)
  let row = new Uint8Array(b.length + 1)
  for (let i = 1; i <= a.length; i++) {
    row[0] = i
    let min = i
    for (let j = 1; j <= b.length; j++) {
      let cost = Math.min(prev[j]! + 1, row[j - 1]! + 1, prev[j - 1]! + Number(a[i - 1] !== b[j - 1]))
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) {
        cost = Math.min(cost, prev2[j - 2]! + 1)
      }
      row[j] = cost
      min = Math.min(min, cost)
    }
    if (min > limit) return false
    const spare = prev2
    prev2 = prev
    prev = row
    row = spare
  }
  return prev[b.length]! <= limit
}

const tolerance = (word: string) => word.length > 40 || /\d/.test(word) ? 0 :
  word.length >= 11 ? 3 : word.length >= 7 ? 2 : word.length >= 4 ? 1 : 0

function tokenScore(input: string, several: boolean) {
  const memo = new Map<string, number>()
  const limit = tolerance(input)
  const numeric = /^\d+$/.test(input)
  const group = concepts.get(input)
  const spellings = new Set<string>()
  if (!group && input.length >= 5) {
    for (const [word, concept] of concepts) if (close(input, word, 1)) spellings.add(concept)
  }
  return (word: string) => {
    const known = memo.get(word)
    if (known != null) return known
    const concept = concepts.get(word)
    const score = word === input ? 10
      : concept && group === concept ? 9
      : !numeric && word.startsWith(input) ? 8
      : input.length >= 4 && word.includes(input) ? 7
      : close(input, word, limit) ? 6
      : concept && spellings.has(concept) ? 5
      : several && input.length >= 5 && limit === 1 && input[0] === word[0] && close(input, word, 2) ? 3 : 0
    memo.set(word, score)
    return score
  }
}

const weights = [10, 8, 7, 4]

// Collapse common multi-word clues before matching individual terms.
function clues(text: string) {
  return text.replace(/\b(?:andere[nr]? welt|another world|parallelwelt)\b/g, 'isekai')
    .replace(/\b(?:zeitreise[n]?|time travel|zeit (?:zuruckdrehen|zuruckspulen))\b/g, 'timetravel')
    .replace(/\b(?:rothaarig\w*|redhead)\b/g, 'rot haare')
    .replace(/\b(?:blauhaarig\w*)\b/g, 'blau haare')
    .replace(/\b(?:d[aä]monenk[oö]nig)\b/g, 'damon konig')
}

export function makeSearch(query: string) {
  const raw = foldSearch(query)
  const compact = raw.replaceAll(' ', '')
  const meaningful = terms(clues(raw)).filter(word => !filler.has(word))
  const words = meaningful.length ? meaningful : terms(raw)
  const tests = words.slice(0, 16).map(word => tokenScore(word, words.length > 1))
  const numbers = words.filter(word => /^\d+$/.test(word))
  const limit = tolerance(compact)
  return (doc: SearchDocument) => {
    if (!raw) return 1
    if (doc.heading === raw || doc.compact === compact) return 220
    if (numbers.some(n => !doc.fields[0]!.includes(n) && !doc.fields[2]!.includes(n))) return 0
    if (doc.heading.startsWith(raw + ' ')) return 200
    if (compact.length >= 4 && !/\d/.test(compact) && doc.compact.includes(compact)) return 175
    // File names often end with the episode number.
    const base = doc.compact.replace(/\d{1,3}$/, '')
    if (compact.length >= 6 && close(compact, base, limit)) return 155
    let total = 0
    let matched = 0
    for (const score of tests) {
      let best = 0
      for (let i = 0; i < doc.fields.length; i++) {
        const weight = weights[i]!
        if (best >= weight * 10) break
        for (const token of doc.fields[i]!) {
          const quality = score(token)
          if (quality === 3 && i > 1) continue
          best = Math.max(best, quality * weight)
          if (best >= weight * 10) break
        }
      }
      if (best) matched++
      total += best
    }
    if (!matched || matched < Math.ceil(tests.length * 2 / 3)) return 0
    return total / tests.length
  }
}

export function labelMatcher(query: string) {
  const score = makeSearch(query)
  return (name: string) => score(searchDocument(name)) > 0
}

