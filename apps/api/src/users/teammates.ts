import type { PrismaClient } from '@repo/db';
import type { Teammate } from '@repo/dto';

/**
 * Who a call can be handed to: every user who has not been deleted. Whether
 * they are online is for the call controller to say when the transfer is
 * attempted, not for this rule.
 */
const CAN_TAKE_A_CALL = { deletedAt: null } as const;

/** Everyone a user can hand a call to, other than themselves. */
export async function listTeammates(
  db: PrismaClient,
  userId: string,
): Promise<Teammate[]> {
  const users = await db.user.findMany({
    where: { id: { not: userId }, ...CAN_TAKE_A_CALL },
    select: {
      id: true,
      name: true,
      email: true,
      departments: {
        where: { department: { deletedAt: null } },
        orderBy: { order: 'asc' },
        select: { department: { select: { name: true } } },
      },
    },
  });

  return users
    .map((user) => ({
      id: user.id,
      // Not everyone has a name; their email is what colleagues know instead.
      name: user.name?.trim() || user.email,
      departments: user.departments.map(
        (membership) => membership.department.name,
      ),
    }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * Whether a call can be handed to this user: one `listTeammates` would list
 * to somebody else. The call controller asks before it sends a call to a
 * teammate's voicemail, which rings nobody and so asks nobody's softphone.
 */
export async function isTransferTarget(
  db: Pick<PrismaClient, 'user'>,
  userId: string,
): Promise<boolean> {
  const user = await db.user.findFirst({
    where: { id: userId, ...CAN_TAKE_A_CALL },
    select: { id: true },
  });
  return user !== null;
}
