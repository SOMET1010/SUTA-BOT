-- Défaut E1 (04/12/2026) — rappel de l'index HNSW de match_chunks.
--
-- Constat mesuré en lecture seule : pour « Où puis-je me former au numérique ? »,
-- l'index (hnsw.ef_search = 40 par défaut) ne rendait que des fiches
-- « Écoles du département de X » (0,36), alors que la recherche exacte place
-- « Littératie numérique et Ambassadeurs Digitaux » en tête (0,59).
--
-- Appliquée le 05/12/2026 sur GO du DG. `ALTER FUNCTION … SET hnsw.ef_search`
-- est refusé au rôle du projet (42501) : la fonction règle donc elle-même ces
-- paramètres pour la seule transaction de l'appel (set_config local), même
-- signature, même requête. Passage de SQL à plpgsql (VOLATILE, à cause de
-- set_config). Aucune donnée modifiée, aucun index recréé.
-- Retour arrière : recréer la version SQL d'origine (sans les deux set_config).
create or replace function public.match_chunks(query_embedding text, match_count integer default 5, allowed_visibility text[] default array['PUBLIC'::text, 'DEMO'::text], exclure_lieux boolean default false)
 returns table(chunk_id text, document_title text, section text, content text, metadata jsonb, distance double precision)
 language plpgsql
 volatile security definer
 set search_path to 'public'
as $function$
#variable_conflict use_column
begin
  perform set_config('hnsw.ef_search', '200', true);
  perform set_config('hnsw.iterative_scan', 'relaxed_order', true);
  return query
  with knn as (
    select c.id, c."documentId", c.section, c.content, c.metadata,
           c.embedding <=> query_embedding::vector as distance
    from document_chunks c
    where (not exclure_lieux) or not (c.metadata ? 'nom')
    order by c.embedding <=> query_embedding::vector asc
    limit greatest(match_count, 1) * 4
  )
  select k.id, d.title, k.section, k.content, k.metadata, k.distance
  from knn k
  join documents d on d.id = k."documentId"
  where d.status = 'INDEXED'
    and d.visibility::text = any(allowed_visibility)
  order by k.distance asc
  limit match_count;
end;
$function$;
