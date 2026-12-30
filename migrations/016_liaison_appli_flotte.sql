-- Liaison avec l'appli « YM-TRANSIT Flotte & Chauffeurs » (agent au port).
-- Chaque conteneur reçu de cette appli garde son identifiant d'origine, pour
-- que les mises à jour et la clôture retrouvent toujours le même dossier
-- (jamais de doublon). Aucune donnée existante n'est modifiée.
ALTER TABLE containers ADD COLUMN IF NOT EXISTS "ymtSyncId" TEXT;
CREATE INDEX IF NOT EXISTS idx_containers_ymt_sync_id ON containers("ymtSyncId");
