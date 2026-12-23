import { test } from 'node:test';
import assert from 'node:assert';
import { readFileSync } from 'node:fs';

const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8');

// A script from another host runs with the account token, the GPS position and, in the
// Android app, the native plugins. Libraries come from npm and ship in the bundle.
test('index.html loads no script or stylesheet from another host', () => {
  const tags = html.match(/<(?:script|link)\b[^>]*>/gi) || [];
  assert.ok(tags.length > 0);
  assert.deepStrictEqual(tags.filter((t) => /(?:src|href)\s*=\s*["']?(?:https?:)?\/\//i.test(t)), []);
});
