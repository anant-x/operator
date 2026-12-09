import { readFile, writeFile } from 'node:fs/promises';
const [clientId] = process.argv.slice(2);
if (!/^[\w-]+\.apps\.googleusercontent\.com$/.test(clientId || '')) throw new Error('Pass the public Chrome Extension OAuth client ID.');
const file = new URL('../apps/extension/manifest.json', import.meta.url);
const manifest = JSON.parse(await readFile(file, 'utf8'));
manifest.oauth2 = { client_id: clientId, scopes: ['https://www.googleapis.com/auth/gmail.readonly'] };
await writeFile(file, JSON.stringify(manifest, null, 2) + '\n');
console.log('Public client ID saved. Reload the extension and connect Gmail in Settings.');
