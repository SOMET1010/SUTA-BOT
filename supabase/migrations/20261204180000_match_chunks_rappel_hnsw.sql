-- Défaut E1 (04/12/2026) — rappel de l'index HNSW de match_chunks.
--
-- Constat mesuré en lecture seule : pour « Où puis-je me former au numérique ? »,
-- l'index (hnsw.ef_search = 40 par défaut) ne rendait que des fiches
-- « Écoles du département de X » (0,36), alors que la recherche exacte place
-- « Littératie numérique et Ambassadeurs Digitaux » en tête (0,59). Le filtre
-- de visibilité, appliqué APRÈS le parcours de l'index, vidait le reste.
-- Avec ef_search = 200 et le parcours itératif de pgvector 0.8, le résultat de
-- l'index devient identique à la recherche exacte (vérifié dans une transaction).
--
-- Réglage de la fonction seulement : aucune donnée modifiée, aucun index recréé.
-- Retour arrière : ALTER FUNCTION ... RESET hnsw.ef_search; RESET hnsw.iterative_scan;
alter function public.match_chunks(text, integer, text[], boolean)
  set hnsw.ef_search = 200;
alter function public.match_chunks(text, integer, text[], boolean)
  set hnsw.iterative_scan = 'relaxed_order';
