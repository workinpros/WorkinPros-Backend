-- p216: expand the photography service to include videography.
-- Same registry row and id (a label change, not a new service), so pros who
-- already picked it keep it. Guarded: re-running matches no row and is a no-op.
UPDATE services
SET name = 'Real estate photography & videography'
WHERE name = 'Real estate photography';
