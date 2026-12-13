-- Beta test 2026-12-14 #24/#32: partner forms take the municipality as free text, so applications that typed
-- "Dagupan City" (or "City of Dagupan") matched no admin area ("Dagupan") and their merchants were approved with
-- town_area_id NULL (platform admins only). resolveTownAreaId now ignores the "City" suffix/prefix; this applies
-- the same rule once to merchants approved before the fix. Only NULL towns change, and only on exactly one match.
WITH candidates AS (
  SELECT m.id AS merchant_id, town.id AS town_id
    FROM merchants m
    JOIN merchant_affiliate_applications a ON a.id = m.source_application_id
    JOIN admin_areas town ON town.level = 'town'
    JOIN admin_areas province ON province.id = town.parent_id AND province.level = 'province'
   WHERE m.town_area_id IS NULL
     AND lower(regexp_replace(regexp_replace(trim(town.name), '\s+', ' ', 'g'), '^city of |\s+city$', '', 'i'))
       = lower(regexp_replace(regexp_replace(trim(a.municipality), '\s+', ' ', 'g'), '^city of |\s+city$', '', 'i'))
     AND lower(regexp_replace(trim(province.name), '\s+', ' ', 'g'))
       = lower(regexp_replace(trim(a.business_province), '\s+', ' ', 'g'))
), unique_matches AS (
  SELECT merchant_id, min(town_id) AS town_id FROM candidates GROUP BY merchant_id HAVING count(*) = 1
)
UPDATE merchants m
   SET town_area_id = u.town_id
  FROM unique_matches u
 WHERE m.id = u.merchant_id AND m.town_area_id IS NULL;
