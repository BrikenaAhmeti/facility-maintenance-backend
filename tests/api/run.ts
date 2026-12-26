import { randomUUID } from 'node:crypto';
import { apiError, json, noContent, profile, schedule, teamMember, tokens } from './contracts';
import { HttpRunner, type FixtureUser } from './http-runner';
import { checkProperty } from './property-checks';
import { checkInbox, checkWorkOrders } from './work-order-checks';

const fixtureCity = 'tirana';
const fixtureSkill = 'electrical';

async function signIn(
  runner: HttpRunner,
  email: string,
  role: 'client_admin' | 'client_technician',
) {
  const name = role === 'client_admin' ? 'fixture client admin' : 'fixture technician';
  const session = await runner.check(
    `Log in the ${name}`,
    ['identity', 'POST', '/auth/login'],
    runner.password ? { body: { email, password: runner.password, client: 'mobile' } } : undefined,
    json(200, 'mobile session tokens', tokens),
  );
  const member = await runner.check(
    `Read the ${name} profile`,
    ['identity', 'GET', '/users/me'],
    session && { token: session.accessToken },
    json(200, 'current user profile', profile),
    {
      verify: (row) =>
        row.role === role &&
        row.email === email &&
        row.active &&
        row.mode === 'self' &&
        row.orgId !== null,
      assertion: 'The profile belongs to the expected active self-managed account',
    },
  );
  const user =
    session && member?.orgId
      ? { token: session.accessToken, userId: member.userId, orgId: member.orgId }
      : undefined;
  return { user, session };
}

async function prepareShift(
  runner: HttpRunner,
  owner: FixtureUser | undefined,
  technician: FixtureUser | undefined,
) {
  const teamMemberUpdated = await runner.check(
    'Set the fixture technician city and electrical skill',
    ['identity', 'PATCH', '/users/:id'],
    owner && technician && owner.orgId === technician.orgId
      ? {
          token: owner.token,
          id: technician.userId,
          body: { cityCodes: [fixtureCity], skills: [fixtureSkill] },
        }
      : undefined,
    json(200, 'team member', teamMember),
    {
      verify: (row) =>
        row.userId === technician?.userId &&
        row.orgId === owner?.orgId &&
        row.cityCodes.includes(fixtureCity) &&
        row.skills.includes(fixtureSkill),
      assertion: 'Identity saved the city and skill for the fixture technician',
    },
  );
  const rota = await runner.check(
    'Read the projected fixture technician rota',
    ['maintenance', 'GET', '/schedules'],
    owner && teamMemberUpdated && { token: owner.token },
    json(200, 'weekly rota', schedule),
    {
      poll: true,
      verify: (row) =>
        row.orgId === owner?.orgId &&
        row.technicians.some(
          ({ userId, cityCodes, skills }) =>
            userId === technician?.userId &&
            cityCodes.includes(fixtureCity) &&
            skills.includes(fixtureSkill),
        ),
      assertion: 'Maintenance projects the fixture technician city and skill',
    },
  );
  const today = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Europe/Tirane',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date());
  const weekday = new Date(`${today}T00:00:00Z`).getUTCDay() || 7;
  const fullDayShift = rota?.occurrences.some(
    (shift) =>
      shift.date === today &&
      shift.available &&
      shift.effectiveId === technician?.userId &&
      shift.cityCode === fixtureCity &&
      shift.startMinute === 0 &&
      shift.endMinute === 1440,
  );
  const created = await runner.check(
    'Create an all-day fixture shift',
    ['maintenance', 'POST', '/schedules/shifts'],
    !fullDayShift && rota && owner && technician
      ? {
          token: owner.token,
          body: {
            technicianId: technician.userId,
            cityCode: fixtureCity,
            weekday,
            startMinute: 0,
            endMinute: 1440,
          },
        }
      : undefined,
    noContent,
    {
      skip: fullDayShift
        ? 'The disposable technician already has an all-day shift today'
        : undefined,
    },
  );
  return Boolean(fullDayShift || created);
}

async function main() {
  const runner = new HttpRunner();
  const label = `API fixture ${randomUUID()}`;
  try {
    await runner.check(
      'Identity rejects a missing access token',
      ['identity', 'GET', '/users/me'],
      {},
      apiError(401, 'Bearer access token required'),
    );
    const owner = await signIn(runner, 'admin@business.facility.test', 'client_admin');
    const technician = await signIn(
      runner,
      'technician@business.facility.test',
      'client_technician',
    );
    if (owner.user && technician.user && owner.user.orgId !== technician.user.orgId) {
      runner.block('The seeded fixture accounts belong to different clients');
    }
    const canAssign = await prepareShift(runner, owner.user, technician.user);
    const assets = await checkProperty(runner, owner.user, technician.user, label);
    const orderId = await checkWorkOrders(
      runner,
      owner.user,
      technician.user,
      canAssign,
      assets,
      label,
    );
    await checkInbox(runner, owner.user, orderId);

    for (const [name, fixture] of [
      ['client admin', owner],
      ['technician', technician],
    ] as const) {
      await runner.check(
        `Log out the fixture ${name}`,
        ['identity', 'POST', '/auth/logout'],
        fixture.session && {
          body: { client: 'mobile', refreshToken: fixture.session.refreshToken },
        },
        noContent,
      );
    }
  } catch {
    runner.block('The runner stopped unexpectedly');
  }
  await runner.finish();
}

void main().catch(() => {
  console.error('Could not write the HTTP test report');
  process.exitCode = 1;
});
