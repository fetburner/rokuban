SELECT json_build_object(
  'recordings', (SELECT count(*) FROM recordings),
  'series', (SELECT count(DISTINCT series_key) FROM recordings),
  'services', (SELECT count(*) FROM epg_services),
  'programs', (SELECT count(*) FROM epg_programs),
  'reservations', (SELECT count(*) FROM reservations),
  'activeMediaCopies', (SELECT count(*) FROM media_asset_copies WHERE state = 'active')
);
