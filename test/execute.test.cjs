'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const readline = require('node:readline');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

test('execute/buildSharePrompt: 插件接管 B 站业务动作与分享提示词', async (t) => {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'kirari-bili-exec-'));
    t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
    for (const dir of ['bin', 'lib', 'commands']) {
        fs.cpSync(path.join(__dirname, '..', dir), path.join(cwd, dir), { recursive: true });
    }
    fs.writeFileSync(path.join(cwd, 'offline.cjs'),
        "require('./lib/bili-api.cjs').BiliApi.prototype.init = async () => {};");
    const child = spawn(process.execPath, ['-r', './offline.cjs', 'bin/server.cjs'], {
        cwd, stdio: ['pipe', 'pipe', 'pipe'],
    });
    t.after(() => { try { child.kill(); } catch { /* 已退出 */ } });
    const rl = readline.createInterface({ input: child.stdout });
    let seq = 0;
    const waiter = new Map();
    rl.on('line', (line) => {
        const msg = JSON.parse(line);
        if (waiter.has(msg.id)) { const resolve = waiter.get(msg.id); waiter.delete(msg.id); resolve(msg); }
    });
    const rpc = (method, params) => new Promise((resolve, reject) => {
        const id = ++seq;
        waiter.set(id, resolve);
        child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
        setTimeout(() => { if (waiter.delete(id)) reject(new Error('rpc timeout: ' + method)); }, 5000).unref();
    });
    const service = async (method, payload) => (await rpc('service.call', {
        serviceId: 'bili.explore', method, params: { args: [payload] },
    })).result;
    const execute = async (action, input, settings) => await service('execute', { action, input: { action, ...input }, settings });

    const hello = await rpc('host.hello');
    assert.equal(hello.result.ok, true);

    assert.equal((await execute('settings', {}, { enabled: false, comment: true })).comment, true);
    assert.match((await execute('discover', { fromSchedule: true }, { enabled: true, autoBrowse: false })).error, /autoBrowse/);
    assert.match((await execute('like', { bvid: 'BV1x' }, { enabled: true, like: false })).error, /未开启/);
    assert.match((await execute('comment', { bvid: 'BV1x', text: '加我私信' }, { enabled: true, comment: true })).error, /评论必须/);
    assert.match((await execute('unknown-action', {}, { enabled: true })).error, /未知 action/);
    assert.match((await execute('explore', { keyword: '' }, { enabled: true })).error, /keyword/);

    const built = await service('buildSharePrompt', { titles: ['测试标题'], recentlyShared: ['旧标题'] });
    assert.match(built.prompt, /《测试标题》/);
    assert.match(built.prompt, /已经跟他说过/);
    assert.match(built.prompt, /《旧标题》/);
    assert.match(built.prompt, /不想说就跳过/);

    const disposed = await rpc('host.dispose');
    assert.equal(disposed.result.ok, true);
    await new Promise((resolve) => child.once('exit', resolve));
});
