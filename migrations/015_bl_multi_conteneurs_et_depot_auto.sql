-- Saisie par BL (un ou plusieurs conteneurs) et dépôt de retour automatique.
-- Uniquement des colonnes facultatives : aucune donnée existante n'est
-- modifiée ni supprimée.
ALTER TABLE trip_log_entries ADD COLUMN IF NOT EXISTS "blNumber" TEXT;
ALTER TABLE trip_log_entries ADD COLUMN IF NOT EXISTS "depotRetour" TEXT;

ALTER TABLE container_cautions ADD COLUMN IF NOT EXISTS "blNumber" TEXT;
ALTER TABLE container_cautions ADD COLUMN IF NOT EXISTS "lieuEnlevement" TEXT;
