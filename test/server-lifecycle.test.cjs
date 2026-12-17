"use strict";
const test = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

test('import leaves stdin untouched; CLI replies to handshake and disposal offline', t => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'kirari-bili-'));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  for (const dir of ['bin', 'lib', 'commands']) {
    fs.cpSync(path.join(__dirname, '..', dir), path.join(cwd, dir), { recursive: true });
  }
  const options = { cwd, encoding: 'utf8', timeout: 5000 };
  const imported = spawnSync(process.execPath, ['-e', `
    const assert = require('node:assert/strict');
    const before = process.stdin.listenerCount('data');
    require('./bin/server.cjs');
    assert.equal(process.stdin.listenerCount('data'), before);
    assert.equal(require('node:fs').existsSync('data'), false);
  `], options);
  assert.equal(imported.status, 0, imported.stderr);
  fs.writeFileSync(path.join(cwd, 'offline.cjs'),
    "require('./lib/bili-api.cjs').BiliApi.prototype.init = async () => {};");
  const input = ['host.hello', 'host.ping', 'host.dispose'].map((method, id) =>
    JSON.stringify({ jsonrpc: '2.0', id, method }) + '\n').join('');
  const cli = spawnSync(process.execPath, ['-r', './offline.cjs', 'bin/server.cjs'], { ...options, input });
  assert.equal(cli.status, 0, cli.stderr);
  const replies = cli.stdout.trim().split('\n').map(line => JSON.parse(line));
  assert.deepEqual(replies.map(r => [r.id, r.result.ok]), [[0,true], [1,true], [2,true]]);
  assert.equal(replies[0].result.api, 1);
  assert.equal(replies[0].result.pack, 'com.akisaki.bili.explore');
});

test('startup and status do not initialize network access', async () => {
  const { BiliApi } = require('../lib/bili-api.cjs');
  const api = new BiliApi();
  api.ensureBuvid = async () => assert.fail('unexpected network initialization');
  await api.init();
  assert.equal(typeof api.loginStatus().loggedIn, 'boolean');
});
