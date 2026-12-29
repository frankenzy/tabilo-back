import type { Tx } from '../prisma/prisma.service';

/** Notification dans l'application au propriétaire et aux gérants d'un établissement. */
export async function notifyManagers(
  tx: Tx,
  { tenantId, establishmentId }: { tenantId: string; establishmentId: string },
  message: { type: string; title: string; body: string },
): Promise<void> {
  const managers = await tx.membership.findMany({
    where: { establishmentId, user: { status: 'active' }, role: { tenantId: null, key: { in: ['owner', 'manager'] } } },
    select: { userId: true },
  });
  await tx.notification.createMany({ data: managers.map(({ userId }) => ({ tenantId, establishmentId, userId, ...message })) });
}
