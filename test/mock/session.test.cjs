const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const test = require('node:test');
const vm = require('node:vm');

const { ExecutionContext, Session, attach, isAttached, patchWebFrameMain } = require('../..');

class MockDebugger extends EventEmitter {
  constructor() {
    super();
    this.attached = false;
    this.attachCalls = [];
    this.commands = [];
    this.runtimeEvaluateResult = undefined;
  }

  attach(protocolVersion) {
    this.attached = true;
    this.attachCalls.push(protocolVersion);
  }

  isAttached() {
    return this.attached;
  }

  detach() {
    this.attached = false;
  }

  async sendCommand(method, params, sessionId) {
    this.commands.push({ method, params, sessionId });

    if (method === 'Target.getTargetInfo') {
      return {
        targetInfo: {
          targetId: 'target-1',
          type: 'page',
          title: 'Mock page',
          url: 'https://example.test/',
          attached: true,
          canAccessOpener: false,
        },
      };
    }

    if (method === 'Schema.getDomains') {
      return { domains: [{ name: 'Page' }, { name: 'Runtime' }, { name: 'Target' }] };
    }

    if (method === 'Runtime.evaluate') {
      if (this.runtimeEvaluateResult instanceof Error) {
        throw this.runtimeEvaluateResult;
      }
      return this.runtimeEvaluateResult ?? { result: { value: undefined } };
    }

    if (method === 'Page.addScriptToEvaluateOnNewDocument') {
      return { identifier: 'script-1' };
    }

    if (method === 'Target.detachFromTarget') {
      return {};
    }

    return {};
  }
}

function createMockWebContents() {
  const webContents = new EventEmitter();
  webContents.id = 101;
  webContents.debugger = new MockDebugger();
  webContents.session = { serviceWorkers: new EventEmitter() };
  webContents.mainFrame = {
    processId: 1,
    routingId: 2,
    framesInSubtree: [],
    isDestroyed: () => false,
    executeJavaScript: async () => undefined,
  };
  return webContents;
}

test('attach wires a MainSession onto webContents.cdp', async () => {
  const webContents = createMockWebContents();

  const session = attach(webContents, '1.3');
  await session.getTargetInfo();

  assert.equal(webContents.cdp, session);
  assert.equal(isAttached(webContents), true);
  assert.deepEqual(webContents.debugger.attachCalls, ['1.3']);
});

test('Session.send forwards commands through Electron debugger with session id', async () => {
  const webContents = createMockWebContents();
  const session = new Session(webContents, 'child-session');

  await session.send('Runtime.evaluate', { expression: '1 + 1' });

  const command = webContents.debugger.commands.find(({ method }) => method === 'Runtime.evaluate');
  assert.equal(command.sessionId, 'child-session');
  assert.deepEqual(command.params, { expression: '1 + 1' });
});

test('ExecutionContext.evaluate sends Runtime.evaluate and parses SuperJSON results', async () => {
  const webContents = createMockWebContents();
  const session = new Session(webContents);
  const expected = { total: 5, createdAt: new Date('2026-05-05T00:00:00.000Z') };
  webContents.debugger.runtimeEvaluateResult = {
    result: {
      value: session.superJSON.stringify(expected),
    },
  };

  const context = new ExecutionContext(session, 7);
  const actual = await context.evaluate((a, b) => ({ total: a + b }), 2, 3);

  assert.deepEqual(actual, expected);

  const command = webContents.debugger.commands.findLast(({ method }) => method === 'Runtime.evaluate');
  assert.equal(command.params.contextId, 7);
  assert.equal(command.params.awaitPromise, true);
  assert.equal(command.params.returnByValue, false);
  assert.match(command.params.expression, /const fn = \(a, b\) =>/);
});

test('ExecutionContext.evaluate keeps script options out of Runtime.evaluate params', async () => {
  const webContents = createMockWebContents();
  const session = new Session(webContents);
  webContents.debugger.runtimeEvaluateResult = {
    result: {
      value: session.superJSON.stringify('ready'),
    },
  };

  const context = new ExecutionContext(session, 9);
  const actual = await context.evaluate(
    {
      timeout: 1234,
      script: {
        initScript: 'globalThis.__contextEvaluateScript = true;',
      },
    },
    () => 'ready',
  );

  assert.equal(actual, 'ready');

  const command = webContents.debugger.commands.findLast(({ method }) => method === 'Runtime.evaluate');
  assert.equal(command.params.contextId, 9);
  assert.equal(command.params.timeout, 1234);
  assert.equal('script' in command.params, false);
  assert.match(command.params.expression, /__contextEvaluateScript/);
});

test('Session.evaluate applies session-level script defaults', async () => {
  const webContents = createMockWebContents();
  const session = new Session(webContents);
  await session.applyOptions({
    script: {
      initScript: 'globalThis.__sessionDefaultScript = true;',
    },
  });
  webContents.debugger.runtimeEvaluateResult = {
    result: {
      value: session.superJSON.stringify('ready'),
    },
  };

  const actual = await session.evaluate(() => 'ready');

  assert.equal(actual, 'ready');

  const command = webContents.debugger.commands.findLast(({ method }) => method === 'Runtime.evaluate');
  assert.match(command.params.expression, /__sessionDefaultScript/);
});

test('WebFrameMain.evaluate accepts options object with userGesture and script options', async () => {
  const webContents = createMockWebContents();
  const session = new Session(webContents);
  const calls = [];
  const frame = {
    executeJavaScript: async (...callArgs) => {
      calls.push(callArgs);
      return session.superJSON.stringify({ ok: true });
    },
  };

  patchWebFrameMain(session, frame);

  const actual = await frame.evaluate(
    {
      userGesture: true,
      initScript: 'globalThis.__frameEvaluateOption = true;',
    },
    () => ({ ok: globalThis.__frameEvaluateOption === true }),
  );

  assert.deepEqual(actual, { ok: true });
  assert.equal(calls[0].length, 2);
  assert.equal(calls[0][1], true);
  assert.match(calls[0][0], /__frameEvaluateOption/);
});

test('WebFrameMain.evaluate preserves boolean userGesture overload', async () => {
  const webContents = createMockWebContents();
  const session = new Session(webContents);
  const calls = [];
  const frame = {
    executeJavaScript: async (...callArgs) => {
      calls.push(callArgs);
      return session.superJSON.stringify('ok');
    },
  };

  patchWebFrameMain(session, frame);

  const actual = await frame.evaluate(false, () => 'ok');

  assert.equal(actual, 'ok');
  assert.equal(calls[0].length, 2);
  assert.equal(calls[0][1], false);
});

test('WebFrameMain.evaluate omits userGesture when it is not provided', async () => {
  const webContents = createMockWebContents();
  const session = new Session(webContents);
  const calls = [];
  const frame = {
    executeJavaScript: async (...callArgs) => {
      calls.push(callArgs);
      return session.superJSON.stringify('ok');
    },
  };

  patchWebFrameMain(session, frame);

  const actual = await frame.evaluate(() => 'ok');

  assert.equal(actual, 'ok');
  assert.equal(calls[0].length, 1);
});

test('WebFrameMain.evaluate applies session-level script defaults', async () => {
  const webContents = createMockWebContents();
  const session = new Session(webContents);
  session.setScriptOptions({
    initScript: 'globalThis.__frameSessionDefaultScript = true;',
  });
  const calls = [];
  const frame = {
    executeJavaScript: async (...callArgs) => {
      calls.push(callArgs);
      return session.superJSON.stringify('ok');
    },
  };

  patchWebFrameMain(session, frame);

  assert.equal(await frame.evaluate(() => 'ok'), 'ok');
  assert.match(calls[0][0], /__frameSessionDefaultScript/);
});

test('WebFrameMain.evaluate applies patch defaults and lets per-call script override them', async () => {
  const webContents = createMockWebContents();
  const session = new Session(webContents);
  const calls = [];
  const frame = {
    executeJavaScript: async (...callArgs) => {
      calls.push(callArgs);
      return session.superJSON.stringify('ok');
    },
  };

  patchWebFrameMain(session, frame, {
    initScript: 'globalThis.__defaultFrameScript = true;',
  });

  await frame.evaluate(() => 'ok');
  await frame.evaluate(
    {
      script: {
        initScript: 'globalThis.__overrideFrameScript = true;',
      },
    },
    () => 'ok',
  );

  assert.match(calls[0][0], /__defaultFrameScript/);
  assert.doesNotMatch(calls[0][0], /__overrideFrameScript/);
  assert.match(calls[1][0], /__overrideFrameScript/);
  assert.doesNotMatch(calls[1][0], /__defaultFrameScript/);
});

test('patchWebFrameMain respects overwrite option', async () => {
  const webContents = createMockWebContents();
  const session = new Session(webContents);
  const existingEvaluate = async () => 'existing';
  const frame = {
    evaluate: existingEvaluate,
    executeJavaScript: async () => session.superJSON.stringify('patched'),
  };

  patchWebFrameMain(session, frame);
  assert.equal(frame.evaluate, existingEvaluate);
  assert.equal(await frame.evaluate(), 'existing');

  patchWebFrameMain(session, frame, { overwrite: true });
  assert.notEqual(frame.evaluate, existingEvaluate);
  assert.equal(await frame.evaluate(() => 'patched'), 'patched');
});

test('MainSession.setup applies frame evaluate script defaults to existing and created frames', async () => {
  const webContents = createMockWebContents();
  const frameCalls = [];
  let session;
  webContents.mainFrame.executeJavaScript = async (...callArgs) => {
    frameCalls.push(callArgs);
    return callArgs[0].includes('const fn =') ? session.superJSON.stringify('main') : undefined;
  };

  session = attach(webContents);
  await session.setup({
    initScript: 'globalThis.__setupFrameScript = true;',
    timeout: 4321,
  });

  assert.equal(await webContents.mainFrame.evaluate(() => 'main'), 'main');

  const mainEvaluateCall = frameCalls.find(([source]) => source.includes('const fn ='));
  assert.match(mainEvaluateCall[0], /__setupFrameScript/);

  const childCalls = [];
  const childFrame = {
    processId: 3,
    routingId: 4,
    framesInSubtree: [],
    isDestroyed: () => false,
    executeJavaScript: async (...callArgs) => {
      childCalls.push(callArgs);
      return session.superJSON.stringify('child');
    },
  };

  webContents.emit('frame-created', {}, { frame: childFrame });

  assert.equal(await childFrame.evaluate(() => 'child'), 'child');
  assert.match(childCalls[0][0], /__setupFrameScript/);
});

test('Session.exposeFunction applies script options to browser bridge injection', async () => {
  const webContents = createMockWebContents();
  const session = new Session(webContents);

  await session.exposeFunction('nativeFromMock', () => undefined, {
    script: {
      initScript: 'globalThis.__exposeFunctionScript = true;',
    },
  });

  const command = webContents.debugger.commands.findLast(({ method }) => method === 'Page.addScriptToEvaluateOnNewDocument');

  assert.match(command.params.source, /__exposeFunctionScript/);
});

async function createCallbackBridge(options, onInvoke = () => {}) {
  const webContents = createMockWebContents();
  const session = new Session(webContents);
  await session.exposeFunction('nativeCallback', () => undefined, { mode: 'CDP', ...options });
  const source = webContents.debugger.commands.findLast(command => command.method === 'Page.addScriptToEvaluateOnNewDocument').params.source;
  const intervals = new Map();
  const timeouts = new Map();
  let nextTimer = 0;
  const requests = [];
  const context = vm.createContext({
    URL,
    console: { debug() {}, warn() {} },
    setInterval: fn => { intervals.set(++nextTimer, fn); return nextTimer; },
    clearInterval: id => intervals.delete(id),
    setTimeout: fn => { timeouts.set(++nextTimer, fn); return nextTimer; },
    clearTimeout: id => timeouts.delete(id),
    '$cdp.callback.invoke': payload => {
      const request = session.superJSON.parse(payload);
      requests.push(request);
      onInvoke(context.$cdp.callback, request);
    },
  });
  await vm.runInContext(source, context);
  return { context, requests, intervals, timeouts };
}

test('exposed callbacks settle synchronous undefined responses without polling', async () => {
  const { context, intervals, timeouts } = await createCallbackBridge({
    withReturnValue: { delay: 60000, timeout: 1000 }, retry: true,
  }, (callback, request) => { callback.returnValues[request.sequence].value = undefined; });
  assert.equal(await context.nativeCallback(), undefined);
  assert.equal(intervals.size, 0);
  assert.equal(timeouts.size, 0);
  assert.deepEqual(Object.keys(context.$cdp.callback.returnValues), []);
  assert.deepEqual(Object.keys(context.$cdp.callback.errors), []);
});

test('acknowledgement stops retry and renderer timeout before an asynchronous result', async () => {
  const bridge = await createCallbackBridge({ withReturnValue: { timeout: 1000 }, retry: { delay: 10 } });
  const promise = bridge.context.nativeCallback();
  const sequence = bridge.requests[0].sequence;
  assert.equal(bridge.intervals.size, 1);
  assert.equal(bridge.timeouts.size, 1);
  bridge.context.$cdp.callback.returnValues[sequence].init = true;
  assert.equal(bridge.intervals.size, 0);
  assert.equal(bridge.timeouts.size, 0);
  const error = new TypeError('response-error');
  bridge.context.$cdp.callback.errors[sequence].value = error;
  await assert.rejects(promise, error);
  assert.deepEqual(Object.keys(bridge.context.$cdp.callback.returnValues), []);
});

test('retry budgets are independent per call and stop after the configured count', async () => {
  const bridge = await createCallbackBridge({ retry: { count: 1, delay: 1 } });
  for (let call = 0; call < 2; call++) {
    assert.equal(bridge.context.nativeCallback(), undefined);
    const tick = [...bridge.intervals.values()][0];
    tick();
    tick();
    assert.equal(bridge.requests.length, (call + 1) * 2);
    assert.equal(bridge.intervals.size, 0);
    assert.deepEqual(Object.keys(bridge.context.$cdp.callback.returnValues), []);
  }
});

test('fire-and-forget retry is cleaned up on acknowledgement', async () => {
  const bridge = await createCallbackBridge({ retry: true, withReturnValue: false });
  assert.equal(bridge.context.nativeCallback(), undefined);
  bridge.context.$cdp.callback.returnValues[bridge.requests[0].sequence].init = true;
  assert.equal(bridge.intervals.size, 0);
  assert.deepEqual(Object.keys(bridge.context.$cdp.callback.returnValues), []);
});

test('transport errors and unacknowledged timeouts release callback state', async () => {
  const failed = await createCallbackBridge({ withReturnValue: true }, () => { throw new Error('transport-failure'); });
  assert.throws(() => failed.context.nativeCallback(), /transport-failure/);
  assert.deepEqual(Object.keys(failed.context.$cdp.callback.returnValues), []);
  const timed = await createCallbackBridge({ withReturnValue: { timeout: 10 }, retry: true });
  const promise = timed.context.nativeCallback();
  [...timed.timeouts.values()][0]();
  await assert.rejects(promise, /Operation did not complete before the timeout/);
  assert.equal(timed.intervals.size, 0);
  assert.equal(timed.timeouts.size, 0);
  assert.deepEqual(Object.keys(timed.context.$cdp.callback.errors), []);
});

test('Session.exposeFunction applies session-level script defaults', async () => {
  const webContents = createMockWebContents();
  const session = new Session(webContents);
  session.setScriptOptions({
    initScript: 'globalThis.__exposeFunctionDefaultScript = true;',
  });

  await session.exposeFunction('nativeDefaultFromMock', () => undefined);

  const command = webContents.debugger.commands.findLast(({ method }) => method === 'Page.addScriptToEvaluateOnNewDocument');

  assert.match(command.params.source, /__exposeFunctionDefaultScript/);
});

test('auto-attached sessions inherit session-level script defaults', async () => {
  const webContents = createMockWebContents();
  const session = new Session(webContents);
  await session.applyOptions({
    script: {
      initScript: 'globalThis.__attachedSessionDefaultScript = true;',
    },
  });

  let attachedSession;
  session.on('session-attached', childSession => {
    attachedSession = childSession;
  });

  await session.setAutoAttach();
  webContents.debugger.emit('message', {}, 'Target.attachedToTarget', {
    sessionId: 'child-session',
    targetInfo: {
      targetId: 'worker-target',
      type: 'worker',
      title: 'Mock worker',
      url: 'https://example.test/worker.js',
      attached: true,
      canAccessOpener: false,
    },
  });
  await new Promise(resolve => setTimeout(resolve, 20));

  assert.ok(attachedSession);
  webContents.debugger.runtimeEvaluateResult = {
    result: {
      value: attachedSession.superJSON.stringify('ok'),
    },
  };

  assert.equal(await attachedSession.evaluate(() => 'ok'), 'ok');

  const command = webContents.debugger.commands.findLast(({ method }) => method === 'Runtime.evaluate');
  assert.equal(command.sessionId, 'child-session');
  assert.match(command.params.expression, /__attachedSessionDefaultScript/);
});

function attachTarget(webContents, parent, id, type) {
  const child = new Promise(resolve => {
    const onAttached = session => {
      parent.off('session-attached', onAttached);
      resolve(session);
    };
    parent.on('session-attached', onAttached);
  });
  webContents.debugger.emit('message', {}, 'Target.attachedToTarget', {
    sessionId: id, targetInfo: { targetId: id, type, url: 'about:blank' },
  }, parent.id);
  return child;
}

function transportListeners(webContents) {
  return [
    webContents.debugger.listenerCount('message'),
    webContents.debugger.listenerCount('detach'),
    webContents.listenerCount('destroyed'),
  ];
}

test('discovery controls shared worker attachment and auto-attached sessions still detach', async () => {
  for (const discoverTargets of [undefined, false]) {
    const wc = createMockWebContents();
    const root = attach(wc);
    await root.setAutoAttach({ discoverTargets });
    const commands = wc.debugger.commands;
    assert.equal(commands.filter(c => c.method === 'Target.setDiscoverTargets').length, discoverTargets === false ? 0 : 1);
    wc.debugger.emit('message', {}, 'Target.targetCreated', { targetInfo: { targetId: 'shared', type: 'shared_worker' } });
    assert.equal(commands.filter(c => c.method === 'Target.attachToTarget').length, discoverTargets === false ? 0 : 1);
    const baseline = transportListeners(wc);
    const child = await attachTarget(wc, root, 'dedicated', 'worker');
    wc.debugger.emit('message', {}, 'Target.detachedFromTarget', { sessionId: child.id });
    assert.deepEqual(transportListeners(wc), baseline);
  }
});

test('nested attach reaches each ancestor once and releases descendants when only the parent detaches', async () => {
  const wc = createMockWebContents();
  const root = attach(wc);
  await root.setAutoAttach();
  const baseline = transportListeners(wc);
  const calls = [];
  root.on('session-attached', child => calls.push(['root', child.id]));
  const frame = await attachTarget(wc, root, 'frame', 'iframe');
  await frame.setAutoAttach();
  frame.on('session-attached', child => calls.push(['frame', child.id]));
  const worker = await attachTarget(wc, frame, 'worker', 'worker');
  assert.deepEqual(calls, [['root', 'frame'], ['frame', 'worker'], ['root', 'worker']]);

  const received = [];
  root.on('Runtime.executionContextsCleared', () => received.push('root'));
  worker.on('Runtime.executionContextsCleared', () => received.push('worker'));
  wc.debugger.emit('message', {}, 'Target.detachedFromTarget', { sessionId: frame.id });
  wc.debugger.emit('message', {}, 'Runtime.executionContextsCleared', {}, worker.id);
  wc.debugger.emit('message', {}, 'Runtime.executionContextsCleared', {});
  assert.deepEqual(received, ['root']);
  assert.deepEqual(transportListeners(wc), baseline);
});

test('an independently attached parent also notifies the main session and releases its listeners', async () => {
  const wc = createMockWebContents();
  const root = attach(wc);
  const baseline = transportListeners(wc);
  const independent = await Session.fromSessionId(wc, 'independent');
  await independent.setAutoAttach();
  const calls = [];
  root.on('session-attached', child => calls.push(child.id));
  const worker = await attachTarget(wc, independent, 'worker', 'worker');
  const reasons = [];
  worker.on('session-detached', (_, reason) => reasons.push(reason));
  wc.debugger.emit('message', {}, 'Target.targetDestroyed', { targetId: worker.target.id }, independent.id);
  wc.debugger.emit('message', {}, 'Target.detachedFromTarget', { sessionId: worker.id }, independent.id);
  assert.deepEqual(calls, ['worker']);
  assert.deepEqual(reasons, ['destroyed']);
  await independent.detach();
  assert.deepEqual(transportListeners(wc), baseline);
});

test('closing the debugger or WebContents releases active children without a per-target detach', async () => {
  for (const event of ['detach', 'destroyed']) {
    const wc = createMockWebContents();
    const root = attach(wc);
    await root.setAutoAttach();
    const baseline = transportListeners(wc);
    const child = await attachTarget(wc, root, 'child', 'worker');
    const detached = [];
    root.on('session-detached', (session, reason) => detached.push([session.id, reason]));
    if (event === 'detach') wc.debugger.emit('detach', {}, 'canceled_by_user');
    else wc.emit('destroyed');
    assert.deepEqual(detached, [[child.id, event === 'detach' ? 'web-contents detached' : 'web-contents destroyed']]);
    assert.deepEqual(transportListeners(wc), event === 'detach' ? baseline : [0, 0, 0]);
  }
});

test('ExecutionContext.evaluate converts CDP exception details into thrown objects', async () => {
  const webContents = createMockWebContents();
  const session = new Session(webContents);
  webContents.debugger.runtimeEvaluateResult = {
    exceptionDetails: {
      text: 'Evaluation failed',
    },
  };

  const context = new ExecutionContext(session);

  await assert.rejects(
    () => context.evaluate(() => {
      throw new Error('boom');
    }),
    { text: 'Evaluation failed' },
  );
});
