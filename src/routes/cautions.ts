import { Router } from 'express';
import { z } from 'zod';
import { pool, withTransaction } from '../db.js';
import { requireAuth, requireRole } from '../middleware/auth.js';
import { generateReferenceNumber, withReferenceNumberRetry } from '../lib/referenceNumber.js';

export const cautionsRouter = Router();
cautionsRouter.use(requireAuth);

cautionsRouter.get('/', async (_req, res) => {
  const { rows } = await pool.query(`SELECT * FROM container_cautions ORDER BY "dateLimiteRetour" ASC`);
  res.json(rows);
});

// Tableau de bord : montant engagé, à risque (échéance proche), perdu sur la période.
cautionsRouter.get('/summary', async (_req, res) => {
  const { rows } = await pool.query(`
    SELECT
      COALESCE(SUM("montantCautionFCFA") FILTER (WHERE status = 'En cours'), 0) AS "montantEngage",
      COALESCE(SUM("montantCautionFCFA") FILTER (
        WHERE status = 'En cours' AND "dateLimiteRetour"::date <= (now() + interval '5 days')::date
      ), 0) AS "montantARisque",
      COALESCE(SUM("montantCautionFCFA") FILTER (WHERE status = 'Caution perdue'), 0) AS "montantPerdu",
      COALESCE(SUM("montantPenaliteFCFA") FILTER (WHERE status = 'En retard - Pénalité'), 0) AS "montantPenalites"
    FROM container_cautions
  `);
  res.json(rows[0]);
});

const cautionSchema = z.object({
  noConteneurBL: z.string(),
  ligneMaritime: z.string(),
  clientNom: z.string(),
  truckImmatriculation: z.string(),
  chauffeurNom: z.string(),
  montantCautionFCFA: z.number().nonnegative(),
  fraisJournalierRetardFCFA: z.number().nonnegative(),
  depotDestination: z.string(),
  dateDepot: z.string(),
  dateLimiteRetour: z.string(),
  notes: z.string().optional(),
  blNumber: z.string().optional(),
  lieuEnlevement: z.string().optional(),
});

cautionsRouter.post('/', requireRole('ADMIN', 'SUPER_ADMIN', 'SUPERVISEUR'), async (req, res) => {
  const parsed = cautionSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: parsed.error.issues[0]?.message ?? 'Données invalides' });
  const d = parsed.data;

  const rows = await withReferenceNumberRetry('CAUT', async (numeroReference) => {
    const result = await pool.query(
      `INSERT INTO container_cautions
        (id, "numeroReference", "noConteneurBL", "ligneMaritime", "clientNom", "truckImmatriculation", "chauffeurNom",
         "montantCautionFCFA", "fraisJournalierRetardFCFA", "depotDestination", "dateDepot", "dateLimiteRetour",
         status, notes, "blNumber", "lieuEnlevement")
       VALUES (gen_random_uuid()::text, $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, 'En cours', $12, $13, $14)
       RETURNING *`,
      [
        numeroReference, d.noConteneurBL, d.ligneMaritime, d.clientNom, d.truckImmatriculation, d.chauffeurNom,
        d.montantCautionFCFA, d.fraisJournalierRetardFCFA, d.depotDestination, d.dateDepot, d.dateLimiteRetour,
        d.notes ?? null, d.blNumber ?? null, d.lieuEnlevement ?? null,
      ]
    );
    return result.rows;
  });
  res.status(201).json(rows[0]);
});

// Un BL avec plusieurs conteneurs : une seule saisie, une caution par
// conteneur. Tout est enregistré ensemble, ou rien ne l'est.
const batchCautionSchema = cautionSchema.omit({ noConteneurBL: true }).extend({
  containerNumbers: z.array(z.string().trim().min(1)).min(1).max(100),
});

cautionsRouter.post('/batch', requireRole('ADMIN', 'SUPER_ADMIN', 'SUPERVISEUR'), async (req, res) => {
  const parsed = batchCautionSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: parsed.error.issues[0]?.message ?? 'Données invalides' });
  const d = parsed.data;
  const bl = d.blNumber?.trim() || null;

  const created = await withReferenceNumberRetry('CAUT', async () =>
    withTransaction(async (client) => {
      const out: unknown[] = [];
      for (const numero of d.containerNumbers) {
        const { rows } = await client.query(
          `INSERT INTO container_cautions
            (id, "numeroReference", "noConteneurBL", "ligneMaritime", "clientNom", "truckImmatriculation", "chauffeurNom",
             "montantCautionFCFA", "fraisJournalierRetardFCFA", "depotDestination", "dateDepot", "dateLimiteRetour",
             status, notes, "blNumber", "lieuEnlevement")
           VALUES (gen_random_uuid()::text, $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, 'En cours', $12, $13, $14)
           RETURNING *`,
          [
            generateReferenceNumber('CAUT'), bl && bl !== numero ? `${numero} / ${bl}` : numero,
            d.ligneMaritime, d.clientNom, d.truckImmatriculation, d.chauffeurNom,
            d.montantCautionFCFA, d.fraisJournalierRetardFCFA, d.depotDestination, d.dateDepot, d.dateLimiteRetour,
            d.notes ?? null, bl, d.lieuEnlevement ?? null,
          ]
        );
        out.push(rows[0]);
      }
      return out;
    })
  );
  res.status(201).json(created);
});

const updateCautionSchema = cautionSchema.partial().extend({
  status: z.enum(['En cours', 'Retourné à temps', 'En retard - Pénalité', 'Caution perdue']).optional(),
  montantPenaliteFCFA: z.number().nonnegative().optional(),
});

cautionsRouter.patch('/:id', requireRole('ADMIN', 'SUPER_ADMIN', 'SUPERVISEUR'), async (req, res) => {
  const parsed = updateCautionSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: parsed.error.issues[0]?.message ?? 'Données invalides' });
  const d = parsed.data;

  const sets: string[] = [];
  const values: unknown[] = [];
  let i = 1;
  const colMap: Record<string, string> = {
    noConteneurBL: '"noConteneurBL"', ligneMaritime: '"ligneMaritime"', clientNom: '"clientNom"',
    truckImmatriculation: '"truckImmatriculation"', chauffeurNom: '"chauffeurNom"',
    montantCautionFCFA: '"montantCautionFCFA"', fraisJournalierRetardFCFA: '"fraisJournalierRetardFCFA"',
    depotDestination: '"depotDestination"', dateDepot: '"dateDepot"', dateLimiteRetour: '"dateLimiteRetour"',
    blNumber: '"blNumber"', lieuEnlevement: '"lieuEnlevement"',
    notes: 'notes', status: 'status', montantPenaliteFCFA: '"montantPenaliteFCFA"',
  };
  for (const [key, col] of Object.entries(colMap)) {
    if ((d as any)[key] !== undefined) { sets.push(`${col} = $${i++}`); values.push((d as any)[key]); }
  }
  if (sets.length === 0) return res.status(400).json({ error: 'Aucune modification fournie' });
  values.push(req.params.id);

  const { rows } = await pool.query(`UPDATE container_cautions SET ${sets.join(', ')} WHERE id = $${i} RETURNING *`, values);
  if (!rows[0]) return res.status(404).json({ error: 'Caution introuvable' });
  res.json(rows[0]);
});

const returnSchema = z.object({ dateRetourEffectif: z.string() });

cautionsRouter.post('/:id/return', requireRole('ADMIN', 'SUPER_ADMIN', 'SUPERVISEUR'), async (req, res) => {
  const parsed = returnSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: 'Date de retour requise' });

  const { rows } = await pool.query(`SELECT * FROM container_cautions WHERE id = $1`, [req.params.id]);
  const caution = rows[0];
  if (!caution) return res.status(404).json({ error: 'Caution introuvable' });

  const limite = new Date(caution.dateLimiteRetour).getTime();
  const retour = new Date(parsed.data.dateRetourEffectif).getTime();
  const onTime = retour <= limite;
  const daysLate = onTime ? 0 : Math.ceil((retour - limite) / 86_400_000);
  const penalite = daysLate * caution.fraisJournalierRetardFCFA;
  const status = onTime ? 'Retourné à temps' : 'En retard - Pénalité';
  const montantRecupere = onTime ? caution.montantCautionFCFA : Math.max(0, caution.montantCautionFCFA - penalite);

  const { rows: updated } = await pool.query(
    `UPDATE container_cautions
     SET "dateRetourEffectif" = $1, status = $2, "montantPenaliteFCFA" = $3, "montantRecupereFCFA" = $4
     WHERE id = $5 RETURNING *`,
    [parsed.data.dateRetourEffectif, status, penalite, montantRecupere, req.params.id]
  );
  res.json(updated[0]);
});

cautionsRouter.post('/:id/lost', requireRole('ADMIN', 'SUPER_ADMIN', 'SUPERVISEUR'), async (req, res) => {
  const { rows } = await pool.query(
    `UPDATE container_cautions SET status = 'Caution perdue', "montantRecupereFCFA" = 0 WHERE id = $1 RETURNING *`,
    [req.params.id]
  );
  if (!rows[0]) return res.status(404).json({ error: 'Caution introuvable' });
  res.json(rows[0]);
});
