/**
 * LIAISON avec l'appli « YM-TRANSIT Flotte & Chauffeurs » (appli de l'agent au port)
 *
 * Sens unique : l'appli Flotte envoie ici chaque conteneur sorti du port, puis
 * ses corrections, puis sa clôture (vide rendu avec photos). Ce fichier ne fait
 * que recevoir : rien n'est envoyé dans l'autre sens.
 *
 * Sécurité : chaque appel doit porter l'en-tête « x-ymt-sync-key » égal à la
 * variable d'environnement YMT_SYNC_SECRET (clé générée dans l'appli Flotte).
 *
 * Sans doublon :
 *  1. dossier déjà lié (colonne "ymtSyncId") ;
 *  2. sinon, dossier OUVERT avec le même N° de conteneur (saisi à la main avant la liaison) ;
 *  3. sinon, dossier fermé récent avec le même N° (déjà traité ici) ;
 *  4. sinon, nouveau dossier, avec ses 10 étapes, comme la création normale.
 *
 * Ce qui n'est JAMAIS modifié ici : tarif convenu, frais, documents, notes,
 * étapes déjà renseignées par le Superviseur, sous-traitants existants.
 */
import express, { Router } from 'express';
import crypto from 'crypto';
import { pool, withTransaction } from '../db.js';
import { generateReferenceNumber, withReferenceNumberRetry } from '../lib/referenceNumber.js';
import { CONTAINER_PIPELINE_STEPS } from '../lib/containerPipeline.js';

export const ymtSyncRouter = Router();
ymtSyncRouter.use(express.json({ limit: '1mb' }));

// ── Clé partagée ────────────────────────────────────────────────────────────
ymtSyncRouter.use((req, res, next) => {
  const secret = process.env.YMT_SYNC_SECRET || '';
  if (secret.length < 16) return res.status(503).json({ error: 'Liaison non activée : YMT_SYNC_SECRET manquante sur le serveur Gestion Conteneurs.' });
  const got = Buffer.from(String(req.header('x-ymt-sync-key') || ''));
  const exp = Buffer.from(secret);
  if (got.length !== exp.length || !crypto.timingSafeEqual(got, exp)) return res.status(401).json({ error: 'Clé de liaison refusée.' });
  next();
});

// ── Colonne de liaison : créée par la migration 016 ; filet de sécurité ici si elle manque ──
let ready: Promise<void> | null = null;
function ensureSchema() {
  if (!ready) {
    ready = (async () => {
      await pool.query(`ALTER TABLE containers ADD COLUMN IF NOT EXISTS "ymtSyncId" text`);
      await pool.query(`CREATE INDEX IF NOT EXISTS containers_ymt_sync_id_idx ON containers ("ymtSyncId")`);
    })().catch((e) => { ready = null; throw e; });
  }
  return ready;
}

// Compte utilisé comme « créé par » / « rempli par » (YMT_SYNC_USER_ID, sinon le premier administrateur)
async function systemUserId(): Promise<string> {
  if (process.env.YMT_SYNC_USER_ID) return process.env.YMT_SYNC_USER_ID;
  const { rows } = await pool.query(
    `SELECT id FROM users WHERE role::text IN ('SUPER_ADMIN', 'ADMIN', 'SUPERVISEUR_CONTENEURS') AND "isActive" = true
     ORDER BY CASE role::text WHEN 'SUPER_ADMIN' THEN 0 WHEN 'ADMIN' THEN 1 ELSE 2 END LIMIT 1`
  );
  if (!rows[0]) throw new Error('Aucun compte administrateur trouvé pour enregistrer les conteneurs reçus.');
  return rows[0].id;
}

// ── Reconnaissance des chauffeurs (téléphone d'abord, puis nom) ─────────────
const digits9 = (p?: string | null) => String(p || '').replace(/\D/g, '').slice(-9);
const norm = (s?: string | null) =>
  String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9 ]/g, ' ').split(/\s+/).filter(Boolean).sort().join(' ');
const sameName = (a?: string | null, b?: string | null) => {
  const x = norm(a), y = norm(b);
  if (!x || !y) return false;
  if (x === y) return true;
  const xs = new Set(x.split(' ')), ys = y.split(' ');
  return ys.filter((w) => xs.has(w)).length >= Math.min(2, xs.size, ys.length);
};

async function findDriver(name?: string | null, phone?: string | null) {
  const { rows } = await pool.query(`SELECT id, name, telephone FROM users WHERE role = 'CHAUFFEUR' AND "isActive" = true`);
  const p = digits9(phone);
  return (p.length === 9 && rows.find((u: any) => digits9(u.telephone) === p)) || rows.find((u: any) => sameName(u.name, name)) || null;
}
async function findSubcontractor(name?: string | null, company?: string | null) {
  const { rows } = await pool.query(
    `SELECT sd.id, sd.nom, sc.nom AS entreprise FROM subcontractor_drivers sd LEFT JOIN subcontractor_companies sc ON sc.id = sd."companyId"`
  );
  return rows.find((s: any) => sameName(s.nom, name) && (!company || !s.entreprise || sameName(s.entreprise, company)))
    || rows.find((s: any) => sameName(s.nom, name)) || null;
}

// ── Contrôle ────────────────────────────────────────────────────────────────
ymtSyncRouter.get('/ping', async (_req, res) => {
  try {
    await ensureSchema();
    const { rows } = await pool.query(`SELECT count(*)::int AS n, count("ymtSyncId")::int AS linked FROM containers`);
    res.json({ app: 'Gestion Conteneurs', containers: rows[0].n, linked: rows[0].linked, time: new Date().toISOString() });
  } catch (e: any) { res.status(500).json({ error: e.message }); }
});

// ── Réception d'un conteneur (création / mise à jour / clôture) ─────────────
type Payload = {
  ymtId: string; containerNumber: string; blNumber?: string | null; size?: string | null; port?: string; terminal?: string;
  shippingLine?: string | null; clientNom?: string | null; contenu?: string | null; destination?: string | null; depotRetour?: string | null;
  dateLimiteRetour?: string | null; exitAt?: string | null; truck?: string | null;
  carrier?: { type: 'interne' | 'sous_traitant'; name?: string | null; phone?: string | null; company?: string | null };
  status: 'ouvert' | 'ferme' | 'annule';
  closed?: {
    returnedAt?: string | null; returnedIso?: string | null; deliveredAt?: string | null; bonLivraisonUrl?: string | null; eirPleinUrl?: string | null; eirVideUrl?: string | null;
    returnDriver?: { name?: string | null; phone?: string | null; truck?: string | null } | null; fraisRetourFCFA?: number; adminReason?: string | null;
  } | null;
};

ymtSyncRouter.post('/container', async (req, res) => {
  const p = req.body as Payload;
  if (!p || typeof p.ymtId !== 'string' || !p.ymtId || typeof p.containerNumber !== 'string' || !p.containerNumber.trim()) {
    return res.status(400).json({ error: 'Données incomplètes (ymtId et containerNumber obligatoires).' });
  }
  const warnings: string[] = [];
  try {
    await ensureSchema();
    const sysId = await systemUserId();
    const number = p.containerNumber.trim().toUpperCase();
    const size = p.size === '20' ? '20' : '40';
    if (p.size === '45') warnings.push("Taille 45' enregistrée comme 40' (l'appli Conteneurs ne connaît que 20 et 40).");
    if (!p.size) warnings.push("Taille inconnue : 40' par défaut.");
    const port = p.port === 'Kribi' ? 'Kribi' : 'Douala';
    const exitDate = String(p.exitAt || '').slice(0, 10) || new Date().toISOString().slice(0, 10);

    // 1-3. Dossier existant ?
    let found = (await pool.query(`SELECT * FROM containers WHERE "ymtSyncId" = $1 LIMIT 1`, [p.ymtId])).rows[0];
    if (!found) {
      found = (await pool.query(
        `SELECT * FROM containers WHERE lower(trim("containerNumber")) = lower($1) AND "ymtSyncId" IS NULL
           AND (status = 'OUVERT' OR "createdAt" >= ($2::date - interval '10 days'))
         ORDER BY (status = 'OUVERT') DESC, "createdAt" DESC LIMIT 1`,
        [number, exitDate]
      )).rows[0];
      if (found) {
        await pool.query(`UPDATE containers SET "ymtSyncId" = $1 WHERE id = $2`, [p.ymtId, found.id]);
        warnings.push(`Relié au dossier existant ${found.numeroReference}.`);
      }
    }

    // Sortie annulée dans l'appli Flotte
    if (p.status === 'annule') {
      if (found) {
        const already = await pool.query(`SELECT 1 FROM container_incidents WHERE "containerId" = $1 AND description LIKE 'Sortie annulée%' LIMIT 1`, [found.id]);
        if (!already.rows[0]) {
          await pool.query(
            `INSERT INTO container_incidents (id, "containerId", type, description, "createdById", "createdByNom")
             VALUES (gen_random_uuid()::text, $1, 'AUTRE', $2, $3, 'Appli Flotte (agent au port)')`,
            [found.id, "Sortie annulée dans l'appli Flotte : vérifiez ce dossier et supprimez-le s'il n'a pas eu lieu.", sysId]
          );
        }
      }
      return res.json({ ok: true, id: found?.id ?? null, warnings });
    }

    // 4. Création (même logique que la création normale : référence CONT + 10 étapes)
    if (!found) {
      const id = await withReferenceNumberRetry('CONT', async (numeroReference: string) =>
        withTransaction(async (client: any) => {
          const { rows } = await client.query(
            `INSERT INTO containers (id, "numeroReference", "blNumber", port, terminal, "containerNumber", size, "dateLimiteRetour", "createdById", notes,
               "clientNom", "contenuDescription", "destinationDechargement", "depotRetourPrevu", "ymtSyncId")
             VALUES (gen_random_uuid()::text, $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14) RETURNING id`,
            [
              numeroReference, p.blNumber || '—', port, p.terminal || (port === 'Kribi' ? 'Port de Kribi' : 'Port de Douala'), number, size,
              p.dateLimiteRetour || null, sysId,
              `Créé automatiquement depuis l'appli Flotte (sortie du port le ${p.exitAt || exitDate}${p.shippingLine ? ', ' + p.shippingLine : ''}).`,
              p.clientNom || null, p.contenu || null, p.destination || null, p.depotRetour || null, p.ymtId,
            ]
          );
          for (const step of CONTAINER_PIPELINE_STEPS) {
            await client.query(
              `INSERT INTO container_pipeline_steps (id, "containerId", "stepNumber", "stepName") VALUES (gen_random_uuid()::text, $1, $2, $3)`,
              [rows[0].id, step.number, step.name]
            );
          }
          // Étape 7 « Sortie de Terminal (Gate-Out) » : c'est exactement ce que l'agent au port vient d'enregistrer
          await client.query(
            `UPDATE container_pipeline_steps SET status = 'DONE', "dateDone" = $1, "agentResponsibleId" = $2, details = details || $3::jsonb,
               notes = 'Sortie enregistrée par l''agent au port (appli Flotte).', "updatedAt" = now()
             WHERE "containerId" = $4 AND "stepNumber" = 7`,
            [exitDate, sysId, JSON.stringify({ dateHeureSortie: p.exitAt || exitDate }), rows[0].id]
          );
          return rows[0].id as string;
        })
      );
      found = (await pool.query(`SELECT * FROM containers WHERE id = $1`, [id])).rows[0];
    } else {
      // Mise à jour : seulement les informations venant du port (jamais le tarif, les frais, les documents…)
      await pool.query(
        `UPDATE containers SET
           "blNumber" = COALESCE(NULLIF($1, ''), "blNumber"),
           size = $2,
           "containerNumber" = $3,
           "clientNom" = COALESCE(NULLIF($4, ''), "clientNom"),
           "contenuDescription" = COALESCE(NULLIF($5, ''), "contenuDescription"),
           "destinationDechargement" = COALESCE(NULLIF($6, ''), "destinationDechargement"),
           "depotRetourPrevu" = COALESCE("depotRetourPrevu", NULLIF($7, '')),
           "dateLimiteRetour" = COALESCE($8, "dateLimiteRetour")
         WHERE id = $9`,
        [p.blNumber || '', p.size ? size : found.size, number, p.clientNom || '', p.contenu || '', p.destination || '', p.depotRetour || '', p.dateLimiteRetour || null, found.id]
      );
    }

    // Transporteur (chauffeur interne reconnu par son téléphone ou son nom, ou sous-traitant)
    const cr = p.carrier;
    if (cr?.name) {
      let carrierType: string | null = null, driverId: string | null = null, subId: string | null = null, label = '';
      if (cr.type === 'interne') {
        const u = await findDriver(cr.name, cr.phone);
        if (u) { carrierType = 'CHAUFFEUR_INTERNE'; driverId = u.id; label = u.name; }
        else warnings.push(`Chauffeur « ${cr.name} » introuvable parmi les comptes chauffeurs : transporteur à assigner à la main.`);
      } else {
        const s = await findSubcontractor(cr.name, cr.company);
        if (s) { carrierType = 'SOUS_TRAITANT'; subId = s.id; label = s.nom; }
        else warnings.push(`Sous-traitant « ${cr.name}${cr.company ? ' (' + cr.company + ')' : ''} » introuvable : à créer puis assigner à la main.`);
      }
      const changed = carrierType && (found.carrierType !== carrierType || found.assignedDriverId !== driverId || found.assignedSubcontractorId !== subId);
      if (changed) {
        const before = found.carrierType === 'CHAUFFEUR_INTERNE'
          ? (await pool.query(`SELECT name FROM users WHERE id = $1`, [found.assignedDriverId])).rows[0]?.name
          : found.carrierType === 'SOUS_TRAITANT'
          ? (await pool.query(`SELECT nom FROM subcontractor_drivers WHERE id = $1`, [found.assignedSubcontractorId])).rows[0]?.nom
          : null;
        await pool.query(
          `UPDATE containers SET "carrierType" = $1, "assignedDriverId" = $2, "assignedSubcontractorId" = $3,
             "immatriculationCamionTrajet" = COALESCE($4, "immatriculationCamionTrajet") WHERE id = $5`,
          [carrierType, driverId, subId, p.truck || null, found.id]
        );
        await pool.query(
          `UPDATE container_pipeline_steps SET status = CASE WHEN status = 'DONE' THEN status ELSE 'IN_PROGRESS' END,
             details = details || $1::jsonb, "updatedAt" = now() WHERE "containerId" = $2 AND "stepNumber" = 8`,
          [JSON.stringify({ transporteurAssigne: carrierType, ...(p.truck ? { immatriculationCamion: p.truck } : {}), dateDepart: p.exitAt || exitDate }), found.id]
        );
        if (before && before !== label) {
          await pool.query(
            `INSERT INTO container_incidents (id, "containerId", type, description, "ancienChauffeurNom", "nouveauChauffeurNom", "createdById", "createdByNom")
             VALUES (gen_random_uuid()::text, $1, 'TRANSFERT', $2, $3, $4, $5, 'Appli Flotte (agent au port)')`,
            [found.id, `Conteneur réassigné de ${before} à ${label} (correction de l'agent au port).`, before, label, sysId]
          );
        }
      } else if (p.truck && !found.immatriculationCamionTrajet) {
        await pool.query(`UPDATE containers SET "immatriculationCamionTrajet" = $1 WHERE id = $2`, [p.truck, found.id]);
      }
    }

    // Clôture : vide rendu dans l'appli Flotte
    const current = (await pool.query(`SELECT * FROM containers WHERE id = $1`, [found.id])).rows[0];
    if (p.status === 'ferme' && p.closed && current.status !== 'FERME') {
      const c = p.closed;
      const driver = cr?.type === 'interne' && cr?.name ? await findDriver(cr.name, cr.phone) : null;
      const sub = cr?.type === 'sous_traitant' && cr?.name ? await findSubcontractor(cr.name, cr.company) : null;
      const deliveredAt = c.deliveredAt || c.returnedAt || new Date().toISOString().slice(0, 16).replace('T', ' ');
      const returnDate = String(c.returnedAt || deliveredAt).slice(0, 10);
      await withTransaction(async (client: any) => {
        const hasPod = await client.query(`SELECT id FROM pod_records WHERE "containerId" = $1 ORDER BY "createdAt" LIMIT 1`, [current.id]);
        let podId: string | null = hasPod.rows[0]?.id ?? null;
        if (!podId) {
          const ins = await client.query(
            `INSERT INTO pod_records
              (id, "numeroReference", "blNumber", "containerNumber", "clientName", "deliveryAddress", "driverName", "driverId",
               "truckImmatriculation", "dateTime", "gpsLocation", "recipientName", status, "bordereauPhotoUrl",
               "photoUrl", observations, "departurePort", "departurePortAutre", "montantRecuFCFA", "distanceKm",
               "containerId", "subcontractorDriverId", "filledById")
             VALUES (gen_random_uuid()::text, $1, $2, $3, $4, $5, $6, $7, $8, $9, NULL, $10, 'LIVRE_CONFORME', $11, $12, $13, $14, NULL, 0, 0, $15, $16, $17)
             RETURNING id`,
            [
              generateReferenceNumber('LIV'), current.blNumber, current.containerNumber, current.clientNom || p.clientNom || '—',
              current.destinationDechargement || p.destination || '—', cr?.name || 'Chauffeur', driver?.id ?? null,
              p.truck || current.immatriculationCamionTrajet || '—', deliveredAt, 'Non renseigné (appli Flotte)',
              c.bonLivraisonUrl || null, c.eirPleinUrl || null,
              `Enregistré automatiquement depuis l'appli Flotte : bon de livraison${c.eirPleinUrl ? ' et EIR plein' : ''} photographiés par le chauffeur.${c.adminReason ? ' Clôture bureau : ' + c.adminReason : ''}`,
              port === 'Kribi' ? 'PAK' : 'PAD', current.id, sub?.id ?? null, sysId,
            ]
          );
          podId = ins.rows[0].id;
        }
        // Étape 9 « Livraison Finale »
        await client.query(
          `UPDATE container_pipeline_steps SET status = 'DONE', "dateDone" = COALESCE("dateDone", $1), "agentResponsibleId" = COALESCE("agentResponsibleId", $2),
             details = details || $3::jsonb, "updatedAt" = now()
           WHERE "containerId" = $4 AND "stepNumber" = 9 AND status <> 'DONE'`,
          [String(deliveredAt).slice(0, 10), sysId, JSON.stringify({ dateLivraison: deliveredAt, preuveLivraisonId: podId }), current.id]
        );
        const hasReturn = await client.query(`SELECT 1 FROM container_returns WHERE "containerId" = $1 LIMIT 1`, [current.id]);
        if (!hasReturn.rows[0]) {
          const rd = c.returnDriver;
          await client.query(
            `INSERT INTO container_returns (id, "containerId", "dateRetourVide", "depotRetour", "fraisRetourFCFA", "photoUrl", notes, "filledById")
             VALUES (gen_random_uuid()::text, $1, $2, $3, $4, $5, $6, $7)`,
            [
              current.id, returnDate, p.depotRetour || current.depotRetourPrevu || '—', Number(c.fraisRetourFCFA || 0), c.eirVideUrl || null,
              `Vide rendu (appli Flotte)${rd?.name ? ' par ' + rd.name + (rd.truck ? ' (' + rd.truck + ')' : '') : cr?.name ? ' par ' + cr.name : ''}. EIR vide photographié.`,
              sysId,
            ]
          );
        }
        // Heure exacte (UTC) si fournie ; sinon l'heure de Douala (UTC+1)
        const closedAt = c.returnedIso || `${(c.returnedAt || deliveredAt).replace(' ', 'T')}:00+01:00`;
        await client.query(`UPDATE containers SET status = 'FERME', "closedAt" = $2::timestamptz WHERE id = $1`, [current.id, closedAt]);
        await client.query(
          `UPDATE container_pipeline_steps SET status = 'DONE', "dateDone" = $1, "agentResponsibleId" = $2, details = details || $4::jsonb, "updatedAt" = now()
           WHERE "containerId" = $3 AND "stepNumber" = 10`,
          [returnDate, sysId, current.id, JSON.stringify({ dateRetourVide: returnDate, depot: p.depotRetour || current.depotRetourPrevu || null })]
        );
      });
    }

    res.json({ ok: true, id: found.id, reference: found.numeroReference, warnings });
  } catch (e: any) {
    console.error('[Liaison Flotte]', e);
    res.status(500).json({ error: e.message || 'Erreur interne', warnings });
  }
});
