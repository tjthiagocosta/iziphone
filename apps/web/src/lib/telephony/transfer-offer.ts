import type { IncomingCall, Teammate } from '@repo/dto';

/**
 * What the offer says above the caller's number when a teammate brings the
 * user into a call already going: handing it over, asking them before they
 * do, or adding them to it as a third person. Null for any other call. The
 * controller knows users by id only; the name comes from the list the user
 * picks teammates from.
 */
export function offerIntroduction(
  offer: IncomingCall,
  teammates: readonly Teammate[],
): string | null {
  if (offer.transferredBy?.askFirst) {
    const name = nameOf(offer.transferredBy.userId, teammates);
    return `${name ?? 'A teammate'} is asking to transfer this call to you`;
  }
  if (offer.transferredBy) {
    const name = nameOf(offer.transferredBy.userId, teammates);
    return `Transferred by ${name ?? 'a teammate'}`;
  }
  if (offer.addedBy) {
    const name = nameOf(offer.addedBy.userId, teammates);
    return `${name ?? 'A teammate'} is adding you to a call`;
  }
  return null;
}

function nameOf(
  userId: string,
  teammates: readonly Teammate[],
): string | undefined {
  return teammates.find((teammate) => teammate.id === userId)?.name;
}
