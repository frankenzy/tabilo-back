import { GRACE_DAYS, TRIAL_DAYS, TRIAL_ORDERS } from '../../commons/constants/plans';
import type { PrismaService, Tx } from '../../commons/prisma/prisma.service';
import { forbidden } from '../../commons/utils/errors';
import { notifyManagers } from '../../commons/utils/notify-managers';
import { MONTHLY_PAYMENT } from './subscription';

const DAY_MS = 86_400_000;

export interface TrialOrders {
  used: number;
  /** 0 : le compte n'a pas eu d'essai (spec 070, R4). */
  max: number;
}

/** Spec 070, R1 et R3 : `null` quand aucune limite d'essai ne s'applique. */
export async function trialOrders(db: Tx | PrismaService, tenantId: string): Promise<TrialOrders | null> {
  const tenant = await db.tenant.findUniqueOrThrow({
    where: { id: tenantId },
    select: { trialOrderLimit: true, eventMode: true, payments: { where: MONTHLY_PAYMENT, select: { id: true }, take: 1 } },
  });
  if (tenant.trialOrderLimit === null || tenant.eventMode || tenant.payments.length > 0) return null;
  const used = await db.serviceRequest.count({ where: { tenantId, requestType: { kind: 'order' } } });
  return { used, max: tenant.trialOrderLimit };
}

/** Spec 070, R2 : à appeler avant de créer la commande, dans la même transaction. */
export async function reserveTrialOrder(tx: Tx, scope: { tenantId: string; establishmentId: string }): Promise<void> {
  if (!(await trialOrders(tx, scope.tenantId))) return;
  // Verrou du compte : deux tables ne prennent pas ensemble la dernière commande.
  await tx.$queryRaw`SELECT 1 FROM "Tenant" WHERE id = ${scope.tenantId}::uuid FOR NO KEY UPDATE`;
  const trial = await trialOrders(tx, scope.tenantId);
  if (!trial) return;
  if (trial.used >= trial.max) throw forbidden('TRIAL_ORDERS_REACHED', 'Commande impossible pour le moment. Adressez-vous au personnel.');
  if (trial.used + 1 === trial.max) {
    await notifyManagers(tx, scope, {
      type: 'trial.orders_reached',
      title: 'Votre essai est terminé',
      body: `Vos ${trial.max} commandes d’essai sont passées. Choisissez une formule ou un pass pour continuer.`,
    });
  }
}

/** Spec 070, R4 : ce que reçoit un compte à l'inscription, selon que son numéro a déjà servi. */
export async function openTrial(tx: Tx, phone: string, now = new Date()) {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${phone}))`;
  const alreadyUsed = await tx.tenant.findUnique({ where: { trialPhone: phone }, select: { id: true } });
  if (!alreadyUsed) {
    return { accountState: 'trial', paidUntil: new Date(now.getTime() + TRIAL_DAYS * DAY_MS), trialOrderLimit: TRIAL_ORDERS, trialPhone: phone } as const;
  }
  // Échéance avant le délai de grâce : la tâche horaire garde aussi ce compte suspendu.
  return { accountState: 'suspended', paidUntil: new Date(now.getTime() - (GRACE_DAYS + 1) * DAY_MS), trialOrderLimit: 0 } as const;
}
