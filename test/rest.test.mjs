import { test } from 'node:test';
import assert from 'node:assert/strict';
import { OssieClient, createCatalog, MEDIA_TYPE, CatalogError } from 'ossie-typescript/rest';
import { VERSION } from 'ossie-typescript';
import { sales } from './fixture.mjs';

const base = 'https://catalog.example/ossie';
function setup(options = {}) {
  const handler = createCatalog({ basePath: '/ossie', ...options });
  return {
    client: new OssieClient(base, { fetch: handler }),
    handler,
    send: (path, method = 'GET', body, headers = {}) =>
      handler(
        new Request(base + path, {
          method,
          ...(body !== undefined ? { body: typeof body === 'string' ? body : JSON.stringify(body) } : {}),
          headers: { 'Content-Type': MEDIA_TYPE, ...headers },
        }),
      ),
  };
}
test('discovery, creation, headers, conditional reads and deletion', async () => {
  const { client, send } = setup();
  assert.deepEqual((await client.getConfig()).spec_versions, [VERSION]);
  const response = await send('/v1/models', 'POST', sales());
  assert.equal(response.status, 201);
  assert.equal(response.headers.get('Location'), '/ossie/v1/models/shop');
  assert.equal(response.headers.get('Content-Type'), MEDIA_TYPE + '; version="0.3"');
  const { model, entityVersion, etag } = await client.getModel('shop');
  assert.deepEqual(model, sales());
  assert.deepEqual(await client.headModel('shop'), { entityVersion, etag });
  assert.equal(await client.getModel('shop', '"past", W/' + etag), null);
  assert.equal(await client.headModel('shop', '*'), null);
  assert.equal((await client.getModel('shop', '"past"')).etag, etag);
  await assert.rejects(client.createModel(sales()), { status: 409 });
  const changed = await client.replaceModel({ ...model, description: 'Changed' }, entityVersion);
  assert.notEqual(changed.entityVersion, entityVersion);
  assert.notEqual(changed.etag, etag);
  await assert.rejects(client.deleteModel('shop', entityVersion), { status: 409 });
  await client.deleteModel('shop', changed.entityVersion);
  await assert.rejects(client.getModel('shop'), { status: 404 });
  assert.notEqual((await client.createModel(sales())).entityVersion, changed.entityVersion);
});
test('competing replacements compare the latest entity version after reading the body', async () => {
  const { client } = setup(),
    m = sales();
  const { entityVersion } = await client.createModel(m);
  const updates = await Promise.allSettled(
    ['a', 'b'].map((description) => client.replaceModel({ ...m, description }, entityVersion)),
  );
  assert.equal(updates.filter((r) => r.status === 'fulfilled').length, 1);
  assert.equal(updates.find((r) => r.status === 'rejected').reason.status, 409);
});
test('server validation separates invalid models, unreadable versions and catalog names', async () => {
  const { client, send } = setup();
  const invalid = await client.validateModel({ version: VERSION });
  assert.equal(invalid.valid, false);
  assert.ok(invalid.errors.some((e) => e.path === '/datasets'));
  assert.equal((await client.validateModel({ version: 42 })).valid, false);
  const model = { ...sales(), name: 'model with spaces' };
  assert.equal((await client.validateModel(model)).valid, true);
  await assert.rejects(client.createModel(model), { status: 400 });
  await assert.rejects(
    client.createModel({ name: 'item', version: VERSION }),
    (e) => e instanceof CatalogError && e.status === 422 && e.problem.errors.length > 0,
  );
  await assert.rejects(client.validateModel({ version: '1.0.0' }), { status: 415 });
  await assert.rejects(client.validateModel([]), { status: 400 });
  assert.equal((await send('/v1/models', 'POST', '{')).status, 400);
  assert.equal((await send('/v1/models', 'POST', sales(), { 'Content-Type': 'text/plain' })).status, 415);
  assert.equal(
    (await send('/v1/models', 'POST', sales(), { Accept: MEDIA_TYPE + '; version=0.4' })).status,
    406,
  );
  assert.equal(
    (await send('/v1/models', 'POST', sales(), { 'Content-Type': MEDIA_TYPE + '; version=0.4' })).status,
    201,
  );
  assert.equal((await send('/v1/models/shop', 'PUT', sales())).status, 428);
  assert.equal((await send('/v1/models/shop', 'DELETE')).status, 428);
  assert.equal((await send('/v1/models/shop', 'PUT', model)).status, 400);
  assert.equal((await send('/v1/models/bad%2fname', 'HEAD')).status, 400);
  assert.equal((await send('/v1/models/bad%2fname', 'HEAD')).body, null);
  assert.equal((await send('/v1/models/shop', 'GET', undefined, { Accept: 'application/json' })).status, 406);
  await assert.rejects(setup({ maxBodyBytes: 20 }).client.createModel(sales()), { status: 413 });
});
test('model pages are stable by name and handle filtering and invalid sizes', async () => {
  const { client } = setup();
  for (const name of ['b2', 'a1', 'b1', 'a2']) await client.createModel({ ...sales(), name });
  const models = await Array.fromAsync(client.models({ pageSize: 1, nameContains: 'b' }));
  assert.deepEqual(
    models.map((m) => m.name),
    ['b1', 'b2'],
  );
  assert.equal(models[0].entity_version, (await client.headModel('b1')).entityVersion);
  for (const pageSize of [0, 1001, 1.5])
    await assert.rejects(client.listModels({ pageSize }), { status: 400 });
});
test('custom authorization and token renewal apply per request', async () => {
  let count = 0;
  const { client, handler } = setup({
    authorize: (req) => (req.headers.get('Authorization') === 'Bearer ticket' ? true : 401),
  });
  await assert.rejects(client.getConfig(), { status: 401 });
  const signed = new OssieClient(base + '/', {
    fetch: handler,
    token: async () => {
      count++;
      return 'ticket';
    },
  });
  await signed.createModel(sales());
  await signed.listModels();
  assert.equal(count, 2);
});
test('client checks malformed response headers and pagination cycles', async () => {
  const client = new OssieClient(base, {
    fetch: async (req) =>
      Response.json(req.url.includes('?') ? { models: [], next_page_token: 'same' } : sales()),
  });
  await assert.rejects(client.getModel('shop'), { code: 'E_PROTOCOL' });
  await assert.rejects(Array.fromAsync(client.models()), { code: 'E_PROTOCOL' });
  await assert.rejects(client.getModel('../bad'), { code: 'E_NAME' });
});
