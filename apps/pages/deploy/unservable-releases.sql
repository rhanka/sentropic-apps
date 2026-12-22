-- Counts the releases that the streamed reader would answer with 404. Reads only; expected: every count but the first is 0.
SELECT count(*)::int AS releases,
  count(*) FILTER (WHERE EXISTS (SELECT FROM jsonb_array_elements(manifest -> 'files') AS file
    WHERE jsonb_typeof(file -> 'size') IS DISTINCT FROM 'number'))::int AS without_size,
  count(*) FILTER (WHERE NOT isfinite(created_at) OR created_at < '0001-01-01T00:00:00Z'
    OR created_at >= '9999-12-31T23:59:59.999Z')::int AS without_date,
  count(*) FILTER (WHERE manifest ->> 'publicationMode' = 'pinned')::int AS pinned
FROM (SELECT created_at, manifest::jsonb AS manifest FROM artifacts.releases) AS published;
