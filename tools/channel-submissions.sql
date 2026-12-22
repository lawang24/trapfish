-- Private review queue. Add AND s.display_name = 'KnightOwl' before ORDER BY to filter by name.
SELECT datetime(s.submitted_at / 1000, 'unixepoch') AS submitted_utc,
       s.display_name, s.game_id, e.color, e.elo, e.depth, e.result, e.reason, s.moves_uci
FROM channel_submissions AS s
JOIN events AS e ON e.game_id = s.game_id
WHERE e.type = 'end'
ORDER BY s.submitted_at DESC
LIMIT 100;
