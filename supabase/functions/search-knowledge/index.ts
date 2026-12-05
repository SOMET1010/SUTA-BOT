/**
 * Edge Function `search-knowledge` — recherche HYBRIDE du corpus SUTA.
 *
 * Chemin de production de la recherche citoyenne (l'app Vercel l'appelle au
 * lieu d'interroger une base par Prisma — voir historique : base Neon
 * injectée, embeddings dépareillés).
 *
 * HYBRIDE — constat de salon : le classement purement vectoriel est trop
 * naïf pour les toponymes (« état du réseau à Korhogo » pouvait faire sortir
 * la fiche Korhogo du top 3 selon la formulation). Le corpus sert de
 * dictionnaire de lieux (match_chunks_geo : un jeton n'est toponyme que s'il
 * existe dans metadata nom/departement/region — aucune liste codée en dur),
 * et la fusion privilégie : 1) les documents trouvés PAR LES DEUX voies
 * (le lieu ET le sujet), 2) les correspondances géographiques exactes,
 * 3) le reste du classement vectoriel. Sans toponyme détecté, la recherche
 * vectorielle est inchangée.
 *
 * SÉCURITÉ — invocable avec la clé publiable : la visibilité est imposée
 * ICI (PUBLIC+DEMO), jamais lue de la requête.
 */

import { createClient } from "jsr:@supabase/supabase-js@2";

const DEFAULT_ENDPOINT = "https://dtdi-openai-audio-01.openai.azure.com/";
const DEFAULT_DEPLOYMENT = "text-embedding-3-small";
/** Seuls niveaux servis, quoi que demande l'appelant (MVP Salon). */
const VISIBILITE_IMPOSEE = ["PUBLIC", "DEMO"];
/** Longueur de contenu transmise au modèle vocal : une fiche entière ou presque. */
const CONTENU_MAX = 1600;
const LIMITE_MAX = 8;
/** Profondeur interne des deux voies avant fusion. Assez profond pour que
 * les fiches de sujet subsistent même quand des fiches de villages au nom
 * proche occupent les premiers rangs vectoriels. */
const PROFONDEUR_VECTEUR = 16;
const PROFONDEUR_GEO = 6;
/** Profondeur de la voie SUJET (04/12/2026, défaut E1) : les 113 fiches
 * « Écoles du département de X » occupaient les 16 premiers rangs de toute
 * question « où me former… », puis l'ancrage les écartait toutes — il ne
 * restait aucune fiche de sujet. La voie sujet cherche plus profond pour que
 * les fiches utiles survivent aux filtres. */
const PROFONDEUR_SUJET = 40;
/** Vague 1 de l'analyse Diakité (01/09) : le plancher de pertinence vaut
 * aussi côté serveur — l'API ne rend plus les voisins vectoriels sous 0,3
 * (le client filtrait déjà ; les consommateurs directs de l'API voyaient
 * encore le bruit : « charabia → 5 résultats à 0,189 »). Les résultats
 * confirmés par la voie géographique (ancrés par un NOM) sont exemptés. */
const PLANCHER_SERVEUR = 0.3;
/** Audit du 23/08 : « où me former au numérique à Korhogo ? » remontait six
 * fiches d'infrastructure de Korhogo et zéro fiche formation — la voie géo
 * écrasait le sujet. Les correspondances géo SEULES (non confirmées par le
 * vecteur) sont plafonnées : le lieu ouvre la réponse, le sujet la remplit. */
const GEO_SEULS_MAX = 2;
/** Nombre de fiches de SUJET (recherche sans le toponyme) insérées après les
 * fiches du lieu. Audit du 23/08 : « où me former au numérique à Korhogo ? »
 * n'avait AUCUNE fiche de sujet dans le top-16 vectoriel — le toponyme
 * dominait l'embedding et remontait des villages au nom proche. La seconde
 * recherche, débarrassée du toponyme, laisse les fiches du plan stratégique
 * (« ce que l'ANSUT prévoit ») répondre quand aucune fiche locale n'existe. */
const SUJETS_MAX = 4;
/** Une fiche de lieu précis (village, site, zone blanche) que la voie géo n'a
 * PAS confirmée est presque sûrement le mauvais lieu : l'embedding accroche
 * un nom voisin (« KORHOGOLA » pour Korhogo). Rétrogradée derrière les
 * fiches de sujet. */
const TITRE_LIEU = /^(localité|bts|fibre|poste|site|abri|école|centre|zone blanche) — /i;
function estFicheDeLieu(row: { document_title: string; metadata: Record<string, unknown> | null }): boolean {
  if (TITRE_LIEU.test(row.document_title)) return true;
  return Boolean(row.metadata && typeof row.metadata.nom === "string" && row.metadata.nom.length > 0);
}

/**
 * GARDE-FOU DÉCISIONNEL — indépendant du prompt et de la visibilité.
 * Incident de salon : SUTA a restitué « non retenu », « score AIGF 0/100 »,
 * « vague de financement » à un citoyen. Même si une fiche de décision
 * repassait un jour en PUBLIC, elle ne sort pas d'ici : résultat écarté si
 * son titre est décisionnel, phrases de décision retirées du contenu et de
 * la localisation sinon. Un citoyen a droit aux faits (couverture,
 * infrastructures, population), jamais aux décisions de sélection.
 */
const TITRE_DECISIONNEL = /scoring|non[- ]retenue?|rang (national|régional)|vague de financement|\bs[ée]lection|priorisation/i;
// Audit du 23/08 : « 400 localités candidates, dont 350 sont retenues pour
// être équipées » passait la purge (aucun mot déclencheur dans la phrase).
// Les motifs (localités…retenues) et (retenues…équipées) la couvrent, en
// épargnant le français ordinaire (« les indicateurs retenus portent sur… »).
const PHRASE_DECISIONNELLE = /non[- ]retenue?s?\b|\bretenue?s?\b[^.]*\b(programme|vague|sélection|priorisation)|(localit[ée]s?|villages?)[^.]{0,80}\bretenue?s?\b|\bretenue?s?\b[^.]{0,80}[ée]quip|score (aigf|total|de priorisation)|rang (national|régional)|vague de financement|éligibilit|\bnon class|priorisation/i;

function purgerDecisions(texte: string): string {
  return texte
    .split(/(?<=[.!?;])\s+/)
    .filter((phrase) => !PHRASE_DECISIONNELLE.test(phrase))
    .join(" ")
    .trim();
}

/** Mots outils français : jamais des toponymes, inutile de les vérifier. */
const MOTS_OUTILS = new Set([
  "les", "des", "une", "aux", "est", "sur", "par", "pas", "que", "qui", "quoi",
  "dans", "avec", "pour", "sans", "vers", "chez", "mon", "mes", "ses", "son",
  "leur", "cette", "ces", "quel", "quelle", "quels", "comment", "combien",
  "pourquoi", "quand", "etat", "reseau", "couverture", "internet", "village",
  "localite", "departement", "region", "programme", "formation", "antenne",
  "fibre", "mobile", "telephone", "smartphone", "connecte", "connectee",
]);

/**
 * VAGUE 3 — le même routage d'intention que le client
 * (apps/web/src/lib/realtime/intentions.ts). Dupliqué à dessein : une Edge
 * Function ne peut pas importer le module de l'app ; les deux copies portent
 * les mêmes motifs et sont couvertes par les mêmes cas de test côté app.
 * Toute évolution se fait DES DEUX CÔTÉS.
 */
type Intention = "hors_domaine" | "escalade" | "formation" | "operateurs" | "equipement" | "couverture" | "projets" | "generale";

const MARQUEURS_HORS_DOMAINE =
  /quel temps fait|meteo\b|pleuvoir|president de la (republique|cote)|premier ministre|\belection\b|match de|football|coupe d.afrique|capitale d[eu]\b|recette de cuisine|quelle heure/;
const LEXIQUE_DOMAINE =
  /connect|internet|reseau|couverture|fibre|antenne|operateur|\bpass\b|smartphone|telephone|numerique|ansut|zone blanche|debit|\bsite/;
const MOTIF_FORMATION = /\bform|apprendre|competence|initier|alphabetis|litteratie/;
const MOTIF_OPERATEURS = /operateurs?\b|\borange\b|\bmtn\b|\bmoov\b|sites? mobiles?/;
const MOTIF_EQUIPEMENT = /equip|smartphone|ordinateur|tablette|telephone|\bpass\b/;
const MOTIF_COUVERTURE = /connect|internet|reseau|couverture|fibre|zone blanche|antenne|debit/;
const MOTIF_PROJETS = /\bptba\b|\bpnd\b|projets?\b|prevoit|programmes?\b|strategie/;

/**
 * Défaut E3 (04/12/2026) : « je veux parler à un conseiller humain » rendait
 * une fiche hors sujet (« Ce que l'IA pourrait changer… »). Au clavier,
 * `apps/web/src/lib/escalade-response.ts` répond avant toute recherche ; en
 * voix, seul le prompt protégeait. Mêmes motifs ici (copie volontaire : une
 * Edge Function n'importe pas le module de l'app — toute évolution DES DEUX
 * CÔTÉS) : zéro recherche, le modèle oriente vers un humain.
 */
const MOTIFS_ESCALADE = [
  /\b(parler|discuter|echanger|joindre|contacter) .*\b(conseiller|conseillere|agent|humain|responsable|quelqu un|une personne|une vraie personne)\b/,
  /\bconseillere? humaine?\b/,
  /\bservice client\b/,
  /\bun humain\b/,
  /\bnumero\b.{0,30}\bansut\b|\bansut\b.{0,30}\bnumero\b/,
  /\b(contacter|joindre|appeler|ecrire a) l ansut\b/,
  /\badresse (de l ansut|du siege)\b/,
];

function detecterIntention(question: string): Intention {
  const q = question.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();
  if (MARQUEURS_HORS_DOMAINE.test(q) && !LEXIQUE_DOMAINE.test(q)) return "hors_domaine";
  const qEscalade = q.replace(/[^a-z0-9]+/g, " ").trim();
  if (MOTIFS_ESCALADE.some((m) => m.test(qEscalade))) return "escalade";
  if (MOTIF_FORMATION.test(q)) return "formation";
  if (MOTIF_OPERATEURS.test(q)) return "operateurs";
  if (MOTIF_EQUIPEMENT.test(q)) return "equipement";
  if (MOTIF_COUVERTURE.test(q)) return "couverture";
  if (MOTIF_PROJETS.test(q)) return "projets";
  return "generale";
}

/** Famille de fiche de LIEU que l'intention appelle en premier parmi les
 * correspondances géographiques d'une même localité. */
const FAMILLE_LIEU_PAR_INTENTION: Partial<Record<Intention, RegExp>> = {
  operateurs: /^op[ée]rateurs mobiles — /i,
  couverture: /^localit[ée] — /i,
};

interface MatchedChunk {
  chunk_id: string;
  document_title: string;
  section: string | null;
  content: string;
  metadata: Record<string, unknown> | null;
  distance: number;
}

interface GeoChunk {
  chunk_id: string;
  document_title: string;
  section: string | null;
  content: string;
  metadata: Record<string, unknown> | null;
  geo_rank: number;
  toponyme: string | null;
}

function requireEnv(name: string): string {
  const value = Deno.env.get(name);
  if (!value) throw new Error(`Secret manquant : ${name}.`);
  return value;
}

/** Normalisation identique à celle de match_chunks_geo : minuscules, sans
 * accents, traits d'union devenus espaces. */
function normaliser(mot: string): string {
  return mot.normalize("NFD").replace(/\p{M}/gu, "").replace(/-/g, " ").toLowerCase().trim();
}

/** Jetons candidats : mots normalisés + bigrammes (pour « Grand Bassam »
 * écrit sans trait d'union). Le vrai filtre toponymique est fait en base. */
function jetonsCandidats(query: string): string[] {
  const mots = query.split(/[^\p{L}-]+/u).map(normaliser).filter((m) => m.length >= 3 && !MOTS_OUTILS.has(m));
  const bigrammes: string[] = [];
  for (let i = 0; i < mots.length - 1; i += 1) bigrammes.push(`${mots[i]} ${mots[i + 1]}`);
  return [...new Set([...mots, ...bigrammes])];
}

function extractLocation(metadata: Record<string, unknown> | null, fallbackLabel: string) {
  if (!metadata) return undefined;
  const { lat, lng, nom } = metadata;
  if (typeof lat !== "number" || typeof lng !== "number") return undefined;
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return undefined;
  return { lat, lng, label: typeof nom === "string" && nom.length > 0 ? nom : fallbackLabel };
}

/** Rend `null` si le résultat est décisionnel (titre) ou vidé par la purge.
 * `voie` documente le canal qui a produit le résultat : les scores des deux
 * canaux ne sont PAS comparables entre eux (contre-audit du 01/09 — les
 * correspondances par NOM n'ont pas de score sémantique ; leur rang de
 * confiance est porté par la voie, pas par le chiffre). */
function formater(row: { document_title: string; section: string | null; content: string; metadata: Record<string, unknown> | null }, score: number, voie: string) {
  if (TITRE_DECISIONNEL.test(row.document_title)) return null;
  const contenu = purgerDecisions(row.content);
  if (contenu.length === 0) return null;
  return {
    title: row.document_title,
    section: row.section,
    source: row.section ?? "Corpus ANSUT",
    score: Math.round(score * 1000) / 1000,
    voie,
    location: extractLocation(row.metadata, row.document_title),
    content: contenu.slice(0, CONTENU_MAX),
    extrait: contenu.slice(0, 220),
  };
}

/**
 * CONTRÔLE D'ANCRAGE (F9, premier étage — 08/09) : le chargement des fiches
 * écoles a rendu le défaut visible — « où me former à Korhogo ? » recevait
 * les écoles de Dabou, Facobly et Man : la voie sujet (débarrassée du
 * toponyme) accroche n'importe quel département. Une fiche de sujet dont le
 * titre nomme un AUTRE département que celui demandé est écartée. Sans
 * toponyme détecté (question nationale), tout passe.
 */
const TITRE_DEPARTEMENT = /d[ée]partement de ([^:—()]+)/i;
function bienAncre(titre: string, toponymes: string[]): boolean {
  if (toponymes.length === 0) return true;
  const m = TITRE_DEPARTEMENT.exec(titre);
  if (!m) return true;
  const dep = normaliser(m[1]).replace(/ /g, "");
  return toponymes.some((t) => {
    const tc = t.replace(/ /g, "");
    return dep === tc || dep.startsWith(tc) || tc.startsWith(dep);
  });
}

/**
 * Fiches « Écoles du département de X » (électricité et connexion des
 * écoles). Défauts E1/E2 du 04/12/2026 :
 * - E1 : elles ne répondent pas à « où me former ? » (ce sont des états de
 *   connexion d'écoles, pas des offres de formation) ; hors d'une question
 *   qui parle d'écoles, elles sortent des voies vectorielles ;
 * - E2 : pour une question d'écoles sur un département nommé, la fiche
 *   écoles DE CE département ouvre la réponse.
 */
const TITRE_ECOLES_DEPARTEMENT = /^[ée]coles du d[ée]partement de /i;
const QUESTION_ECOLES = /\becoles?\b|etablissements? scolaires?|\blycees?\b|\bcolleges?\b/;
function questionParleDEcoles(query: string): boolean {
  return QUESTION_ECOLES.test(query.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase());
}

/**
 * Contre-audit du 01/09 : « quels opérateurs mobiles à Bouaké ? » servait la
 * fiche Localité avant la fiche Opérateurs — l'ordre interne des
 * correspondances géographiques ne regardait pas la question. Vague 3 :
 * c'est d'abord l'INTENTION qui choisit la famille de fiche ; le
 * recouvrement des mots pleins départage ensuite. Sans intention marquée ni
 * mot plein, l'ordre géographique d'origine est conservé (tri stable).
 */
function ordonnerGeoSelonLaQuestion(geoSeuls: GeoChunk[], query: string, toponymes: string[], intention: Intention): GeoChunk[] {
  if (geoSeuls.length < 2) return geoSeuls;
  // Terrain du 02/09 (« lakota est-il connecté ? ») : la glose
  // d'enrichissement du client (« …des localités de Côte d'Ivoire »)
  // polluait ce tri et faisait couper la fiche de la ville par le plafond.
  // La glose finale est ignorée, et le rang géographique reste premier :
  // une correspondance exacte de NOM ne passe jamais derrière une fiche de
  // département — l'intention et les mots pleins ne départagent qu'à rang
  // égal (Localité vs Opérateurs d'une même ville).
  const sansGlose = query.replace(/\s*\([^)]*\)\s*$/, "");
  const famille = FAMILLE_LIEU_PAR_INTENTION[intention] ?? null;
  const jetons = sansGlose.split(/[^\p{L}-]+/u).map(normaliser).filter((m) =>
    m.length >= 3 && !MOTS_OUTILS.has(m) && !toponymes.some((t) => t === m || t.includes(m))
  );
  const pertinence = (g: GeoChunk) => {
    const texte = normaliser(`${g.document_title} ${g.content}`);
    return (famille?.test(g.document_title) ? 100 : 0) + jetons.filter((j) => texte.includes(j)).length;
  };
  return [...geoSeuls].sort((a, b) => a.geo_rank - b.geo_rank || pertinence(b) - pertinence(a));
}

Deno.serve(async (req: Request) => {
  try {
    const { query, limit = 5 } = await req.json();
    if (typeof query !== "string" || query.trim().length === 0) {
      throw new Error('Paramètre "query" requis.');
    }
    const matchCount = Math.min(Math.max(Number(limit) || 5, 1), LIMITE_MAX);

    // VAGUE 3 : l'intention se décide AVANT de chercher. Une question hors
    // du périmètre ANSUT ne part ni en embedding ni en correspondance géo —
    // un nom de ville ne suffit plus à franchir le plancher (contre-audit du
    // 01/09 : « quel temps fait-il à Abidjan ? » servait une fiche BTS).
    const intention = detecterIntention(query);
    if (intention === "hors_domaine" || intention === "escalade") {
      return Response.json({ ok: true, query, intention, results: [] });
    }
    const parleDEcoles = questionParleDEcoles(query);
    const ecolesHorsSujet = (titre: string) => !parleDEcoles && TITRE_ECOLES_DEPARTEMENT.test(titre);

    const endpoint = Deno.env.get("AZURE_OPENAI_ENDPOINT") || DEFAULT_ENDPOINT;
    const deployment = Deno.env.get("EMBEDDINGS_DEPLOYMENT") || DEFAULT_DEPLOYMENT;
    const apiKey = requireEnv("AZURE_OPENAI_API_KEY");

    const supabase = createClient(
      requireEnv("SUPABASE_URL"),
      requireEnv("SUPABASE_SERVICE_ROLE_KEY"),
    );

    // Les deux voies partent en parallèle : l'embedding coûte ~100 ms,
    // la correspondance géographique autant — autant les recouvrir.
    const [embedResponse, geoResult] = await Promise.all([
      fetch(new URL("/openai/v1/embeddings", endpoint), {
        method: "POST",
        headers: { "api-key": apiKey, "Content-Type": "application/json" },
        body: JSON.stringify({ model: deployment, input: [query.trim().slice(0, 500)] }),
      }),
      supabase.rpc("match_chunks_geo", {
        tokens: jetonsCandidats(query),
        allowed_visibility: VISIBILITE_IMPOSEE,
        match_count: PROFONDEUR_GEO,
      }),
    ]);

    if (!embedResponse.ok) {
      throw new Error(`Azure embeddings HTTP ${embedResponse.status}`);
    }
    const { data } = await embedResponse.json();
    const vector: number[] = data[0].embedding;

    // Vague 2 de l'analyse Diakité (01/09) : les fiches de lieux SORTENT de
    // la voie vectorielle (`exclure_lieux`) — 23 883 chunks de gabarit sur
    // 25 996 formaient un plancher de bruit qui attrapait toute requête
    // vague (« recette du foutou » → un village). Une localité s'interroge
    // par son NOM : c'est la voie géographique, inchangée, qui les sert.
    const { data: matches, error } = await supabase.rpc("match_chunks", {
      query_embedding: `[${vector.join(",")}]`,
      // E1 : quand les fiches écoles seront écartées (question sans « école »),
      // chercher plus profond pour que les fiches utiles restent après filtre.
      match_count: parleDEcoles ? PROFONDEUR_VECTEUR : PROFONDEUR_SUJET,
      allowed_visibility: VISIBILITE_IMPOSEE,
      exclure_lieux: true,
    });
    if (error) throw new Error(`Recherche : ${error.message}`);
    if (geoResult.error) throw new Error(`Recherche géo : ${geoResult.error.message}`);

    const geo = (geoResult.data ?? []) as GeoChunk[];
    const geoIds = new Set(geo.map((g) => g.chunk_id));
    const vectoriels = (matches as MatchedChunk[])
      .map((m) => ({
        row: m,
        score: Math.max(0, Math.min(1, 1 - m.distance)),
      }))
      .filter((v) => geoIds.has(v.row.chunk_id) || v.score >= PLANCHER_SERVEUR)
      .filter((v) => geoIds.has(v.row.chunk_id) || !ecolesHorsSujet(v.row.document_title));

    // Recherche de SUJET : quand un toponyme est détecté, la même question
    // débarrassée du lieu dit le besoin (« où me former au numérique »).
    // Seconde passe vectorielle pour que le sujet ne soit pas noyé par le
    // lieu — c'est là que répondent les fiches du plan stratégique.
    const toponymesDetectes = [...new Set(
      geo.map((g) => g.toponyme).filter((t): t is string => Boolean(t)).map((t) => normaliser(t)),
    )];
    let querySujet = "";
    let sujets: { row: MatchedChunk; score: number }[] = [];
    if (toponymesDetectes.length > 0) {
      const motsSansLieu = query.split(/[^\p{L}-]+/u).filter((mot: string) => {
        const n = normaliser(mot);
        return n.length > 0 && !toponymesDetectes.some((t) => t === n || t.includes(n));
      });
      const porteurDeSujet = motsSansLieu.some((m: string) => {
        const n = normaliser(m);
        return n.length >= 3 && !MOTS_OUTILS.has(n);
      });
      const candidate = motsSansLieu.join(" ").trim();
      if (porteurDeSujet && candidate.length > 0 && normaliser(candidate) !== normaliser(query)) {
        querySujet = candidate;
        const embedSujet = await fetch(new URL("/openai/v1/embeddings", endpoint), {
          method: "POST",
          headers: { "api-key": apiKey, "Content-Type": "application/json" },
          body: JSON.stringify({ model: deployment, input: [querySujet.slice(0, 500)] }),
        });
        if (embedSujet.ok) {
          const { data: dataSujet } = await embedSujet.json();
          const { data: matchesSujet } = await supabase.rpc("match_chunks", {
            query_embedding: `[${(dataSujet[0].embedding as number[]).join(",")}]`,
            match_count: PROFONDEUR_SUJET,
            allowed_visibility: VISIBILITE_IMPOSEE,
            exclure_lieux: true,
          });
          sujets = ((matchesSujet ?? []) as MatchedChunk[])
            .map((m) => ({ row: m, score: Math.max(0, Math.min(1, 1 - m.distance)) }))
            .filter((v) => !estFicheDeLieu(v.row) && v.score >= PLANCHER_SERVEUR)
            .filter((v) => !ecolesHorsSujet(v.row.document_title));
        }
      }
    }

    // Fusion : (1) trouvés par les deux voies — le lieu ET le sujet —,
    // (2) correspondances géographiques exactes restantes (la fiche du
    // village existe même si le vecteur l'a manquée), (3) reste vectoriel.
    const deuxVoies = vectoriels.filter((v) => geoIds.has(v.row.chunk_id));
    const idsRetenus = new Set(deuxVoies.map((v) => v.row.chunk_id));
    const geoSeuls = ordonnerGeoSelonLaQuestion(
      geo.filter((g) => !idsRetenus.has(g.chunk_id)),
      query,
      toponymesDetectes,
      intention,
    ).slice(0, GEO_SEULS_MAX);
    const dejaVus = new Set<string>([...idsRetenus, ...geoSeuls.map((g) => g.chunk_id)]);
    const sujetSeuls = sujets
      .filter((s) => !dejaVus.has(s.row.chunk_id) && !geoIds.has(s.row.chunk_id))
      .filter((s) => bienAncre(s.row.document_title, toponymesDetectes))
      .slice(0, SUJETS_MAX);
    sujetSeuls.forEach((s) => dejaVus.add(s.row.chunk_id));
    const vecteurSeuls = vectoriels.filter((v) => !geoIds.has(v.row.chunk_id) && !dejaVus.has(v.row.chunk_id));
    // Les fiches de sujet passent avant les fiches d'un lieu que la géo n'a
    // pas confirmé (mauvais village accroché par le nom).
    const vecteurSujets = vecteurSeuls
      .filter((v) => !estFicheDeLieu(v.row))
      .filter((v) => bienAncre(v.row.document_title, toponymesDetectes));
    const vecteurLieuxNonConfirmes = vecteurSeuls.filter((v) => estFicheDeLieu(v.row));

    const classes = [
      ...deuxVoies.map((v) => formater(v.row, v.score, "nom+vecteur")),
      ...geoSeuls.map((g, i) => formater(g, 0.5 - i * 0.01, "nom")),
      ...sujetSeuls.map((s) => formater(s.row, s.score, "sujet")),
      ...vecteurSujets.map((v) => formater(v.row, v.score, "vecteur")),
      ...vecteurLieuxNonConfirmes.map((v) => formater(v.row, v.score, "vecteur")),
    ].filter((r): r is NonNullable<typeof r> => r !== null);
    // E2 : question d'écoles sur un département nommé → la fiche écoles de CE
    // département passe en tête (tri stable, le reste garde son ordre).
    const ecolesDuLieu = (titre: string) =>
      parleDEcoles && toponymesDetectes.length > 0 && TITRE_ECOLES_DEPARTEMENT.test(titre) && bienAncre(titre, toponymesDetectes);
    const results = [
      ...classes.filter((r) => ecolesDuLieu(r.title)),
      ...classes.filter((r) => !ecolesDuLieu(r.title)),
    ].slice(0, matchCount);

    // Journal temporaire (diagnostic du classement géographique) : jamais de
    // contenu de fiche, uniquement requête, toponymes et titres classés.
    console.log(JSON.stringify({
      query: query.slice(0, 120),
      intention,
      toponymes: toponymesDetectes,
      querySujet: querySujet || null,
      geoTrouves: geo.length,
      top5: results.slice(0, 5).map((r) => `${r.title} (${r.score})`),
    }));

    return Response.json({ ok: true, query, intention, results });
  } catch (error) {
    return Response.json(
      { ok: false, error: error instanceof Error ? error.message : String(error) },
      { status: 500 },
    );
  }
});
