"use strict";
const test = require('node:test');
const assert = require('node:assert/strict');
const { invokeService } = require('../bin/server.cjs');

test('service dispatch preserves legacy args-only calls', async () => {
  let received;
  const methods = { handler(...args) { received = args; return 'ok'; } };
  assert.equal(await invokeService(methods, 'handler', { args: ['legacy'] }), 'ok');
  assert.deepEqual(received, [['legacy'], undefined]);
});

test('service dispatch forwards opaque conversation context', async () => {
  let received;
  const context = { opaque: true };
  const methods = { handler(...args) { received = args; return 'ok'; } };
  assert.equal(await invokeService(methods, 'handler', { args: ['new'], conversationContext: context }), 'ok');
  assert.deepEqual(received, [['new'], context]);
});
