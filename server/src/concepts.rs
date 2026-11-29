//! Genre and theme words in a search ("dark fantesy", "romance story comedy teenie love", "film sur un requin"):
//! a small local dictionary in several languages maps them to TMDB genres and keywords, typos allowed as in the
//! title search. When most of the query's words are such words, `/discover` finds works that fit the description,
//! shown beside the title search. Keyword ids were looked up once on TMDB (`/search/keyword`) and live here.

use std::collections::HashSet;

use serde::Serialize;
use serde_json::Value;

use crate::{
    known::{distance, normalize},
    model::{self, MediaType},
    search::Hit,
};

/// Share of the query's content words that must be genre or theme words for the description search to run.
pub const MIN_SHARE: f64 = 0.6;
/// The share that is enough once two or more genres or themes were named ("lustiger film mit hunden in einer wohnung").
const MIN_SHARE_MANY: f64 = 0.5;
/// Votes a work needs to be offered for a description.
const MOVIE_VOTES: u32 = 150;
const TV_VOTES: u32 = 40;
/// Works taken from each kind's first discover page, and works answered in all.
const MOVIES_TAKEN: usize = 14;
const SHOWS_TAKEN: usize = 6;
pub const MAX_RESULTS: usize = 20;
/// Fewer works than this with every concept at once: any of them is enough.
pub const RELAX_BELOW: usize = 5;
/// Longest phrase looked up as one dictionary entry, in words.
const MAX_PHRASE: usize = 3;
/// Shown name languages: German, English, French, Spanish, Italian (in this order in `Concept::names`).
const NAME_LANGS: [&str; 5] = ["de", "en", "fr", "es", "it"];

/// Words that carry no genre or theme ("film über einen hai", "pelicula de viaje en el tiempo").
const STOP: &[&str] = &[
    "film", "filme", "films", "movie", "movies", "serie", "series", "serien", "show", "shows", "story", "stories",
    "geschichte", "about", "uber", "ueber", "von", "vom", "einen", "eine", "ein", "einem", "einer", "eines", "der",
    "die", "das", "den", "dem", "des", "mit", "im", "in", "am", "an", "auf", "und", "oder", "fur", "fuer", "the", "a",
    "of", "with", "and", "or", "on", "le", "la", "les", "l", "un", "une", "du", "de", "d", "sur", "avec", "et", "el",
    "los", "las", "con", "y", "una", "sobre", "il", "lo", "gli", "di", "che", "pelicula", "peliculas", "en", "dans",
    "ou", "o", "e", "per", "su", "uno", "del", "al", "zum", "zur", "wo", "where", "who", "wer", "some", "etwas",
    "irgendwas", "sowas", "something", "like", "wie", "comme", "como", "come", "ich", "i", "je", "want", "will",
    "mochte", "suche", "film's", "kino", "cinema", "cine", "tv", "doc",
];

#[derive(Debug, PartialEq, Eq)]
pub enum Kind {
    Genre,
    Theme,
}

#[derive(Debug)]
pub struct Concept {
    pub id: &'static str,
    pub kind: Kind,
    /// Shown name in `NAME_LANGS` order.
    pub names: [&'static str; 5],
    pub movie_genres: &'static [u32],
    pub tv_genres: &'static [u32],
    /// TMDB keyword ids, any of them fits.
    pub keywords: &'static [u32],
    /// Normalized words and phrases (stop words left out) that name it.
    words: &'static [&'static str],
}

impl Concept {
    /// The shown name in the request's language, English when it has none.
    pub fn name(&self, lang: &str) -> &'static str {
        let short = lang.get(..2).unwrap_or("en");
        NAME_LANGS.iter().position(|l| *l == short).map_or(self.names[1], |i| self.names[i])
    }
}

const fn genre(id: &'static str, names: [&'static str; 5], movie: &'static [u32], tv: &'static [u32], words: &'static [&'static str]) -> Concept {
    Concept { id, kind: Kind::Genre, names, movie_genres: movie, tv_genres: tv, keywords: &[], words }
}

const fn theme(id: &'static str, names: [&'static str; 5], keywords: &'static [u32], words: &'static [&'static str]) -> Concept {
    Concept { id, kind: Kind::Theme, names, movie_genres: &[], tv_genres: &[], keywords, words }
}

/// TMDB movie genres, their TV counterparts (TV has no horror, romance, thriller, history or music), and themes.
pub static CONCEPTS: &[Concept] = &[
    genre("action", ["Action", "Action", "Action", "Acción", "Azione"], &[28], &[10759], &["action", "actionfilm", "accion", "azione"]),
    genre("adventure", ["Abenteuer", "Adventure", "Aventure", "Aventura", "Avventura"], &[12], &[10759], &["abenteuer", "abenteuerfilm", "adventure", "aventure", "aventura", "avventura"]),
    genre("animation", ["Animation", "Animation", "Animation", "Animación", "Animazione"], &[16], &[16], &["animation", "animationsfilm", "animiert", "animierte", "animierter", "animiertes", "animierten", "animated", "zeichentrick", "zeichentrickfilm", "trickfilm", "cartoon", "cartoons", "animacion", "animazione", "dessin anime", "dibujos animados", "cartoni animati"]),
    genre("comedy", ["Komödie", "Comedy", "Comédie", "Comedia", "Commedia"], &[35], &[35], &["komodie", "komoedie", "komodien", "comedy", "comedie", "comedia", "commedia", "lustig", "lustige", "lustiger", "lustigen", "lustiges", "witzig", "witzige", "witziger", "komisch", "funny", "hilarious", "humor", "humour", "umorismo"]),
    genre("romcom", ["Romantische Komödie", "Romantic comedy", "Comédie romantique", "Comedia romántica", "Commedia romantica"], &[10749, 35], &[35], &["romcom", "rom com", "romantic comedy", "romantische komodie", "comedie romantique", "comedia romantica", "commedia romantica"]),
    genre("crime", ["Krimi", "Crime", "Policier", "Crimen", "Crimine"], &[80], &[80], &["krimi", "krimis", "kriminalfilm", "krimiserie", "krimiserien", "krimireihe", "verbrechen", "crime", "policier", "crimen", "criminal", "poliziesco", "crimine"]),
    genre("documentary", ["Dokumentarfilm", "Documentary", "Documentaire", "Documental", "Documentario"], &[99], &[99], &["doku", "dokus", "dokumentation", "dokumentarfilm", "documentary", "documentaries", "docu", "documentaire", "documental", "documentario", "reportage"]),
    genre("drama", ["Drama", "Drama", "Drame", "Drama", "Dramma"], &[18], &[18], &["drama", "dramen", "drame", "dramma"]),
    genre("family", ["Familie", "Family", "Familial", "Familia", "Famiglia"], &[10751], &[10751], &["familie", "familienfilm", "family", "famille", "familial", "familia", "famiglia"]),
    genre("kids", ["Kinder", "Kids", "Enfants", "Niños", "Bambini"], &[10751], &[10762], &["kinder", "kinderfilm", "kinderserie", "kids", "children", "enfants", "enfant", "ninos", "infantil", "bambini"]),
    genre("fantasy", ["Fantasy", "Fantasy", "Fantastique", "Fantasía", "Fantasy"], &[14], &[10765], &["fantasy", "fantasie", "fantastique", "fantasia", "fantastico"]),
    genre("history", ["Historie", "History", "Histoire", "Historia", "Storia"], &[36], &[], &["historienfilm", "historisch", "historische", "history", "historical", "historique", "historia", "historico", "storico", "storia"]),
    genre("horror", ["Horror", "Horror", "Horreur", "Terror", "Horror"], &[27], &[], &["horror", "horrorfilm", "grusel", "gruselig", "gruselfilm", "scary", "spooky", "horreur", "terror", "orrore"]),
    genre("music", ["Musik", "Music", "Musique", "Música", "Musica"], &[10402], &[], &["musik", "musikfilm", "music", "musique", "musica"]),
    genre("mystery", ["Mystery", "Mystery", "Mystère", "Misterio", "Mistero"], &[9648], &[9648], &["mystery", "mysterie", "mystere", "misterio", "mistero", "ratsel"]),
    genre("romance", ["Liebesfilm", "Romance", "Romance", "Romance", "Romantico"], &[10749], &[], &["romance", "romantik", "romantisch", "romantische", "romantic", "romantique", "romantico", "romantica", "liebe", "love", "amour", "amor", "amore", "liebesfilm", "liebesgeschichte", "lovestory"]),
    genre("scifi", ["Science-Fiction", "Science fiction", "Science-fiction", "Ciencia ficción", "Fantascienza"], &[878], &[10765], &["scifi", "sci fi", "science fiction", "sciencefiction", "ciencia ficcion", "fantascienza"]),
    genre("thriller", ["Thriller", "Thriller", "Thriller", "Suspense", "Thriller"], &[53], &[], &["thriller", "spannend", "spannung", "suspense"]),
    genre("war", ["Krieg", "War", "Guerre", "Bélica", "Guerra"], &[10752], &[10768], &["krieg", "kriegsfilm", "war", "guerre", "guerra", "belica"]),
    genre("western", ["Western", "Western", "Western", "Western", "Western"], &[37], &[37], &["western", "wildwest", "wilder westen", "far west", "oeste"]),
    genre("reality", ["Reality-TV", "Reality TV", "Téléréalité", "Telerrealidad", "Reality"], &[], &[10764], &["reality", "realityshow", "telerealite", "telerrealidad"]),
    genre("soap", ["Seifenoper", "Soap", "Feuilleton", "Telenovela", "Soap opera"], &[], &[10766], &["seifenoper", "soap", "soap opera", "telenovela", "feuilleton"]),
    theme("anime", ["Anime", "Anime", "Anime", "Anime", "Anime"], &[210024], &["anime", "animes"]),
    theme("dark-fantasy", ["Dark Fantasy", "Dark fantasy", "Dark fantasy", "Fantasía oscura", "Dark fantasy"], &[177895], &["dark fantasy", "fantasy sombre", "fantasia oscura"]),
    theme("time-travel", ["Zeitreise", "Time travel", "Voyage dans le temps", "Viaje en el tiempo", "Viaggio nel tempo"], &[4379], &["zeitreise", "zeitreisen", "zeitmaschine", "time travel", "timetravel", "time machine", "voyage temps", "viaje tiempo", "viajes tiempo", "viaggio tempo", "viaggi tempo"]),
    theme("time-loop", ["Zeitschleife", "Time loop", "Boucle temporelle", "Bucle temporal", "Loop temporale"], &[10854], &["zeitschleife", "time loop", "boucle temporelle", "bucle temporal", "loop temporale"]),
    theme("shark", ["Hai", "Shark", "Requin", "Tiburón", "Squalo"], &[15097], &["hai", "haie", "haifisch", "haifische", "shark", "sharks", "requin", "requins", "tiburon", "tiburones", "squalo", "squali"]),
    theme("dragon", ["Drache", "Dragon", "Dragon", "Dragón", "Drago"], &[12554], &["drache", "drachen", "dragon", "dragons", "dragones", "drago", "draghi"]),
    theme("space", ["Weltraum", "Space", "Espace", "Espacio", "Spazio"], &[9882, 252634], &["weltraum", "weltall", "raumschiff", "space", "outer space", "espace", "espacio", "spazio", "kosmos", "cosmos"]),
    theme("space-opera", ["Space Opera", "Space opera", "Space opera", "Ópera espacial", "Space opera"], &[161176], &["space opera", "opera espacial"]),
    theme("christmas", ["Weihnachten", "Christmas", "Noël", "Navidad", "Natale"], &[207317], &["weihnachten", "weihnachts", "weihnacht", "weihnachtsfilm", "christmas", "xmas", "noel", "navidad", "navideno", "natale", "natalizio"]),
    theme("halloween", ["Halloween", "Halloween", "Halloween", "Halloween", "Halloween"], &[3335], &["halloween"]),
    theme("superhero", ["Superheld", "Superhero", "Super-héros", "Superhéroe", "Supereroe"], &[9715], &["superheld", "superhelden", "superheldin", "superhero", "superheroes", "superheros", "super heros", "super heroes", "superheroe", "supereroe", "supereroi"]),
    theme("teen", ["Teenie", "Teen", "Ado", "Adolescentes", "Adolescenti"], &[6270, 296608, 11870], &["teenie", "teenies", "teen", "teens", "teenager", "teenagers", "jugend", "jugendliche", "ado", "ados", "adolescent", "adolescents", "adolescente", "adolescentes", "adolescenti", "highschool", "high school"]),
    theme("school", ["Schule", "School", "École", "Escuela", "Scuola"], &[10873], &["schule", "school", "ecole", "escuela", "scuola", "internat", "boarding school"]),
    theme("college", ["College", "College", "Université", "Universidad", "Università"], &[3616], &["college", "uni", "universitat", "universite", "universidad", "universita"]),
    theme("true-crime", ["True Crime", "True crime", "True crime", "Crimen real", "True crime"], &[33722], &["true crime", "truecrime", "crimen real"]),
    theme("zombie", ["Zombie", "Zombie", "Zombie", "Zombi", "Zombie"], &[12377], &["zombie", "zombies", "zombi", "zombis"]),
    theme("vampire", ["Vampir", "Vampire", "Vampire", "Vampiro", "Vampiro"], &[3133], &["vampir", "vampire", "vampires", "vampiro", "vampiros", "vampiri"]),
    theme("werewolf", ["Werwolf", "Werewolf", "Loup-garou", "Hombre lobo", "Lupo mannaro"], &[12564], &["werwolf", "werwolfe", "werewolf", "werewolves", "loup garou", "loups garous", "hombre lobo", "lupo mannaro"]),
    theme("witch", ["Hexe", "Witch", "Sorcière", "Bruja", "Strega"], &[616], &["hexe", "hexen", "witch", "witches", "sorciere", "sorcieres", "bruja", "brujas", "strega", "streghe"]),
    theme("wizard", ["Zauberer", "Wizard", "Sorcier", "Mago", "Mago"], &[177912], &["zauberer", "magier", "wizard", "wizards", "sorcier", "sorciers", "mago", "magos", "maghi"]),
    theme("magic", ["Magie", "Magic", "Magie", "Magia", "Magia"], &[2343], &["magie", "magisch", "zauber", "zauberei", "magic", "magical", "magique", "magia", "magico"]),
    theme("alien", ["Außerirdische", "Aliens", "Extraterrestres", "Extraterrestres", "Alieni"], &[9951, 273439, 14909], &["alien", "aliens", "ausserirdische", "ausserirdischer", "ausserirdischen", "extraterrestre", "extraterrestres", "extraterrestri", "alieni", "ufo", "ufos"]),
    theme("robot", ["Roboter", "Robot", "Robot", "Robot", "Robot"], &[14544, 10891], &["roboter", "robot", "robots", "robotico", "androide", "android", "cyborg"]),
    theme("ai", ["Künstliche Intelligenz", "Artificial intelligence", "Intelligence artificielle", "Inteligencia artificial", "Intelligenza artificiale"], &[310], &["kunstliche intelligenz", "artificial intelligence", "intelligence artificielle", "inteligencia artificial", "intelligenza artificiale"]),
    theme("dystopia", ["Dystopie", "Dystopia", "Dystopie", "Distopía", "Distopia"], &[4565, 4458], &["dystopie", "dystopisch", "dystopia", "dystopian", "dystopique", "distopia", "distopico", "dystopien"]),
    theme("post-apocalyptic", ["Postapokalypse", "Post-apocalyptic", "Post-apocalyptique", "Postapocalíptico", "Post-apocalittico"], &[4458], &["postapokalyptisch", "post apokalyptisch", "postapokalypse", "endzeit", "endzeitfilm", "postapocalyptic", "post apocalyptic", "postapocalyptique", "postapocaliptico", "postapocalittico"]),
    theme("apocalypse", ["Apokalypse", "Apocalypse", "Apocalypse", "Apocalipsis", "Apocalisse"], &[12332, 4458], &["apokalypse", "weltuntergang", "apocalypse", "apocalipsis", "apocalisse"]),
    theme("serial-killer", ["Serienmörder", "Serial killer", "Tueur en série", "Asesino en serie", "Serial killer"], &[10714], &["serienmorder", "serienkiller", "serial killer", "tueur", "asesino", "assassino"]),
    theme("assassin", ["Auftragskiller", "Hitman", "Tueur à gages", "Sicario", "Sicario"], &[782], &["auftragskiller", "auftragsmorder", "killer", "hitman", "assassin", "assassins", "sicario", "sicarios"]),
    theme("heist", ["Raubüberfall", "Heist", "Braquage", "Atraco", "Rapina"], &[10051, 15363], &["heist", "heists", "raub", "raubzug", "einbrecher", "coup", "casse", "raububerfall", "uberfall", "bankraub", "einbruch", "braquage", "atraco", "rapina", "colpo"]),
    theme("martial-arts", ["Kampfkunst", "Martial arts", "Arts martiaux", "Artes marciales", "Arti marziali"], &[779], &["kampfkunst", "kampfsport", "martial arts", "kung fu", "kungfu", "karate", "arts martiaux", "artes marciales", "arti marziali"]),
    theme("samurai", ["Samurai", "Samurai", "Samouraï", "Samurái", "Samurai"], &[1462], &["samurai", "samurais", "samourai"]),
    theme("ninja", ["Ninja", "Ninja", "Ninja", "Ninja", "Ninja"], &[10278], &["ninja", "ninjas"]),
    theme("pirate", ["Piraten", "Pirates", "Pirates", "Piratas", "Pirati"], &[12988], &["pirat", "piraten", "pirate", "pirates", "pirata", "piratas", "pirati"]),
    theme("dinosaur", ["Dinosaurier", "Dinosaurs", "Dinosaures", "Dinosaurios", "Dinosauri"], &[12616, 381574], &["dinosaurier", "dinosauriern", "dinosaurierfilm", "saurier", "dino", "dinos", "dinosaur", "dinosaurs", "dinosaure", "dinosaures", "dinosaurio", "dinosaurios", "dinosauro", "dinosauri"]),
    theme("ghost", ["Geister", "Ghosts", "Fantômes", "Fantasmas", "Fantasmi"], &[162846, 10224, 3358], &["geist", "geister", "gespenst", "gespenster", "spuk", "spukhaus", "ghost", "ghosts", "haunted house", "fantome", "fantomes", "maison hantee", "fantasma", "fantasmas", "fantasmi", "casa encantada"]),
    theme("demon", ["Dämonen", "Demons", "Démons", "Demonios", "Demoni"], &[15001, 2626, 9712], &["damon", "damonen", "daemon", "demon", "demons", "demonio", "demonios", "demone", "demoni", "exorzismus", "exorcism", "exorcisme", "exorcismo", "besessenheit"]),
    theme("monster", ["Monster", "Monsters", "Monstres", "Monstruos", "Mostri"], &[1299, 11100], &["monster", "monstre", "monstres", "monstruo", "monstruos", "mostro", "mostri", "kaiju", "riesenmonster"]),
    theme("spy", ["Spionage", "Spies", "Espionnage", "Espías", "Spie"], &[470], &["spion", "spione", "spionage", "geheimagent", "agent", "agenten", "spy", "spies", "espion", "espionnage", "espia", "espias", "spia"]),
    theme("prison", ["Gefängnis", "Prison", "Prison", "Cárcel", "Prigione"], &[378], &["gefangnis", "knast", "prison", "prision", "carcel", "prigione"]),
    theme("survival", ["Überleben", "Survival", "Survie", "Supervivencia", "Sopravvivenza"], &[10349], &["uberleben", "ueberleben", "survival", "survie", "supervivencia", "sopravvivenza"]),
    theme("road-trip", ["Roadtrip", "Road trip", "Road trip", "Viaje por carretera", "Viaggio on the road"], &[7312], &["roadtrip", "road trip", "roadmovie"]),
    theme("coming-of-age", ["Erwachsenwerden", "Coming of age", "Passage à l'âge adulte", "Madurez", "Formazione"], &[10683], &["coming age", "erwachsenwerden", "erwachsen werden"]),
    theme("true-story", ["Wahre Begebenheit", "True story", "Histoire vraie", "Historia real", "Storia vera"], &[9672], &["wahre begebenheit", "wahren begebenheit", "wahre", "histoire vraie", "historia real", "storia vera"]),
    theme("biography", ["Biografie", "Biography", "Biographie", "Biografía", "Biografia"], &[5565], &["biografie", "biographie", "biography", "biopic", "biografia"]),
    theme("sports", ["Sport", "Sports", "Sport", "Deportes", "Sport"], &[6075], &["sport", "sports", "sportfilm", "deporte", "deportes"]),
    theme("football", ["Fußball", "Soccer", "Football", "Fútbol", "Calcio"], &[13042], &["fussball", "soccer", "football", "futbol", "calcio"]),
    theme("boxing", ["Boxen", "Boxing", "Boxe", "Boxeo", "Pugilato"], &[209476], &["boxen", "boxer", "boxing", "boxe", "boxeo", "pugilato"]),
    theme("racing", ["Autorennen", "Racing", "Course automobile", "Carreras", "Corse"], &[830], &["autorennen", "rennen", "rennfahrer", "racing", "car race", "course automobile", "carreras", "corse"]),
    theme("cyberpunk", ["Cyberpunk", "Cyberpunk", "Cyberpunk", "Cyberpunk", "Cyberpunk"], &[12190], &["cyberpunk"]),
    theme("steampunk", ["Steampunk", "Steampunk", "Steampunk", "Steampunk", "Steampunk"], &[10028], &["steampunk"]),
    theme("mafia", ["Mafia", "Mafia", "Mafia", "Mafia", "Mafia"], &[10391, 3149], &["mafia", "mafiosi", "mafioso", "gangster", "gangsters", "gangsterfilm"]),
    theme("medieval", ["Mittelalter", "Medieval", "Moyen Âge", "Edad Media", "Medioevo"], &[161257, 10466], &["mittelalter", "mittelalterlich", "ritter", "medieval", "middle ages", "knight", "knights", "moyen age", "chevalier", "chevaliers", "edad media", "caballero", "caballeros", "medioevo", "cavaliere", "cavalieri"]),
    theme("vikings", ["Wikinger", "Vikings", "Vikings", "Vikingos", "Vichinghi"], &[363879], &["wikinger", "viking", "vikings", "vikingos", "vichinghi"]),
    theme("ww2", ["Zweiter Weltkrieg", "World War II", "Seconde Guerre mondiale", "Segunda Guerra Mundial", "Seconda guerra mondiale"], &[1956], &["zweiter weltkrieg", "weltkrieg", "ww2", "wwii", "world war ii", "world war 2", "seconde guerre mondiale", "segunda guerra mundial", "seconda guerra mondiale"]),
    theme("cold-war", ["Kalter Krieg", "Cold War", "Guerre froide", "Guerra Fría", "Guerra fredda"], &[2106], &["kalter krieg", "kalten krieg", "cold war", "guerre froide", "guerra fria", "guerra fredda"]),
    theme("nazi", ["Nazis", "Nazis", "Nazis", "Nazis", "Nazisti"], &[2652], &["nazi", "nazis", "nazisti"]),
    theme("cooking", ["Kochen", "Cooking", "Cuisine", "Cocina", "Cucina"], &[1918], &["kochen", "koch", "kochin", "cooking", "cook", "chef", "cuisine", "cocina", "cucina"]),
    theme("dog", ["Hund", "Dog", "Chien", "Perro", "Cane"], &[15162], &["hund", "hunde", "hunden", "hundefilm", "welpe", "welpen", "dog", "dogs", "puppy", "puppies", "doggy", "chien", "chiens", "perro", "perros", "cane", "cani"]),
    theme("cat", ["Katze", "Cat", "Chat", "Gato", "Gatto"], &[977], &["katze", "katzen", "cat", "cats", "chat", "chats", "gato", "gatos", "gatto", "gatti"]),
    theme("horse", ["Pferd", "Horse", "Cheval", "Caballo", "Cavallo"], &[2673], &["pferd", "pferde", "horse", "horses", "cheval", "chevaux", "caballo", "caballos", "cavallo", "cavalli"]),
    theme("video-game", ["Videospiel", "Video game", "Jeu vidéo", "Videojuego", "Videogioco"], &[282], &["videospiel", "videospiele", "videogame", "video game", "jeu video", "videojuego", "videogioco", "gamer", "gaming"]),
    theme("musical", ["Musical", "Musical", "Comédie musicale", "Musical", "Musical"], &[4344], &["musical", "musicals", "comedie musicale", "comedia musical"]),
    theme("dance", ["Tanz", "Dance", "Danse", "Baile", "Danza"], &[1691], &["tanz", "tanzen", "tanzfilm", "dance", "dancing", "danse", "baile", "danza"]),
    theme("revenge", ["Rache", "Revenge", "Vengeance", "Venganza", "Vendetta"], &[9748], &["rache", "revenge", "vengeance", "venganza", "vendetta"]),
    theme("conspiracy", ["Verschwörung", "Conspiracy", "Complot", "Conspiración", "Cospirazione"], &[10410], &["verschworung", "conspiracy", "complot", "conspiracion", "cospirazione"]),
    theme("disaster", ["Katastrophe", "Disaster", "Catastrophe", "Desastre", "Catastrofe"], &[5096], &["katastrophe", "katastrophenfilm", "naturkatastrophe", "disaster", "catastrophe", "desastre", "catastrofe", "erdbeben", "earthquake", "tsunami", "vulkan", "volcano", "tornado"]),
    theme("pandemic", ["Pandemie", "Pandemic", "Pandémie", "Pandemia", "Pandemia"], &[188973], &["pandemie", "pandemic", "pandemia", "virus", "seuche", "epidemie", "outbreak"]),
    theme("island", ["Insel", "Island", "Île", "Isla", "Isola"], &[2041], &["insel", "island", "ile", "isla", "isola"]),
    theme("underwater", ["Unterwasser", "Underwater", "Sous l'eau", "Bajo el agua", "Sott'acqua"], &[14785, 381888, 339], &["unterwasser", "tiefsee", "ozean", "underwater", "deep sea", "ocean", "oceano", "u boot", "uboot", "submarine", "sous marin", "submarino", "sottomarino"]),
    theme("jungle", ["Dschungel", "Jungle", "Jungle", "Jungla", "Giungla"], &[10787], &["dschungel", "urwald", "jungle", "jungla", "giungla"]),
    theme("wedding", ["Hochzeit", "Wedding", "Mariage", "Boda", "Matrimonio"], &[13027], &["hochzeit", "wedding", "mariage", "boda", "matrimonio"]),
    theme("friendship", ["Freundschaft", "Friendship", "Amitié", "Amistad", "Amicizia"], &[6054], &["freundschaft", "friendship", "amitie", "amistad", "amicizia"]),
    theme("lgbt", ["LGBTQ", "LGBTQ", "LGBTQ", "LGBTQ", "LGBTQ"], &[158718], &["lgbt", "lgbtq", "queer", "schwul", "lesbisch", "gay", "lesbian", "homosexuell"]),
    theme("hospital", ["Krankenhaus", "Hospital", "Hôpital", "Hospital", "Ospedale"], &[11612], &["krankenhaus", "klinik", "hospital", "hopital", "ospedale"]),
    theme("courtroom", ["Gericht", "Courtroom", "Tribunal", "Juicio", "Tribunale"], &[33519], &["gericht", "gerichtsfilm", "anwalt", "anwalte", "courtroom", "lawyer", "tribunal", "proces", "juicio", "abogado", "avvocato", "tribunale"]),
    theme("police", ["Polizei", "Police", "Police", "Policía", "Polizia"], &[6149, 8015], &["polizei", "polizist", "cop", "cops", "police", "policia", "polizia"]),
    theme("detective", ["Detektiv", "Detective", "Détective", "Detective", "Detective"], &[703], &["detektiv", "detektive", "ermittler", "detective", "detectives", "enqueteur", "inspecteur", "investigatore"]),
    theme("kidnapping", ["Entführung", "Kidnapping", "Enlèvement", "Secuestro", "Rapimento"], &[1930], &["entfuhrung", "entfuhrt", "kidnapping", "kidnapped", "enlevement", "secuestro", "rapimento"]),
    theme("hacker", ["Hacker", "Hacker", "Hacker", "Hacker", "Hacker"], &[2157], &["hacker", "hackers", "hacking"]),
    theme("parallel-world", ["Paralleluniversum", "Parallel world", "Monde parallèle", "Mundo paralelo", "Mondo parallelo"], &[33465, 336874], &["paralleluniversum", "parallelwelt", "multiversum", "multiverse", "parallel world", "parallel universe", "multivers", "monde parallele", "mundo paralelo", "multiverso", "mondo parallelo"]),
    theme("mermaid", ["Meerjungfrau", "Mermaid", "Sirène", "Sirena", "Sirena"], &[5938], &["meerjungfrau", "nixe", "mermaid", "mermaids", "sirene", "sirena"]),
    theme("fairy-tale", ["Märchen", "Fairy tale", "Conte de fées", "Cuento de hadas", "Fiaba"], &[3205, 2710], &["marchen", "fairy tale", "fairytale", "conte fees", "cuento hadas", "fiaba", "fiabe", "fee", "feen", "fairy", "fairies", "hada", "hadas", "fata"]),
    theme("princess", ["Prinzessin", "Princess", "Princesse", "Princesa", "Principessa"], &[7376], &["prinzessin", "prinzessinnen", "princess", "princesse", "princesa", "principessa"]),
    theme("elves", ["Elfen", "Elves", "Elfes", "Elfos", "Elfi"], &[603], &["elfen", "elves", "elfes", "elfos", "elfi"]),
    theme("troll", ["Trolle", "Trolls", "Trolls", "Troles", "Troll"], &[11173], &["troll", "trolle", "trolls", "troles"]),
    theme("unicorn", ["Einhorn", "Unicorn", "Licorne", "Unicornio", "Unicorno"], &[163227], &["einhorn", "einhorner", "unicorn", "unicorns", "licorne", "unicornio", "unicorno"]),
    theme("clown", ["Clown", "Clown", "Clown", "Payaso", "Pagliaccio"], &[3199], &["clown", "clowns", "payaso", "pagliaccio"]),
    theme("doll", ["Puppe", "Doll", "Poupée", "Muñeca", "Bambola"], &[33630], &["puppe", "puppen", "killerpuppe", "killerpuppen", "doll", "dolls", "poupee", "muneca", "bambola"]),
    theme("curse", ["Fluch", "Curse", "Malédiction", "Maldición", "Maledizione"], &[10541], &["verflucht", "curse", "cursed", "maudit", "malediction", "maldicion", "maledizione"]),
    theme("slasher", ["Slasher", "Slasher", "Slasher", "Slasher", "Slasher"], &[12339], &["slasher"]),
    theme("found-footage", ["Found Footage", "Found footage", "Found footage", "Found footage", "Found footage"], &[163053], &["found footage"]),
    theme("mockumentary", ["Mockumentary", "Mockumentary", "Documenteur", "Falso documental", "Mockumentary"], &[11800], &["mockumentary", "documenteur", "falso documental"]),
    theme("isekai", ["Isekai", "Isekai", "Isekai", "Isekai", "Isekai"], &[237451], &["isekai"]),
    theme("mecha", ["Mecha", "Mecha", "Mecha", "Mecha", "Mecha"], &[384065, 10891], &["mecha", "mech", "mechs"]),
    theme("psycho-thriller", ["Psychothriller", "Psychological thriller", "Thriller psychologique", "Thriller psicológico", "Thriller psicologico"], &[12565], &["psychothriller", "psychological thriller", "thriller psychologique", "thriller psicologico"]),
    theme("cult", ["Sekte", "Cult", "Secte", "Secta", "Setta"], &[6158], &["sekte", "sekten", "cult", "secte", "secta", "setta"]),
    theme("cannibal", ["Kannibalen", "Cannibals", "Cannibales", "Caníbales", "Cannibali"], &[14895], &["kannibale", "kannibalen", "cannibal", "cannibals", "cannibale", "canibal", "canibales", "cannibali"]),
    theme("ancient-rome", ["Antikes Rom", "Ancient Rome", "Rome antique", "Antigua Roma", "Antica Roma"], &[5049], &["antikes rom", "alten rom", "romer", "romisches reich", "ancient rome", "rome antique", "antigua roma", "antica roma", "gladiator", "gladiatoren", "gladiators", "gladiateur"]),
    theme("ancient-egypt", ["Altes Ägypten", "Ancient Egypt", "Égypte ancienne", "Antiguo Egipto", "Antico Egitto"], &[157894], &["agypten", "altes agypten", "ancient egypt", "egypte ancienne", "antiguo egipto", "antico egitto", "pharao", "pharaonen", "pyramiden", "mumie", "mumien", "mummy"]),
    theme("mythology", ["Mythologie", "Mythology", "Mythologie", "Mitología", "Mitologia"], &[2036], &["mythologie", "griechische mythologie", "greek mythology", "mythology", "mitologia", "mythologie grecque"]),
    theme("stand-up", ["Stand-up", "Stand-up comedy", "Stand-up", "Monólogo cómico", "Stand-up"], &[9716], &["stand up", "standup", "stand up comedy"]),
    theme("cowboy", ["Cowboys", "Cowboys", "Cow-boys", "Vaqueros", "Cowboy"], &[155291], &["cowboy", "cowboys", "vaquero", "vaqueros"]),
    theme("terrorism", ["Terrorismus", "Terrorism", "Terrorisme", "Terrorismo", "Terrorismo"], &[13015], &["terrorismus", "terrorist", "terroristen", "terrorism", "terrorisme", "terrorismo"]),
    theme("buddy-cop", ["Buddy-Cop", "Buddy cop", "Buddy cop", "Buddy cop", "Buddy cop"], &[167316], &["buddy cop"]),
    theme("london", ["London", "London", "Londres", "Londres", "Londra"], &[212], &["london", "londres", "londra"]),
    theme("paris", ["Paris", "Paris", "Paris", "París", "Parigi"], &[90], &["paris", "parigi"]),
    theme("new-york", ["New York", "New York", "New York", "Nueva York", "New York"], &[181], &["new york", "nyc", "manhattan", "nueva york"]),
    theme("small-town", ["Kleinstadt", "Small town", "Petite ville", "Pueblo", "Piccola città"], &[1415], &["kleinstadt", "small town", "petite ville", "pueblo", "paesino"]),
];

/// Entries close to everyday words ("junge", "which", "allen", "maria", "house"): only typed exactly.
const EXACT: &[&str] = &["jungle", "horse", "witch", "sport", "alien", "mafia", "rache", "puppe", "clown", "ghost", "agent", "monde"];

fn is_stop(w: &str) -> bool {
    STOP.contains(&w)
}

/// `short` is `long` with one doubled letter typed once ("funy" for "funny", "pupe" for "puppe").
fn collapsed(short: &[char], long: &[char]) -> bool {
    long.len() == short.len() + 1 && (1..long.len()).any(|i| long[i] == long[i - 1] && short[..i] == long[..i] && short[i..] == long[i + 1..])
}

/// Two neighbouring letters swapped ("flim" for "film").
fn swapped(a: &[char], b: &[char]) -> bool {
    let d: Vec<usize> = (0..a.len().min(b.len())).filter(|&i| a[i] != b[i]).collect();
    a.len() == b.len() && d.len() == 2 && d[1] == d[0] + 1 && a[d[0]] == b[d[1]] && a[d[1]] == b[d[0]]
}

/// Typo edits allowed between a typed piece and a dictionary entry, by the shorter of the two (so "prince" never
/// becomes "princess"): none below four letters; at four one missing, extra or swapped letter ("movi", "flim"), never
/// a changed one ("live" stays apart from "love"); one from five, two from eight. A doubled letter typed once passes
/// always, also for `exact` entries ("pupe").
fn allowed(a: &[char], b: &[char], exact: bool) -> usize {
    if collapsed(a, b) || collapsed(b, a) {
        return 1;
    }
    if exact {
        return 0;
    }
    match a.len().min(b.len()) {
        0..=3 => 0,
        4 => usize::from(a.len() != b.len() || swapped(a, b)),
        5..=7 => 1,
        _ => 2,
    }
}

fn near(a: &[char], b: &[char], exact: bool) -> Option<usize> {
    let max = allowed(a, b, exact);
    distance(a, b, max).filter(|d| *d <= max)
}

/// A filler word typed with a slip ("movi", "flim", "uber"): it neither names nor hides a description.
fn near_stop(w: &str) -> bool {
    let a: Vec<char> = w.chars().collect();
    a.len() >= 4 && STOP.iter().filter(|s| s.len() >= 4).any(|s| near(&a, &s.chars().collect::<Vec<_>>(), false).is_some())
}

/// One genre or theme found in the query.
#[derive(Debug, Clone)]
pub struct Match {
    pub concept: &'static Concept,
    /// The typed words (normalized) that named it.
    pub words: Vec<String>,
    /// Named with a typo ("funy", "pupe"): the UI says what was searched for.
    pub typo: bool,
}

/// The query read as a description.
#[derive(Debug, Clone, Default)]
pub struct Found {
    pub matches: Vec<Match>,
    /// Content words of the query (stop words left out).
    pub words: Vec<String>,
    /// Share of the content words that named a genre or theme.
    pub share: f64,
    /// Stop words were typed ("film über einen hai", "film sur un requin"): a description, not a title.
    pub worded: bool,
}

impl Found {
    /// Enough genre and theme words for a description search.
    pub fn describes(&self) -> bool {
        !self.matches.is_empty() && (self.share >= MIN_SHARE || (self.matches.len() >= 2 && self.share >= MIN_SHARE_MANY))
    }

    /// The description with one genre or theme left out, for a search that found nothing with all of them.
    pub fn without(&self, i: usize) -> Found {
        let mut f = self.clone();
        f.matches.remove(i);
        f
    }
}

/// The closest dictionary entry for `phrase`, within the typo tolerance.
fn lookup(phrase: &str) -> Option<(&'static Concept, usize)> {
    let p: Vec<char> = phrase.chars().collect();
    let mut best: Option<(&'static Concept, usize)> = None;
    for c in CONCEPTS.iter().filter(|c| !c.words.is_empty()) {
        for w in c.words {
            let e: Vec<char> = w.chars().collect();
            if let Some(d) = near(&p, &e, EXACT.contains(w))
                && best.is_none_or(|(_, b)| d < b)
            {
                best = Some((c, d));
                if d == 0 {
                    return best;
                }
            }
        }
    }
    best
}

/// Genres and themes named in `query`: longest phrases first ("dark fantasy" before "fantasy"), typos allowed.
pub fn find(query: &str) -> Found {
    let all = normalize(query);
    let mut words: Vec<String> = all.split(' ').filter(|w| !w.is_empty() && !is_stop(w)).map(str::to_owned).collect();
    let worded = all.split(' ').filter(|w| !w.is_empty()).count() > words.len();
    // a filler word with a slip is dropped unless it names a concept itself
    words.retain(|w| lookup(w).is_some() || !near_stop(w));
    let mut matches: Vec<Match> = Vec::new();
    let mut used = 0;
    let mut i = 0;
    while i < words.len() {
        let hit = (1..=MAX_PHRASE.min(words.len() - i)).rev().find_map(|n| lookup(&words[i..i + n].join(" ")).map(|(c, d)| (n, c, d)));
        let Some((n, concept, d)) = hit else {
            i += 1;
            continue;
        };
        let typed = words[i..i + n].to_vec();
        match matches.iter_mut().find(|m| m.concept.id == concept.id) {
            Some(m) => {
                m.words.extend(typed);
                m.typo |= d > 0;
            }
            None => matches.push(Match { concept, words: typed, typo: d > 0 }),
        }
        used += n;
        i += n;
    }
    let share = if words.is_empty() { 0.0 } else { used as f64 / words.len() as f64 };
    Found { matches, words, share, worded }
}

/// The TV counterpart is missing for a genre (horror, romance, thriller …) or the movie one (reality, soap).
fn genres_of(c: &Concept, kind: MediaType) -> &'static [u32] {
    match kind {
        MediaType::Movie => c.movie_genres,
        MediaType::Tv => c.tv_genres,
    }
}

/// A genre this kind lacks (TV has no thriller): its works fit the description only in part.
pub fn lost(found: &Found, kind: MediaType) -> bool {
    found.matches.iter().any(|m| m.concept.keywords.is_empty() && genres_of(m.concept, kind).is_empty())
}

/// `/discover/{kind}` parameters for the found concepts: genres must all fit, and one keyword of each theme
/// (`relaxed`: any genre or keyword is enough). `None` when this kind cannot express the description.
pub fn discover_params(found: &Found, kind: MediaType, relaxed: bool) -> Option<Vec<(&'static str, String)>> {
    let join = if relaxed { "|" } else { "," };
    let mut genres: Vec<u32> = Vec::new();
    for g in found.matches.iter().flat_map(|m| genres_of(m.concept, kind)) {
        if !genres.contains(g) {
            genres.push(*g);
        }
    }
    let keywords: Vec<String> = found
        .matches
        .iter()
        .filter(|m| !m.concept.keywords.is_empty())
        .map(|m| m.concept.keywords.iter().map(u32::to_string).collect::<Vec<_>>().join("|"))
        .collect();
    // a genre this kind lacks would be dropped silently: only the themes may then carry the description
    let lost = lost(found, kind);
    if (genres.is_empty() && keywords.is_empty()) || (lost && keywords.is_empty()) {
        return None;
    }
    let votes = match kind {
        MediaType::Movie => MOVIE_VOTES,
        MediaType::Tv => TV_VOTES,
    };
    let mut p = vec![
        ("sort_by", "popularity.desc".to_owned()),
        ("vote_count.gte", votes.to_string()),
        ("include_adult", "false".to_owned()),
        ("page", "1".to_owned()),
    ];
    if !genres.is_empty() {
        p.push(("with_genres", genres.iter().map(u32::to_string).collect::<Vec<_>>().join(join)));
    }
    if !keywords.is_empty() {
        p.push(("with_keywords", keywords.join(join)));
    }
    Some(p)
}

/// Works on a discover page.
pub fn count(page: Option<&Value>) -> usize {
    page.and_then(|p| p.get("results")).and_then(Value::as_array).map_or(0, Vec::len)
}

/// One round of discover answers: `tier` 0 with every concept, 1 with one left out, 2 with any of them.
pub struct Round<'a> {
    pub movies: Option<&'a Value>,
    pub shows: Option<&'a Value>,
    pub tier: usize,
}

/// Movies and shows of the discover rounds mixed: the rounds fitting more of the description first (a kind lacking a
/// genre one tier lower, so "zeitreise thriller" brings thrillers before time travel shows), then known works, more
/// when a concept word stands in the title or overview ("Der weiße Hai" before "Findet Nemo") or a genre fits.
pub fn pick(rounds: &[Round], found: &Found, lang: &str) -> Vec<Hit> {
    let mut terms: Vec<String> = found.words.iter().filter(|w| w.chars().count() >= 3).cloned().collect();
    for m in &found.matches {
        for n in [m.concept.name(lang), m.concept.names[1]] {
            let n = normalize(n);
            if n.chars().count() >= 3 && !terms.contains(&n) {
                terms.push(n);
            }
        }
    }
    let mut seen = HashSet::new();
    let mut scored: Vec<(usize, f64, Hit)> = Vec::new();
    let pages = rounds.iter().flat_map(|r| [(r.movies, MediaType::Movie, MOVIES_TAKEN, r.tier), (r.shows, MediaType::Tv, SHOWS_TAKEN, r.tier)]);
    for (page, kind, take, tier) in pages {
        let tier = tier + usize::from(lost(found, kind));
        let Some(list) = page.and_then(|p| p.get("results")).and_then(Value::as_array) else { continue };
        for v in list.iter().take(take) {
            let Some(item) = model::item_from(v, Some(kind)) else { continue };
            if !seen.insert((item.kind, item.id)) {
                continue;
            }
            let votes = v.get("vote_count").and_then(Value::as_u64).unwrap_or(0);
            // a term counts at a word's start ("hai" in "Haie", not in "Thailand"), twice in the title
            let (title, about) = (format!(" {}", normalize(&item.title)), format!(" {}", normalize(&item.overview)));
            let at = |text: &str, t: &str| text.contains(&format!(" {t}"));
            let named: usize = terms.iter().map(|t| 2 * usize::from(at(&title, t)) + usize::from(at(&about, t))).sum();
            // with any concept enough, a work fitting several genres goes first
            let ids: Vec<u64> = v.get("genre_ids").and_then(Value::as_array).map(|a| a.iter().filter_map(Value::as_u64).collect()).unwrap_or_default();
            let fit = found.matches.iter().filter(|m| genres_of(m.concept, kind).iter().any(|g| ids.contains(&u64::from(*g)))).count();
            let rel = named + if tier >= 2 { 2 * fit } else { 0 };
            let minor = item.poster.is_none();
            // the logarithm keeps a very famous work from outweighing one that names the theme ("Clifford" before
            // "John Wick" for dogs)
            scored.push((tier, (1.0 + votes as f64).ln() * (1.0 + rel as f64), Hit { item, votes, minor, guess: false }));
        }
    }
    scored.sort_by(|a, b| a.0.cmp(&b.0).then(b.1.total_cmp(&a.1)));
    scored.into_iter().map(|(_, _, h)| h).take(MAX_RESULTS).collect()
}

/// A work's title is what was typed, so the query names a title ("Alien", "Dark Fantasy" as a known work), not a
/// description: every content word of the title stands in the query and the other way round, typos allowed.
pub fn names_title(found: &Found, title: &str) -> bool {
    // the main title before a subtitle ("Alien - Das unheimliche Wesen …", "Alien: Covenant")
    let main = title.split(" - ").next().unwrap_or(title).split([':', '–', '—']).next().unwrap_or(title);
    let t: Vec<String> = normalize(main).split(' ').filter(|w| !w.is_empty() && !is_stop(w)).map(str::to_owned).collect();
    let near = |a: &str, b: &str| near(&a.chars().collect::<Vec<_>>(), &b.chars().collect::<Vec<_>>(), false).is_some();
    !found.worded
        && !t.is_empty()
        && !found.words.is_empty()
        && found.words.iter().all(|w| t.iter().any(|x| near(w, x)))
        && t.iter().all(|x| found.words.iter().any(|w| near(w, x)))
}

/// What the answer shows of the found concepts.
#[derive(Debug, Serialize)]
pub struct Tag {
    /// Stable id, the same in every language ("dark-fantasy", "comedy").
    pub id: &'static str,
    /// "genre" (a TMDB genre) or "theme" (TMDB keywords).
    pub kind: &'static str,
    /// Shown name in the request's language (English when the dictionary has none).
    pub name: &'static str,
    /// Shown names by language: de, en, fr, es, it.
    pub names: std::collections::BTreeMap<&'static str, &'static str>,
    /// The typed words (normalized) that named it, so the UI can drop them from the query.
    pub matched: Vec<String>,
    /// Named with a typo: the UI shows what was searched for instead.
    pub typo: bool,
    /// TMDB genre ids of a genre, for the full genre list.
    #[serde(skip_serializing_if = "no_ids")]
    pub movie_genres: &'static [u32],
    #[serde(skip_serializing_if = "no_ids")]
    pub tv_genres: &'static [u32],
}

fn no_ids(ids: &&'static [u32]) -> bool {
    ids.is_empty()
}

pub fn tags(found: &Found, lang: &str) -> Vec<Tag> {
    found
        .matches
        .iter()
        .map(|m| Tag {
            id: m.concept.id,
            kind: if m.concept.kind == Kind::Genre { "genre" } else { "theme" },
            name: m.concept.name(lang),
            names: NAME_LANGS.iter().copied().zip(m.concept.names).collect(),
            matched: m.words.clone(),
            typo: m.typo,
            movie_genres: m.concept.movie_genres,
            tv_genres: m.concept.tv_genres,
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ids(q: &str) -> Vec<&'static str> {
        find(q).matches.iter().map(|m| m.concept.id).collect()
    }

    #[test]
    fn dictionary_is_normalized_and_unique() {
        let mut ids = HashSet::new();
        for c in CONCEPTS {
            assert!(ids.insert(c.id), "duplicate id {}", c.id);
            for w in c.words {
                assert_eq!(normalize(w), *w, "{} word {w}", c.id);
                assert!(w.split(' ').all(|p| !is_stop(p)), "{} word {w} holds a stop word", c.id);
            }
        }
    }

    #[test]
    fn typos_are_forgiven() {
        assert_eq!(ids("dark fantesy"), ["dark-fantasy"]);
        assert_eq!(ids("zombi komodie"), ["zombie", "comedy"]);
        assert_eq!(ids("weihnachts komödie"), ["christmas", "comedy"]);
        assert_eq!(ids("superheld"), ["superhero"]);
        assert_eq!(ids("thriler"), ["thriller"]);
        assert_eq!(ids("funy dog movie"), ["comedy", "dog"]);
        assert!(find("funy dog movie").describes());
        assert_eq!(ids("gruselige pupe"), ["horror", "doll"]);
        assert!(find("heist movi").describes());
        assert_eq!(ids("animirter film mit dinosaurern"), ["animation", "dinosaur"]);
        assert_eq!(ids("krimiserie in londen"), ["crime", "london"]);
        assert_eq!(ids("postapokalyptish"), ["post-apocalyptic"]);
        assert_eq!(ids("lustiger flim über hunde"), ["comedy", "dog"]);
        assert!(find("lustiger flim über hunde").matches.iter().all(|m| !m.typo));
        assert!(find("funy dog movie").matches[0].typo);
        // a changed letter in a short word is no typo of a concept
        assert!(find("live").matches.is_empty());
    }

    #[test]
    fn languages_and_phrases() {
        assert_eq!(ids("film über einen hai"), ["shark"]);
        assert_eq!(ids("film sur un requin"), ["shark"]);
        assert_eq!(ids("pelicula de viaje en el tiempo"), ["time-travel"]);
        assert_eq!(ids("zeitreise thriller"), ["time-travel", "thriller"]);
        assert_eq!(ids("anime mit drachen"), ["anime", "dragon"]);
        assert_eq!(ids("horror im weltraum"), ["horror", "space"]);
        assert_eq!(ids("true crime doku"), ["true-crime", "documentary"]);
        assert_eq!(ids("dark fantasy anime"), ["dark-fantasy", "anime"]);
        let f = find("romance story comedy teenie love");
        assert_eq!(f.matches.iter().map(|m| m.concept.id).collect::<Vec<_>>(), ["romance", "comedy", "teen"]);
        assert_eq!(f.matches[0].words, ["romance", "love"]);
        assert!(f.describes());
    }

    #[test]
    fn titles_stay_titles() {
        for q in [
            "das geheimnes volle koch buch", "geheimnisvole kochbuch", "supermaan", "superman", "herr der ringe",
            "le seigneur des anneaux", "el señor de los anillos", "la reine des neiges", "die eiskönigin", "der pate",
            "zurück in die zukunft", "zuruk in die zukumft", "fluch der karibik", "harry poter stein der weisen",
            "interstelar", "ziemlich beste freunde", "intouchables", "stranger tings", "the ofice", "breking bad",
            "king kong", "the dragon prince", "shark tank", "dragonball", "space jam", "the holiday", "die",
        ] {
            assert!(!find(q).describes(), "{q} read as a description: {:?}", ids(q));
        }
        assert!(find("ein junge der zaubern lernt").share < MIN_SHARE);
    }

    #[test]
    fn a_title_that_is_the_query() {
        let f = find("alien");
        assert!(f.describes());
        assert!(names_title(&f, "Alien"));
        assert!(names_title(&f, "Alien - Das unheimliche Wesen aus einer fremden Welt"));
        assert!(!names_title(&f, "Aliens vs. Predator"));
        assert!(!names_title(&find("superheld"), "Superheld wider Willen"));
        assert!(names_title(&find("requin"), "Le Requin"));
        assert!(!names_title(&find("film sur un requin"), "Le Requin"));
    }

    #[test]
    fn discover_queries() {
        let f = find("horror im weltraum");
        let m = discover_params(&f, MediaType::Movie, false).unwrap();
        assert!(m.contains(&("with_genres", "27".to_owned())));
        assert!(m.contains(&("with_keywords", "9882|252634".to_owned())));
        // TV has no horror genre: the space keyword alone carries it
        let t = discover_params(&f, MediaType::Tv, false).unwrap();
        assert!(!t.iter().any(|(k, _)| *k == "with_genres"));
        // horror alone cannot be asked on TV
        assert!(discover_params(&find("horror"), MediaType::Tv, false).is_none());
        let r = discover_params(&find("anime mit drachen"), MediaType::Tv, true).unwrap();
        assert!(r.contains(&("with_keywords", "210024|12554".to_owned())));
        assert!(discover_params(&find("reality"), MediaType::Movie, false).is_none());
    }

    #[test]
    fn names_follow_the_language() {
        let c = find("requin").matches[0].concept;
        assert_eq!(c.name("de-DE"), "Hai");
        assert_eq!(c.name("fr-FR"), "Requin");
        assert_eq!(c.name("ja-JP"), "Shark");
        let t = tags(&find("requin"), "es-ES");
        assert_eq!(t[0].name, "Tiburón");
        assert_eq!(t[0].kind, "theme");
    }

    #[test]
    fn picks_mix_and_favour_named_works() {
        let f = find("hai");
        let movies = serde_json::json!({"results": [
            {"id": 1, "title": "Findet Nemo", "overview": "Ein Clownfisch", "vote_count": 1000, "poster_path": "/a.jpg"},
            {"id": 2, "title": "Der weiße Hai", "overview": "Ein Hai", "vote_count": 600, "poster_path": "/b.jpg"},
        ]});
        let shows = serde_json::json!({"results": [{"id": 3, "name": "Shark Week", "overview": "", "vote_count": 50, "poster_path": "/c.jpg"}]});
        let p = pick(&[Round { movies: Some(&movies), shows: Some(&shows), tier: 0 }], &f, "de-DE");
        // a work naming the theme ("Shark Week") goes before a better known one that does not ("Findet Nemo")
        assert_eq!(p.iter().map(|h| h.item.id).collect::<Vec<_>>(), [2, 3, 1]);
        assert_eq!(p[1].item.kind, MediaType::Tv);
    }
}
