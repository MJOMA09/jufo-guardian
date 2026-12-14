DROP POLICY "JUFO entries are publicly readable" ON public.jufo_entries;

CREATE POLICY "JUFO entries are publicly readable"
ON public.jufo_entries
FOR SELECT
TO anon, authenticated
USING (
  btrim(name) <> ''
  AND level BETWEEN 0 AND 3
);