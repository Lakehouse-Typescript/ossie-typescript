import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { build } from 'esbuild';
import { chromium } from 'playwright-core';
const bundle = await build({
  stdin: {
    contents: `
  import {parseModel,serializeDocument,compileQuery,compileRelational,inspectModel} from 'ossie-typescript'
  import {OssieClient,createCatalog} from 'ossie-typescript/rest'
  globalThis.check=async (text,query)=>{
    const model=parseModel(text)
    const client=new OssieClient('https://ossie.example',{fetch:createCatalog()})
    const created=await client.createModel(model)
    const copy=parseModel(serializeDocument((await client.getModel(model.name)).model,'json'))
    return {
      count:inspectModel(copy).totalMembers,
      cached:await client.getModel(model.name,created.etag)===null,
      branches:compileQuery(copy,query).branches.map(b=>b.dataset),
      sql:compileRelational(copy,'SELECT AGG(revenue) AS gross FROM shop.orders')
    }
  }`,
    resolveDir: process.cwd(),
  },
  platform: 'browser',
  format: 'iife',
  bundle: true,
  write: false,
  minify: true,
});
const browser = await chromium.launch({
  executablePath: process.env.CHROME_PATH ?? '/usr/bin/google-chrome',
});
try {
  const page = await browser.newPage();
  await page.route('https://ossie.example/**', (route) =>
    route.fulfill({ contentType: 'text/html', body: '<!doctype html><title>Ossie</title>' }),
  );
  await page.goto('https://ossie.example/');
  page.on('pageerror', (error) => console.error(error.message));
  await page.addScriptTag({ content: bundle.outputFiles[0].text });
  const result = await page.evaluate(
    ([model, query]) => globalThis.check(model, query),
    [
      readFileSync('examples/sales.ossie.yaml', 'utf8'),
      JSON.parse(readFileSync('examples/query.json', 'utf8')),
    ],
  );
  assert.equal(result.count, 11);
  assert.ok(result.cached);
  assert.deepEqual(result.branches, ['orders', 'refunds']);
  assert.match(result.sql, /list_aggregate/);
  console.log('Chrome passed model round trip, catalog, cache, wide query and relational compilation');
} finally {
  await browser.close();
}
