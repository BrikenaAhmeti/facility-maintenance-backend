import { ForbiddenException, UnauthorizedException } from '@nestjs/common';
import { isUUID } from 'class-validator';
import { eq } from 'drizzle-orm';
import { isDeepStrictEqual } from 'node:util';
import type { DatabaseTransaction } from '../database/database';
import { clientAccessProjections, platformAccessProjections } from '../database/maintenance-schema';
import type { AuthenticatedUser } from '../shared/auth-decorators';
import { hasClientAccess } from '../work-orders/work-order-coverage';
import { clientRoles, platformRoles } from './team-events';

const projectedRevision = Symbol('projected-membership-revision');
type ProjectedUser = AuthenticatedUser & { [projectedRevision]?: number };

function membershipDenied() {
  return new ForbiddenException({
    code: 'MEMBERSHIP_REQUIRED',
    message: 'Active maintenance membership is required',
  });
}

function staleMembership() {
  return new UnauthorizedException({
    code: 'MEMBERSHIP_STALE',
    message: 'Request a new access token for the current membership',
  });
}

function checkRevision(user: ProjectedUser, revision: number) {
  if (
    [user.membershipRevision, user[projectedRevision]].some(
      (value) => value !== undefined && value !== revision,
    )
  ) {
    throw staleMembership();
  }
}

function units(value: unknown) {
  if (!Array.isArray(value) || !value.every((id): id is string => typeof id === 'string')) return;
  return [...new Set(value.map((id) => id.toLowerCase()))].sort();
}

export async function requireCurrentMembership(
  database: Pick<DatabaseTransaction, 'select'>,
  user: ProjectedUser,
  lock = false,
): Promise<ProjectedUser> {
  if (!isUUID(user.sub) || user.roles.length !== 1) throw membershipDenied();
  const [role] = user.roles;
  if (platformRoles.some((candidate) => candidate === role)) {
    if (user.orgId != null) throw membershipDenied();
    const query = database
      .select()
      .from(platformAccessProjections)
      .where(eq(platformAccessProjections.userId, user.sub));
    const [access] = await (lock ? query.for('share') : query);
    if (!access?.active) throw membershipDenied();
    checkRevision(user, access.revision);
    if (access.role !== role) throw staleMembership();
    return { ...user, orgId: null, mode: null, [projectedRevision]: access.revision };
  }
  if (
    !clientRoles.some((candidate) => candidate === role) ||
    typeof user.orgId !== 'string' ||
    !isUUID(user.orgId)
  ) {
    throw membershipDenied();
  }
  const query = database
    .select()
    .from(clientAccessProjections)
    .where(eq(clientAccessProjections.orgId, user.orgId));
  const [access] = await (lock ? query.for('share') : query);
  const member = access?.snapshot.members.find(({ userId }) => userId === user.sub);
  if (
    !access ||
    !hasClientAccess(access.snapshot, new Date()) ||
    !member?.active ||
    (member.status !== undefined && member.status !== 'active')
  ) {
    throw membershipDenied();
  }
  checkRevision(user, access.revision);
  if (
    role !== member.role ||
    (user.mode !== undefined && user.mode !== access.snapshot.mode) ||
    (role === 'client_user' && !isDeepStrictEqual(units(user.unitIds), units(member.unitIds)))
  ) {
    throw staleMembership();
  }
  return {
    ...user,
    mode: access.snapshot.mode,
    unitIds: member.unitIds,
    [projectedRevision]: access.revision,
  };
}
