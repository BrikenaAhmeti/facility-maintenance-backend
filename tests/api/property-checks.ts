import {
  apiError,
  items,
  itemTypes,
  json,
  layoutTree,
  noContent,
  node,
  nodeDetail,
} from './contracts';
import type { FixtureUser, HttpRunner } from './http-runner';

const paidSite = { city: 'Tirana', address: 'Rruga Sami Frashëri 16' };

export async function checkProperty(
  runner: HttpRunner,
  owner: FixtureUser | undefined,
  technician: FixtureUser | undefined,
  label: string,
) {
  const leaf = { name: `${label} layout`, type: 'area' };
  await runner.check(
    'Property rejects an unknown create field',
    ['property', 'POST', '/nodes'],
    owner && { token: owner.token, body: { ...leaf, unexpected: true } },
    apiError(400, 'Bad Request', undefined, 'property unexpected should not exist'),
  );
  await runner.check(
    'Property rejects a technician creating a node',
    ['property', 'POST', '/nodes'],
    technician && { token: technician.token, body: leaf },
    apiError(403, 'Forbidden resource'),
  );

  const tree = await runner.check(
    'Read the fixture client layout',
    ['property', 'GET', '/nodes'],
    owner && { token: owner.token },
    json(200, 'layout tree', layoutTree),
    {
      verify: (rows) => rows.every(({ clientId }) => clientId === owner?.orgId),
      assertion: 'Only nodes from the fixture client are returned',
    },
  );
  const existing = tree?.find(
    ({ address, city, siteRef }) =>
      address === paidSite.address && city === paidSite.city && siteRef,
  );
  const location = await runner.check(
    'Create the paid fixture location',
    ['property', 'POST', '/nodes'],
    !existing && owner && tree
      ? { token: owner.token, body: { ...paidSite, type: 'location', name: `${label} site` } }
      : undefined,
    json(201, 'layout node', node),
    {
      verify: (row) =>
        row.clientId === owner?.orgId &&
        row.parentId === null &&
        row.siteBinding === 'bound' &&
        !!row.siteRef,
      assertion: 'The root binds to a paid site in the fixture client',
      skip: existing ? 'The paid fixture location already exists' : undefined,
    },
  );
  const root = existing ?? location;

  async function createArea(name: string, covered: boolean, test: string) {
    return runner.check(
      test,
      ['property', 'POST', '/nodes'],
      owner &&
        root && { token: owner.token, body: { name, type: 'area', parentId: root.id, covered } },
      json(201, 'layout node', node),
      {
        verify: (row) =>
          row.clientId === owner?.orgId &&
          row.parentId === root?.id &&
          row.covered === covered &&
          row.name === name &&
          row.archivedAt === null,
        assertion: 'The new area belongs to the paid root and preserves requested coverage',
      },
    );
  }

  const created = await createArea(leaf.name, false, 'Create a disposable layout node');
  const nodeInput = owner && created && { token: owner.token, id: created.id };
  await runner.check(
    'Read the node and its path',
    ['property', 'GET', '/nodes/:id'],
    nodeInput,
    json(200, 'layout node with path', nodeDetail),
    {
      verify: (row) =>
        row.id === created?.id &&
        row.path.at(0)?.id === root?.id &&
        row.path.at(-1)?.id === created?.id &&
        !row.effectiveCovered,
      assertion: 'The path connects the paid root to the new node',
    },
  );
  await runner.check(
    'Property rejects a duplicate sibling name',
    ['property', 'POST', '/nodes'],
    owner && root && created && { token: owner.token, body: { ...leaf, parentId: root.id } },
    apiError(409, 'A node with this name already exists under the same parent', 'NODE_NAME_IN_USE'),
  );
  const newName = `${leaf.name} renamed`;
  await runner.check(
    'Rename the node',
    ['property', 'PATCH', '/nodes/:id'],
    nodeInput && { ...nodeInput, body: { name: newName } },
    json(200, 'layout node', node),
    {
      verify: (row) => row.id === created?.id && row.name === newName,
      assertion: 'The same node has the new name',
    },
  );
  const archived = await runner.check(
    'Archive the node',
    ['property', 'DELETE', '/nodes/:id'],
    nodeInput,
    noContent,
  );
  await runner.check(
    'The archived node no longer resolves',
    ['property', 'GET', '/nodes/:id'],
    archived ? nodeInput : undefined,
    apiError(404, 'Layout node not found'),
  );

  const available = await runner.check(
    'Read the electrical item catalog',
    ['property', 'GET', '/catalog/item-types'],
    owner && { token: owner.token, query: { category: 'electrical' } },
    json(200, 'item type list', itemTypes),
    {
      verify: (rows) =>
        rows.some(
          ({ active, clientId, category }) =>
            active && clientId === null && category === 'electrical',
        ),
      assertion: 'The catalog contains a seeded global electrical type',
    },
  );
  const itemType = available?.find(
    ({ active, clientId, category }) => active && clientId === null && category === 'electrical',
  );

  async function createAsset(covered: boolean, name: string) {
    const area = await createArea(`${label} ${name}`, covered, `Create the ${name} area`);
    const result = await runner.check(
      `Create the ${name} asset`,
      ['property', 'POST', '/nodes/:id/items'],
      owner &&
        area &&
        itemType && {
          token: owner.token,
          id: area.id,
          body: { itemTypeId: itemType.id, quantity: 1 },
        },
      json(201, 'item list', items),
      {
        verify: (rows) =>
          rows.length === 1 &&
          rows[0].nodeId === area?.id &&
          rows[0].itemTypeId === itemType?.id &&
          rows[0].clientId === owner?.orgId &&
          rows[0].archivedAt === null,
        assertion: 'Exactly one fixture asset belongs to the requested area and type',
      },
    );
    return result?.[0];
  }

  const covered = await createAsset(true, 'covered');
  const uncovered = await createAsset(false, 'uncovered');
  return { covered, uncovered };
}
