/**
 * Unit tests for RecordingService — the bridge between the XState recording
 * machine and Chrome APIs. Uses a stub ChromeAPI to verify the service:
 *  - routes incoming messages to the right handler
 *  - runs the expected Chrome-side effects for startRecording / stopRecording
 *  - validates UUIDs in handleOffscreenData / handleRecorderData
 *  - is resettable between tests via __resetRecordingServiceForTests
 */

import { jest } from '@jest/globals';
import indexedDB from 'fake-indexeddb';
import { setImmediate as realSetImmediate } from 'node:timers';
import { readSessionOwner, updateSessionOwner } from '../../src/lib/session-metadata.ts';

const VALID_UUID = '550e8400-e29b-41d4-a716-446655440000';

// Mock checkStorageQuota so the service doesn't try to read real IndexedDB.
jest.unstable_mockModule('../../src/lib/storage-utils.js', () => ({
  checkStorageQuota: jest.fn(async () => ({ ok: true })),
}));

let createRecordingService;
let __resetRecordingServiceForTests;
let storageUtils;

beforeAll(async () => {
  global.indexedDB = indexedDB;
  storageUtils = await import('../../src/lib/storage-utils.js');
  const mod = await import('../../src/services/recordingService.ts');
  createRecordingService = mod.createRecordingService;
  __resetRecordingServiceForTests = mod.__resetRecordingServiceForTests;
});

function makeStubChrome(overrides = {}) {
  return {
    storage: {
      get: jest.fn(async () => ({})),
      set: jest.fn(async () => undefined),
      remove: jest.fn(async () => undefined),
    },
    tabs: {
      query: jest.fn(async () => [{ id: 42, windowId: 1 }]),
      create: jest.fn(async () => ({ id: 99 })),
      remove: jest.fn(async () => undefined),
      update: jest.fn(async () => undefined),
      get: jest.fn(async () => ({ windowId: 1 })),
      sendMessage: jest.fn(async () => undefined),
    },
    scripting: {
      executeScript: jest.fn(async () => undefined),
    },
    offscreen: {
      createDocument: jest.fn(async () => undefined),
      closeDocument: jest.fn(async () => undefined),
      hasDocument: jest.fn(async () => false),
    },
    action: {
      setBadgeBackgroundColor: jest.fn(async () => undefined),
      setBadgeText: jest.fn(async () => undefined),
    },
    runtime: {
      getURL: jest.fn((path) => `chrome-extension://test/${path}`),
      sendMessage: jest.fn(async () => undefined),
      id: 'test-extension-id',
    },
    windows: {
      update: jest.fn(async () => undefined),
    },
    alarms: {
      create: jest.fn(),
      clear: jest.fn(async () => true),
    },
    ...overrides,
  };
}

// RecordingService's onStateChange side effects (badge, session snapshot
// persist/clear) run off a fire-and-forget promise queue chained from the
// XState subscription — callers like handleRecoveryDiscard don't await it.
// Use this to let queued side effects settle before asserting on them.
async function flushMicrotasks(times = 20) {
  for (let i = 0; i < times; i++) {
    await Promise.resolve();
  }
  // The coordination store uses fake-indexeddb, whose transaction callbacks
  // run on a task queue rather than a promise microtask. Let one task run so
  // startup assertions observe the same point as the browser implementation.
  for (let i = 0; i < 50; i++) {
    await new Promise((resolve) => realSetImmediate(resolve));
  }
}

function acknowledgeOffscreen(svc) {
  return svc.handleOffscreenStarted(svc.getState().recordingId);
}

function acknowledgeRecorder(svc) {
  return svc.handleRecorderStarted(svc.getState().recordingId);
}

// A chrome stub whose storage.local actually retains written values, so a
// "service-worker restart" (fresh service over the same chrome) can read back
// the session snapshot a previous instance persisted.
function makeStorageBackedChrome(overrides = {}) {
  const store = {};
  const chrome = makeStubChrome({
    storage: {
      get: jest.fn(async (key) => {
        if (key == null) return { ...store };
        if (Array.isArray(key)) {
          return Object.fromEntries(key.map((name) => [name, store[name]]));
        }
        return { [key]: store[key] };
      }),
      set: jest.fn(async (data) => Object.assign(store, data)),
      remove: jest.fn(async (key) => {
        for (const name of Array.isArray(key) ? key : [key]) delete store[name];
      }),
    },
    ...overrides,
  });
  return { chrome, store };
}

function snapshotFor(store, recordingId) {
  return store[`sessionSnapshot:${recordingId}`] ?? store.sessionSnapshot;
}

// Simulate the SW being terminated + restarted mid-recording: a brand-new
// RecordingService over the same chrome stub, whose machine starts fresh in
// `idle` with no in-memory knowledge of the live capture.
function simulateServiceWorkerRestart(chrome) {
  __resetRecordingServiceForTests();
  return createRecordingService(chrome);
}

async function clearSessionMetadataDatabase() {
  await new Promise((resolve) => {
    const request = indexedDB.deleteDatabase('CaptureCastSessionMetadata');
    request.onsuccess = resolve;
    request.onerror = resolve;
    // Wait for existing per-operation connections to close rather than
    // allowing the next test to reopen the old owner record after a blocked
    // delete request.
  });
}

async function abortNextSessionMetadataWrite() {
  const request = indexedDB.open('CaptureCastSessionMetadata', 1);
  const database = await new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  const prototype = Object.getPrototypeOf(database);
  const originalTransaction = prototype.transaction;
  prototype.transaction = function (...args) {
    const transaction = originalTransaction.apply(this, args);
    if (args[1] === 'readwrite') {
      prototype.transaction = originalTransaction;
      void Promise.resolve().then(() => transaction.abort());
    }
    return transaction;
  };
  database.close();
  return () => {
    prototype.transaction = originalTransaction;
  };
}

beforeEach(async () => {
  await clearSessionMetadataDatabase();
  __resetRecordingServiceForTests();
  storageUtils.checkStorageQuota.mockClear();
  storageUtils.checkStorageQuota.mockResolvedValue({ ok: true });
  jest.useFakeTimers();
});

afterEach(() => {
  jest.useRealTimers();
});

it.each([false, true])('reports a rejected stop response (mic: %s)', async (mic) => {
  const chrome = makeStubChrome();
  const svc = createRecordingService(chrome);
  await svc.startRecording('tab', mic, false);
  if (mic) acknowledgeRecorder(svc);
  else acknowledgeOffscreen(svc);
  const channel = mic ? chrome.tabs : chrome.runtime;
  channel.sendMessage.mockResolvedValue({ ok: false, error: 'Stop failed' });
  expect(await svc.stopRecording()).toEqual({ ok: false, error: 'Stop failed' });
  expect(svc.getState().status).toBe('recoverable');
});

describe('createRecordingService factory', () => {
  it('returns the same singleton instance on repeated calls', () => {
    const chrome = makeStubChrome();
    const a = createRecordingService(chrome);
    const b = createRecordingService(chrome);
    expect(a).toBe(b);
  });

  it('__resetRecordingServiceForTests releases the singleton', () => {
    const chrome = makeStubChrome();
    const a = createRecordingService(chrome);
    __resetRecordingServiceForTests();
    const b = createRecordingService(chrome);
    expect(a).not.toBe(b);
  });
});

describe('startRecording', () => {
  it('checks storage quota, queries the active tab, and starts the machine', async () => {
    const chrome = makeStubChrome();
    const svc = createRecordingService(chrome);

    const result = await svc.startRecording('tab', false, false);

    expect(result.ok).toBe(true);
    expect(storageUtils.checkStorageQuota).toHaveBeenCalledTimes(1);
    expect(chrome.tabs.query).toHaveBeenCalledWith({ active: true, currentWindow: true });
    expect(svc.getState().status).toBe('starting');
    expect(svc.getState().options.mode).toBe('tab');
    expect(chrome.offscreen.createDocument).toHaveBeenCalledWith({
      url: 'chrome-extension://test/offscreen.html',
      reasons: ['USER_MEDIA', 'BLOBS'],
      justification: 'Record a screen capture stream using MediaRecorder in an offscreen document.',
    });
    expect(chrome.runtime.sendMessage).toHaveBeenCalledWith({
      type: 'OFFSCREEN_START',
      mode: 'tab',
      includeAudio: false,
      bestQuality: false,
      recordingId: expect.stringMatching(/^[0-9a-f-]{36}$/i),
      targetTabId: 42,
    });
  });

  it('uses the recorder page when the browser does not support offscreen documents', async () => {
    const chrome = makeStubChrome({ capabilities: { offscreen: false } });
    const svc = createRecordingService(chrome);

    const result = await svc.startRecording('screen', false, false);

    expect(result.ok).toBe(true);
    expect(svc.getState().strategy).toBe('page');
    expect(svc.getState().options.includeMic).toBe(false);
    expect(chrome.offscreen.createDocument).not.toHaveBeenCalled();
    expect(chrome.tabs.create).toHaveBeenCalledWith({
      url: expect.stringMatching(
        /^chrome-extension:\/\/test\/recorder\.html\?id=[0-9a-f-]{36}&mode=screen&mic=0&sys=0&best=0$/i
      ),
      active: true,
    });
  });

  it('forwards best quality to the offscreen recorder and machine state', async () => {
    const chrome = makeStubChrome();
    const svc = createRecordingService(chrome);

    const result = await svc.startRecording('tab', false, false, true);

    expect(result.ok).toBe(true);
    expect(svc.getState().options.bestQuality).toBe(true);
    expect(chrome.runtime.sendMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'OFFSCREEN_START',
        bestQuality: true,
      })
    );
  });

  it('refuses to start when storage quota is exhausted', async () => {
    const chrome = makeStubChrome();
    storageUtils.checkStorageQuota.mockResolvedValueOnce({
      ok: false,
      error: 'storage-quota-exceeded',
    });
    const svc = createRecordingService(chrome);

    const result = await svc.startRecording('tab', false, false);

    expect(result.ok).toBe(false);
    expect(result.error).toBe('storage-quota-exceeded');
    expect(svc.getState().status).toBe('idle');
  });

  it('eventually fires CONFIRMATION_TIMEOUT and moves to recording', async () => {
    const chrome = makeStubChrome();
    const svc = createRecordingService(chrome);

    await svc.startRecording('tab', false, false);
    expect(svc.getState().status).toBe('starting');

    // Fast-forward past the confirmation timeout (5000ms). Don't use
    // runAllTimers() — the service also schedules a recurring checkpoint
    // interval, which would loop forever.
    jest.advanceTimersByTime(5000);
    expect(svc.getState().status).toBe('recording');
  });

  it('opens the recorder tab for page strategy when microphone is enabled', async () => {
    const chrome = makeStubChrome();
    const svc = createRecordingService(chrome);

    const result = await svc.startRecording('screen', true, true);

    expect(result.ok).toBe(true);
    expect(chrome.offscreen.createDocument).not.toHaveBeenCalled();
    expect(chrome.tabs.create).toHaveBeenCalledWith({
      url: expect.stringMatching(
        /^chrome-extension:\/\/test\/recorder\.html\?id=[0-9a-f-]{36}&mode=screen&mic=1&sys=1&best=0$/i
      ),
      active: true,
    });
    expect(svc.getState().status).toBe('starting');
  });

  it('fails page startup when the newly created recorder tab already closed', async () => {
    const chrome = makeStubChrome();
    chrome.tabs.get.mockRejectedValueOnce(new Error('No tab with id: 99'));
    const svc = createRecordingService(chrome);

    const result = await svc.startRecording('screen', true, true);

    expect(result.ok).toBe(false);
    expect(result.error).toMatch(/No tab with id/);
    expect(svc.getState().status).toBe('idle');
    expect(svc.recorderTabId).toBeNull();
  });

  it('rejects duplicate START while a recording is active', async () => {
    const chrome = makeStubChrome();
    const svc = createRecordingService(chrome);
    await svc.startRecording('tab', false, false);
    acknowledgeOffscreen(svc);
    const recordingId = svc.getState().recordingId;

    const result = await svc.startRecording('tab', false, false);

    expect(result.ok).toBe(false);
    expect(result.error).toMatch(/recording/);
    expect(svc.getState().recordingId).toBe(recordingId);
    expect(chrome.runtime.sendMessage).toHaveBeenCalledTimes(1);
  });

  it('serializes concurrent START requests before their first await', async () => {
    const chrome = makeStubChrome();
    const svc = createRecordingService(chrome);

    const [first, second] = await Promise.all([
      svc.startRecording('tab', false, false),
      svc.startRecording('tab', false, false),
    ]);
    const offscreenStarts = chrome.runtime.sendMessage.mock.calls.filter(
      ([message]) => message.type === 'OFFSCREEN_START'
    );

    expect(first.ok).toBe(true);
    expect(second).toEqual({
      ok: false,
      error: 'Cannot start: initialization already in progress',
    });
    expect(offscreenStarts).toHaveLength(1);
  });

  it('blocks replacement START until a cancelled initialization settles', async () => {
    const chrome = makeStubChrome();
    let resolveTabCreation;
    const tabCreation = new Promise((resolve) => {
      resolveTabCreation = resolve;
    });
    chrome.tabs.create.mockImplementationOnce(() => tabCreation);
    const svc = createRecordingService(chrome);

    const firstStart = svc.startRecording('tab', true, false);
    await flushMicrotasks();
    await svc.stopRecording();
    const overlappingStart = await svc.startRecording('tab', false, false);

    expect(overlappingStart).toEqual({
      ok: false,
      error: 'Cannot start: initialization already in progress',
    });

    resolveTabCreation({ id: 99 });
    await expect(firstStart).resolves.toEqual({
      ok: false,
      error: 'Recording start was cancelled during initialization',
    });

    const replacementStart = await svc.startRecording('tab', false, false);
    expect(replacementStart.ok).toBe(true);
  });

  it('cancels an offscreen start whose picker acknowledgement is still pending', async () => {
    const chrome = makeStubChrome();
    let releaseStart;
    let firstStartMessage = true;
    const pendingStart = new Promise((resolve) => {
      releaseStart = resolve;
    });
    chrome.offscreen.hasDocument.mockResolvedValue(true);
    chrome.runtime.sendMessage.mockImplementation(async (message) => {
      if (message.type === 'OFFSCREEN_START' && firstStartMessage) {
        firstStartMessage = false;
        return pendingStart;
      }
      return undefined;
    });
    const svc = createRecordingService(chrome);

    const firstStart = svc.startRecording('tab', false, false);
    await flushMicrotasks();
    expect(chrome.runtime.sendMessage).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'OFFSCREEN_START' })
    );

    const stopResult = await svc.stopRecording();

    expect(stopResult).toEqual({ ok: true });
    expect(svc.getState().status).toBe('idle');
    expect(chrome.runtime.sendMessage).toHaveBeenCalledWith({ type: 'OFFSCREEN_STOP' });
    expect(chrome.offscreen.closeDocument).toHaveBeenCalled();

    releaseStart();
    await expect(firstStart).resolves.toEqual({
      ok: false,
      error: 'Recording start was cancelled during initialization',
    });

    const retry = await svc.startRecording('tab', false, false);
    expect(retry.ok).toBe(true);
  });

  it('removes a page recorder tab when cancellation races its first lookup', async () => {
    const chrome = makeStubChrome();
    let releaseTabLookup;
    const pendingTabLookup = new Promise((resolve) => {
      releaseTabLookup = resolve;
    });
    chrome.tabs.get.mockImplementationOnce(() => pendingTabLookup);
    const svc = createRecordingService(chrome);

    const firstStart = svc.startRecording('tab', true, false);
    await flushMicrotasks();
    expect(chrome.tabs.create).toHaveBeenCalled();
    expect(chrome.tabs.get).toHaveBeenCalledWith(99);

    const stopResult = await svc.stopRecording();

    expect(stopResult).toEqual({ ok: true });
    expect(svc.getState().status).toBe('idle');
    expect(chrome.tabs.sendMessage).toHaveBeenCalledWith(99, { type: 'RECORDER_STOP' });
    expect(chrome.tabs.remove).toHaveBeenCalledWith(99);

    releaseTabLookup({ windowId: 1 });
    await expect(firstStart).resolves.toEqual({
      ok: false,
      error: 'Recording start was cancelled during initialization',
    });
  });

  it.each([
    ['offscreen', 'OFFSCREEN_STARTED'],
    ['page', 'RECORDER_STARTED'],
  ])(
    'does not reclaim a cancelled %s startup from a late same-worker acknowledgement',
    async (strategy, acknowledgementType) => {
      const { chrome, store } = makeStorageBackedChrome({
        capabilities: { offscreen: strategy === 'offscreen' },
        offscreen: {
          ...makeStubChrome().offscreen,
          hasDocument: jest.fn(async () => strategy === 'offscreen'),
        },
      });

      let releaseStartup;
      if (strategy === 'offscreen') {
        const pendingStart = new Promise((resolve) => {
          releaseStartup = resolve;
        });
        chrome.runtime.sendMessage.mockImplementation(async (message) => {
          if (message.type === 'OFFSCREEN_START') return pendingStart;
          return undefined;
        });
      } else {
        const pendingTabLookup = new Promise((resolve) => {
          releaseStartup = resolve;
        });
        chrome.tabs.get.mockImplementationOnce(() => pendingTabLookup);
      }

      const svc = createRecordingService(chrome);
      const firstStart = svc.startRecording('tab', false, false);
      await flushMicrotasks(100);

      const recordingId = svc.getState().recordingId;
      expect(svc.getState().status).toBe('starting');
      expect(snapshotFor(store, recordingId)).toEqual(
        expect.objectContaining({ recordingId, status: 'starting' })
      );

      let releaseRemoval;
      const pendingRemoval = new Promise((resolve) => {
        releaseRemoval = resolve;
      });
      chrome.storage.remove.mockImplementationOnce(async (key) => {
        await pendingRemoval;
        delete store[key];
      });

      const stop = svc.stopRecording();
      await flushMicrotasks(100);

      expect(svc.getState().status).toBe('idle');
      expect(chrome.storage.remove).toHaveBeenCalledWith(`sessionSnapshot:${recordingId}`);
      expect(snapshotFor(store, recordingId)).toEqual(expect.objectContaining({ recordingId }));

      const lateAcknowledgement = await svc.handleMessage(
        { type: acknowledgementType, recordingId },
        { id: chrome.runtime.id }
      );

      expect(lateAcknowledgement).toEqual({
        ok: false,
        error: `Stale ${acknowledgementType} acknowledgment`,
      });
      expect(svc.getState().status).toBe('idle');
      expect(svc.getState().recordingId).toBeNull();

      releaseRemoval();
      releaseStartup();
      await expect(stop).resolves.toEqual({ ok: true });
      await expect(firstStart).resolves.toEqual({
        ok: false,
        error: 'Recording start was cancelled during initialization',
      });
    }
  );

  it.each([
    ['offscreen', 'OFFSCREEN_STARTED'],
    ['page', 'RECORDER_STARTED'],
  ])(
    'persists a cancelled %s startup as terminal before a worker restart can reclaim it',
    async (strategy, acknowledgementType) => {
      const { chrome, store } = makeStorageBackedChrome({
        capabilities: { offscreen: strategy === 'offscreen' },
        offscreen: {
          ...makeStubChrome().offscreen,
          hasDocument: jest.fn(async () => strategy === 'offscreen'),
        },
      });

      let releaseStartup;
      if (strategy === 'offscreen') {
        const pendingStart = new Promise((resolve) => {
          releaseStartup = resolve;
        });
        chrome.runtime.sendMessage.mockImplementation(async (message) => {
          if (message.type === 'OFFSCREEN_START') return pendingStart;
          return undefined;
        });
      } else {
        const pendingTabLookup = new Promise((resolve) => {
          releaseStartup = resolve;
        });
        chrome.tabs.get.mockImplementationOnce(() => pendingTabLookup);
      }

      const svc = createRecordingService(chrome);
      const firstStart = svc.startRecording('tab', false, false);
      await flushMicrotasks(100);

      const recordingId = svc.getState().recordingId;
      expect(svc.getState().status).toBe('starting');
      expect(snapshotFor(store, recordingId)).toEqual(
        expect.objectContaining({ recordingId, status: 'starting' })
      );

      let releaseRemoval;
      const pendingRemoval = new Promise((resolve) => {
        releaseRemoval = resolve;
      });
      chrome.storage.remove.mockImplementationOnce(async (key) => {
        await pendingRemoval;
        delete store[key];
      });

      const stop = svc.stopRecording();
      await flushMicrotasks(100);

      expect(svc.getState().status).toBe('idle');
      expect(chrome.storage.remove).toHaveBeenCalledWith(`sessionSnapshot:${recordingId}`);
      expect(snapshotFor(store, recordingId)).toEqual(
        expect.objectContaining({ recordingId, status: 'starting' })
      );

      const recorderTabRemovalsBeforeRestart = chrome.tabs.remove.mock.calls.length;
      const offscreenClosuresBeforeRestart = chrome.offscreen.closeDocument.mock.calls.length;

      const restarted = simulateServiceWorkerRestart(chrome);
      const lateAcknowledgement = await restarted.handleMessage(
        { type: acknowledgementType, recordingId },
        { id: chrome.runtime.id }
      );

      expect(lateAcknowledgement).toEqual({
        ok: false,
        error: `Stale ${acknowledgementType} acknowledgment`,
      });
      expect(restarted.getState().status).toBe('idle');
      expect(restarted.getState().recordingId).toBeNull();
      if (strategy === 'page') {
        expect(chrome.tabs.remove.mock.calls.length).toBeGreaterThan(
          recorderTabRemovalsBeforeRestart
        );
        expect(chrome.tabs.remove).toHaveBeenCalledWith(99);
      } else {
        expect(chrome.offscreen.closeDocument.mock.calls.length).toBe(
          offscreenClosuresBeforeRestart + 1
        );
      }
      await expect(restarted.handleHeartbeat(recordingId)).resolves.toEqual({
        ok: false,
        error: 'Heartbeat for unknown session',
      });
      expect(restarted.getState().status).toBe('idle');
      expect(restarted.getState().recordingId).toBeNull();

      releaseRemoval();
      releaseStartup();
      await expect(stop).resolves.toEqual({ ok: true });
      await expect(firstStart).resolves.toEqual({
        ok: false,
        error: 'Recording start was cancelled during initialization',
      });
    }
  );

  it.each([
    ['offscreen', 'OFFSCREEN_STARTED'],
    ['page', 'RECORDER_STARTED'],
  ])(
    'durably retires a %s startup while a live snapshot write is delayed',
    async (strategy, acknowledgementType) => {
      const { chrome, store } = makeStorageBackedChrome({
        capabilities: { offscreen: strategy === 'offscreen' },
        offscreen: {
          ...makeStubChrome().offscreen,
          hasDocument: jest.fn(async () => strategy === 'offscreen'),
        },
      });

      let startingWrites = 0;
      let releaseStartingWrite;
      const pendingStartingWrite = new Promise((resolve) => {
        releaseStartingWrite = resolve;
      });
      chrome.storage.set.mockImplementation(async (data) => {
        const snapshot = Object.entries(data).find(
          ([key, value]) => key.startsWith('sessionSnapshot:') && value?.status === 'starting'
        )?.[1];
        if (snapshot?.status === 'starting') {
          startingWrites += 1;
          if (startingWrites === 2) await pendingStartingWrite;
        }
        Object.assign(store, data);
      });

      const svc = createRecordingService(chrome);
      const firstStart = svc.startRecording('tab', false, false);
      await expect(firstStart).resolves.toEqual(expect.objectContaining({ ok: true }));
      await flushMicrotasks(100);

      const recordingId = svc.getState().recordingId;
      expect(startingWrites).toBeGreaterThanOrEqual(2);
      expect(svc.getState().status).toBe('starting');
      expect(snapshotFor(store, recordingId)).toEqual(
        expect.objectContaining({ recordingId, status: 'starting' })
      );

      const stop = svc.stopRecording();
      await flushMicrotasks(100);

      expect(svc.getState().status).toBe('idle');
      expect(snapshotFor(store, recordingId)).toEqual(
        expect.objectContaining({ recordingId, status: 'starting' })
      );
      expect(store[`sessionRetirement:${recordingId}`]).toEqual(
        expect.objectContaining({ recordingId, strategy })
      );

      const recorderTabRemovalsBeforeRestart = chrome.tabs.remove.mock.calls.length;
      const offscreenClosuresBeforeRestart = chrome.offscreen.closeDocument.mock.calls.length;
      const restarted = simulateServiceWorkerRestart(chrome);

      const lateAcknowledgement = await restarted.handleMessage(
        { type: acknowledgementType, recordingId },
        { id: chrome.runtime.id }
      );
      expect(lateAcknowledgement).toEqual({
        ok: false,
        error: `Stale ${acknowledgementType} acknowledgment`,
      });
      expect(restarted.getState().status).toBe('idle');
      expect(restarted.getState().recordingId).toBeNull();
      if (strategy === 'page') {
        expect(chrome.tabs.remove.mock.calls.length).toBeGreaterThan(
          recorderTabRemovalsBeforeRestart
        );
        expect(chrome.tabs.remove).toHaveBeenCalledWith(99);
      } else {
        expect(chrome.offscreen.closeDocument.mock.calls.length).toBe(
          offscreenClosuresBeforeRestart + 1
        );
      }

      await expect(restarted.handleHeartbeat(recordingId)).resolves.toEqual({
        ok: false,
        error: 'Heartbeat for unknown session',
      });
      expect(restarted.getState().status).toBe('idle');
      expect(restarted.getState().recordingId).toBeNull();

      releaseStartingWrite();
      await expect(stop).resolves.toEqual({ ok: true });
      await expect(firstStart).resolves.toEqual(expect.objectContaining({ ok: true }));
    }
  );

  it('leaves an acknowledged page recording to the normal STOP flow', async () => {
    const chrome = makeStubChrome();
    let releaseTabLookup;
    const pendingTabLookup = new Promise((resolve) => {
      releaseTabLookup = resolve;
    });
    chrome.tabs.get.mockImplementationOnce(() => pendingTabLookup);
    const svc = createRecordingService(chrome);

    const firstStart = svc.startRecording('tab', true, false);
    await flushMicrotasks();
    acknowledgeRecorder(svc);
    expect(svc.getState().status).toBe('recording');

    const stopResult = await svc.stopRecording();
    expect(stopResult).toEqual({ ok: true });
    expect(svc.getState().status).toBe('stopping');
    expect(chrome.tabs.sendMessage).toHaveBeenCalledWith(99, { type: 'RECORDER_STOP' });
    expect(chrome.tabs.remove).not.toHaveBeenCalledWith(99);

    releaseTabLookup({ windowId: 1 });
    await expect(firstStart).resolves.toEqual({
      ok: false,
      error: 'Recording start was cancelled during initialization',
    });
    expect(chrome.tabs.remove).not.toHaveBeenCalledWith(99);
  });

  it('serializes retries while failed startup cleanup is pending', async () => {
    const chrome = makeStubChrome();
    const svc = createRecordingService(chrome);
    await svc.startRecording('tab', false, false);
    acknowledgeOffscreen(svc);
    await svc.handleOffscreenError('Permission denied', 'PERMISSION_DENIED');
    expect(svc.getState().status).toBe('failed');

    let releaseCleanup;
    const pendingCleanup = new Promise((resolve) => {
      releaseCleanup = resolve;
    });
    chrome.offscreen.hasDocument.mockImplementationOnce(() => pendingCleanup);

    const firstRetry = svc.startRecording('tab', false, false);
    await flushMicrotasks();
    const secondRetry = await svc.startRecording('tab', false, false);

    expect(secondRetry).toEqual({
      ok: false,
      error: 'Cannot start: initialization already in progress',
    });

    releaseCleanup(false);
    await expect(firstRetry).resolves.toEqual(expect.objectContaining({ ok: true }));
  });

  it('ignores a stale acknowledgment without cancelling the current start timeout', async () => {
    const chrome = makeStubChrome();
    const svc = createRecordingService(chrome);
    await svc.startRecording('tab', false, false);
    const staleRecordingId = svc.getState().recordingId;
    await svc.stopRecording();

    await svc.startRecording('tab', true, false);
    const currentRecordingId = svc.getState().recordingId;
    const accepted = svc.handleOffscreenStarted(staleRecordingId);

    expect(accepted).toBe(false);
    expect(currentRecordingId).not.toBe(staleRecordingId);
    expect(svc.getState().status).toBe('starting');
    jest.advanceTimersByTime(5000);
    expect(svc.getState().status).toBe('recording');
  });
});

describe('stopRecording', () => {
  it('rejects when state is idle', async () => {
    const chrome = makeStubChrome();
    const svc = createRecordingService(chrome);
    const result = await svc.stopRecording();
    expect(result.ok).toBe(false);
    expect(result.error).toMatch(/idle/);
  });

  it('accepts STOP from starting and returns to idle', async () => {
    const chrome = makeStubChrome();
    const svc = createRecordingService(chrome);
    await svc.startRecording('tab', false, false);
    expect(svc.getState().status).toBe('starting');

    const result = await svc.stopRecording();

    expect(result.ok).toBe(true);
    expect(svc.getState().status).toBe('idle');
  });

  it('accepts STOP from recording and transitions to stopping', async () => {
    const chrome = makeStubChrome();
    const svc = createRecordingService(chrome);
    await svc.startRecording('tab', false, false);
    acknowledgeOffscreen(svc);
    expect(svc.getState().status).toBe('recording');

    const result = await svc.stopRecording();

    expect(result.ok).toBe(true);
    expect(svc.getState().status).toBe('stopping');
    // Offscreen strategy → outbound OFFSCREEN_STOP message
    expect(chrome.runtime.sendMessage).toHaveBeenCalledWith({ type: 'OFFSCREEN_STOP' });
  });

  it('is idempotent when called again during stopping', async () => {
    const chrome = makeStubChrome();
    const svc = createRecordingService(chrome);
    await svc.startRecording('tab', false, false);
    acknowledgeOffscreen(svc);
    await svc.stopRecording();
    expect(svc.getState().status).toBe('stopping');

    const result = await svc.stopRecording();
    expect(result.ok).toBe(true);
    expect(svc.getState().status).toBe('stopping');
  });

  it('uses RECORDER_STOP for the page strategy (mic enabled)', async () => {
    const chrome = makeStubChrome();
    const svc = createRecordingService(chrome);
    await svc.startRecording('tab', true /* mic */, false);
    acknowledgeRecorder(svc);
    expect(svc.getState().status).toBe('recording');

    await svc.stopRecording();
    expect(chrome.tabs.sendMessage).toHaveBeenCalledWith(99, { type: 'RECORDER_STOP' });
  });

  it('moves to recoverable when the stop control message fails', async () => {
    const chrome = makeStubChrome({
      runtime: {
        getURL: jest.fn((path) => `chrome-extension://test/${path}`),
        sendMessage: jest.fn(async (message) => {
          if (message.type === 'OFFSCREEN_STOP') throw new Error('Receiving end does not exist');
          return undefined;
        }),
        id: 'test-extension-id',
      },
    });
    const svc = createRecordingService(chrome);
    await svc.startRecording('tab', false, false);
    acknowledgeOffscreen(svc);

    const result = await svc.stopRecording();

    expect(result.ok).toBe(false);
    expect(result.error).toMatch(/Receiving end/);
    expect(svc.getState().status).toBe('recoverable');
    expect(svc.getState().recording).toBe(false);
  });
});

describe('handleOffscreenData / handleRecorderData', () => {
  async function arriveAtStopping(chrome, svc, withMic = false) {
    await svc.startRecording('tab', withMic, false);
    if (withMic) acknowledgeRecorder(svc);
    else acknowledgeOffscreen(svc);
    const recordingId = svc.getState().recordingId;
    await svc.stopRecording();
    return recordingId;
  }

  it('rejects invalid UUIDs without state change', async () => {
    const chrome = makeStubChrome();
    const svc = createRecordingService(chrome);
    await arriveAtStopping(chrome, svc);

    await svc.handleOffscreenData('not-a-uuid', 'video/webm');
    expect(svc.getState().status).toBe('stopping'); // unchanged
    expect(chrome.tabs.create).not.toHaveBeenCalled(); // no preview opened
  });

  it('transitions stopping → saved and opens the preview tab on valid UUID', async () => {
    const chrome = makeStubChrome();
    const svc = createRecordingService(chrome);
    const recordingId = await arriveAtStopping(chrome, svc);

    await svc.handleOffscreenData(recordingId, 'video/webm');
    expect(svc.getState().status).toBe('saved');
    expect(chrome.tabs.create).toHaveBeenCalledWith({
      url: `chrome-extension://test/preview.html?id=${encodeURIComponent(recordingId)}`,
    });
  });

  it('accepts final data that arrives while start confirmation is still pending', async () => {
    const chrome = makeStubChrome();
    const svc = createRecordingService(chrome);
    await svc.startRecording('tab', false, false);
    const recordingId = svc.getState().recordingId;

    await svc.handleOffscreenData(recordingId, 'video/webm');

    expect(svc.getState().status).toBe('saved');
    expect(svc.getState().recording).toBe(false);
    expect(chrome.tabs.create).toHaveBeenCalledWith({
      url: `chrome-extension://test/preview.html?id=${encodeURIComponent(recordingId)}`,
    });
  });

  it('handleRecorderData mirrors the offscreen flow for the page strategy', async () => {
    const chrome = makeStubChrome();
    const svc = createRecordingService(chrome);
    const recordingId = await arriveAtStopping(chrome, svc, true /* mic */);

    await svc.handleRecorderData(recordingId, 'video/webm');
    expect(svc.getState().status).toBe('saved');
    expect(chrome.tabs.create).toHaveBeenCalledWith({
      url: `chrome-extension://test/preview.html?id=${encodeURIComponent(recordingId)}`,
    });
  });

  it('ignores data messages for a different recording id', async () => {
    const chrome = makeStubChrome();
    const svc = createRecordingService(chrome);
    await arriveAtStopping(chrome, svc);
    const removeCallsBefore = chrome.storage.remove.mock.calls.length;

    await svc.handleOffscreenData(VALID_UUID, 'video/webm');

    expect(svc.getState().status).toBe('stopping');
    expect(chrome.tabs.create).not.toHaveBeenCalled();
    expect(chrome.storage.remove).toHaveBeenCalledTimes(removeCallsBefore);
  });

  it('accepts late matching data after save timeout moves to recoverable', async () => {
    const chrome = makeStubChrome();
    const svc = createRecordingService(chrome);
    const recordingId = await arriveAtStopping(chrome, svc);
    jest.advanceTimersByTime(60000);
    expect(svc.getState().status).toBe('recoverable');

    await svc.handleOffscreenData(recordingId, 'video/webm');

    expect(svc.getState().status).toBe('saved');
    expect(chrome.tabs.create).toHaveBeenCalledWith({
      url: `chrome-extension://test/preview.html?id=${encodeURIComponent(recordingId)}`,
    });
  });

  it.each([
    ['offscreen', 'page'],
    ['page', 'offscreen'],
  ])(
    'keeps a newer %s session alive when an older %s data handler resumes after preview creation',
    async (newStrategy, oldStrategy) => {
      const { chrome, store } = makeStorageBackedChrome({
        capabilities: { offscreen: oldStrategy === 'offscreen' },
        offscreen: {
          ...makeStubChrome().offscreen,
          hasDocument: jest.fn(async () => oldStrategy === 'offscreen'),
        },
      });

      let nextRecorderTabId = 98;
      let releasePreview;
      const pendingPreview = new Promise((resolve) => {
        releasePreview = resolve;
      });
      chrome.tabs.create.mockImplementation(async ({ url }) => {
        if (url.includes('/preview.html')) return pendingPreview;
        return { id: ++nextRecorderTabId };
      });

      const svc = createRecordingService(chrome);
      const setStrategy = (strategy) => {
        chrome.capabilities.offscreen = strategy === 'offscreen';
        chrome.offscreen.hasDocument.mockImplementation(async () => strategy === 'offscreen');
      };
      const acknowledge = (strategy) =>
        strategy === 'offscreen' ? acknowledgeOffscreen(svc) : acknowledgeRecorder(svc);
      const handleData = (strategy, recordingId) =>
        strategy === 'offscreen'
          ? svc.handleOffscreenData(recordingId, 'video/webm')
          : svc.handleRecorderData(recordingId, 'video/webm');

      await svc.startRecording('tab', false, false);
      acknowledge(oldStrategy);
      const oldRecordingId = svc.getState().recordingId;
      await flushMicrotasks(100);

      const oldData = handleData(oldStrategy, oldRecordingId);
      await flushMicrotasks(100);
      expect(svc.getState().status).toBe('saved');
      expect(chrome.tabs.create).toHaveBeenCalledWith({
        url: `chrome-extension://test/preview.html?id=${encodeURIComponent(oldRecordingId)}`,
      });

      jest.advanceTimersByTime(1000);
      await flushMicrotasks(100);
      expect(svc.getState().status).toBe('idle');

      setStrategy(newStrategy);
      await expect(svc.startRecording('tab', false, false)).resolves.toEqual(
        expect.objectContaining({ ok: true })
      );
      acknowledge(newStrategy);
      const newRecordingId = svc.getState().recordingId;
      expect(newRecordingId).not.toBe(oldRecordingId);
      await flushMicrotasks(100);
      expect(snapshotFor(store, newRecordingId)).toEqual(
        expect.objectContaining({ recordingId: newRecordingId })
      );

      const recorderRemovalsBeforeOldPreviewResolves = chrome.tabs.remove.mock.calls.length;
      const offscreenClosuresBeforeOldPreviewResolves =
        chrome.offscreen.closeDocument.mock.calls.length;

      releasePreview({ id: 500 });
      await oldData;
      await flushMicrotasks(100);

      expect(svc.getState().status).toBe('recording');
      expect(svc.getState().recordingId).toBe(newRecordingId);
      expect(chrome.tabs.remove.mock.calls.length).toBe(recorderRemovalsBeforeOldPreviewResolves);
      expect(chrome.offscreen.closeDocument.mock.calls.length).toBe(
        offscreenClosuresBeforeOldPreviewResolves
      );
      expect(snapshotFor(store, newRecordingId)).toEqual(
        expect.objectContaining({ recordingId: newRecordingId })
      );
    }
  );
});

describe('handleMessage routing', () => {
  it('routes START messages through startRecording', async () => {
    const chrome = makeStubChrome();
    const svc = createRecordingService(chrome);

    const result = await svc.handleMessage(
      { type: 'START', mode: 'tab', mic: false, systemAudio: false },
      { id: chrome.runtime.id }
    );

    expect(result).toEqual(expect.objectContaining({ ok: true }));
    expect(svc.getState().status).toBe('starting');
  });

  it('routes GET_STATE and returns the snapshot', async () => {
    const chrome = makeStubChrome();
    const svc = createRecordingService(chrome);
    const result = await svc.handleMessage({ type: 'GET_STATE' }, { id: chrome.runtime.id });
    expect(result.ok).toBe(true);
    expect(result.status).toBe('idle');
    expect(result.recording).toBe(false);
  });

  it('returns ok for echoed outbound message types (OFFSCREEN_STOP, RECORDER_STOP, etc.)', async () => {
    const chrome = makeStubChrome();
    const svc = createRecordingService(chrome);

    for (const type of ['OFFSCREEN_START', 'OFFSCREEN_STOP', 'RECORDER_STOP', 'OFFSCREEN_TEST']) {
      const result = await svc.handleMessage({ type }, { id: chrome.runtime.id });
      expect(result.ok).toBe(true);
    }
  });

  it('returns ok:false for unhandled types', async () => {
    const chrome = makeStubChrome();
    const svc = createRecordingService(chrome);
    const result = await svc.handleMessage({ type: 'TOTALLY_BOGUS' }, { id: chrome.runtime.id });
    expect(result.ok).toBe(false);
    expect(result.error).toMatch(/Unhandled/);
  });
});

describe('tab close handling', () => {
  it('ignores unrelated tab close events', async () => {
    const chrome = makeStubChrome();
    const svc = createRecordingService(chrome);
    await svc.startRecording('tab', false, false);
    acknowledgeOffscreen(svc);

    await svc.handleTabClosing(12345);

    expect(svc.getState().status).toBe('recording');
    expect(svc.getState().recording).toBe(true);
  });

  it('transitions to failed when the active recording tab closes', async () => {
    const chrome = makeStubChrome();
    const svc = createRecordingService(chrome);
    await svc.startRecording('tab', false, false);
    acknowledgeOffscreen(svc);

    // Overlay tab from stubbed query is id 42.
    await svc.handleTabClosing(42);

    expect(svc.getState().status).toBe('failed');
    expect(svc.getState().error).toBe('Tab closed during recording');
    expect(svc.getState().recording).toBe(false);
  });

  it('fails and cleans up when the recorder tab closes during startup', async () => {
    const chrome = makeStubChrome();
    const svc = createRecordingService(chrome);
    await svc.startRecording('tab', true, false);

    const handled = await svc.handleTabClosing(99);

    expect(handled).toBe(true);
    expect(svc.getState().status).toBe('failed');
    expect(svc.getState().error).toBe('Tab closed during recording');
    expect(chrome.tabs.remove).not.toHaveBeenCalledWith(99);
    jest.advanceTimersByTime(5000);
    expect(svc.getState().status).toBe('failed');
  });

  it('removes a recorder tab that finishes opening after startup was cancelled', async () => {
    const chrome = makeStubChrome();
    let resolveTabCreation;
    const tabCreation = new Promise((resolve) => {
      resolveTabCreation = resolve;
    });
    chrome.tabs.create.mockImplementationOnce(() => tabCreation);
    const svc = createRecordingService(chrome);

    const start = svc.startRecording('tab', true, false);
    await flushMicrotasks();
    expect(chrome.tabs.create).toHaveBeenCalled();

    await svc.handleTabClosing(42);
    resolveTabCreation({ id: 99 });
    const result = await start;

    expect(result).toEqual({
      ok: false,
      error: 'Recording start was cancelled during initialization',
    });
    expect(svc.getState().status).toBe('failed');
    expect(chrome.tabs.remove).toHaveBeenCalledWith(99);
  });

  it('continues cleanup when a sibling recorder tab is already gone', async () => {
    const chrome = makeStubChrome();
    chrome.tabs.remove.mockRejectedValueOnce(new Error('No tab with id: 99'));
    chrome.offscreen.hasDocument.mockResolvedValue(true);
    const svc = createRecordingService(chrome);
    await svc.startRecording('tab', true, false);
    acknowledgeRecorder(svc);

    await expect(svc.handleTabClosing(42)).resolves.toBe(true);

    expect(svc.getState().status).toBe('failed');
    expect(chrome.offscreen.closeDocument).toHaveBeenCalled();
    expect(svc.recorderTabId).toBeNull();
  });
});

describe('state projection and recovery exits', () => {
  it('does not report recording=true after saved data arrives', async () => {
    const chrome = makeStubChrome();
    const svc = createRecordingService(chrome);
    await svc.startRecording('tab', false, false);
    acknowledgeOffscreen(svc);
    const recordingId = svc.getState().recordingId;

    await svc.handleOffscreenData(recordingId, 'video/webm');

    expect(svc.getState().status).toBe('saved');
    expect(svc.getState().recording).toBe(false);
  });

  it('recovery discard clears a recording after its save times out', async () => {
    const chrome = makeStubChrome();
    const svc = createRecordingService(chrome);
    await svc.startRecording('tab', false, false);
    acknowledgeOffscreen(svc);
    const recordingId = svc.getState().recordingId;

    await svc.stopRecording();
    jest.advanceTimersByTime(60_000);
    expect(svc.getState().status).toBe('recoverable');

    await svc.handleRecoveryDiscard(recordingId);

    expect(svc.getState().status).toBe('idle');
    expect(svc.getState().recording).toBe(false);
    await flushMicrotasks();
    expect(chrome.storage.remove).toHaveBeenCalledWith(`sessionSnapshot:${recordingId}`);
  });

  it('rejects a stale recovery discard without touching the active session', async () => {
    const chrome = makeStubChrome();
    const svc = createRecordingService(chrome);
    await svc.startRecording('tab', true, false);
    acknowledgeRecorder(svc);
    const recordingId = svc.getState().recordingId;

    const discarded = await svc.handleRecoveryDiscard(VALID_UUID);

    expect(discarded).toBe(false);
    expect(svc.getState().status).toBe('recording');
    expect(svc.getState().recordingId).toBe(recordingId);
    expect(chrome.tabs.remove).not.toHaveBeenCalled();
  });

  it('cleans up and reports inactive after offscreen errors', async () => {
    const chrome = makeStubChrome({
      offscreen: {
        createDocument: jest.fn(async () => undefined),
        closeDocument: jest.fn(async () => undefined),
        hasDocument: jest.fn(async () => true),
      },
    });
    const svc = createRecordingService(chrome);
    await svc.startRecording('tab', false, false);
    acknowledgeOffscreen(svc);

    await svc.handleOffscreenError('Permission denied', 'PERMISSION_DENIED');

    expect(svc.getState().status).toBe('failed');
    expect(svc.getState().recording).toBe(false);
    expect(chrome.offscreen.closeDocument).toHaveBeenCalled();
  });

  it('ignores stale errors from a different recording id', async () => {
    const chrome = makeStubChrome();
    const svc = createRecordingService(chrome);
    await svc.startRecording('tab', false, false);
    acknowledgeOffscreen(svc);

    await svc.handleOffscreenError('stale failure', 'CAPTURE_FAILED', VALID_UUID);

    expect(svc.getState().status).toBe('recording');
    expect(svc.getState().recording).toBe(true);
  });

  it('does not re-arm a checkpoint stopped while persistence is in flight', async () => {
    jest.useRealTimers();
    const chrome = makeStubChrome();
    const svc = createRecordingService(chrome);
    await svc.startRecording('tab', false, false);
    acknowledgeOffscreen(svc);

    for (let i = 0; i < 5; i++) {
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
    chrome.storage.set.mockClear();
    chrome.alarms.create.mockClear();
    chrome.alarms.clear.mockClear();

    let releasePersist;
    const blockedPersist = new Promise((resolve) => {
      releasePersist = resolve;
    });
    chrome.storage.set.mockImplementationOnce(() => blockedPersist);

    const checkpoint = svc.handleCheckpointAlarm();
    await flushMicrotasks(2);
    expect(chrome.storage.set).toHaveBeenCalledTimes(1);

    const failure = svc.handleOffscreenError('capture failed');
    expect(chrome.alarms.clear).toHaveBeenCalled();
    releasePersist();
    await Promise.all([checkpoint, failure]);

    expect(chrome.alarms.create).not.toHaveBeenCalled();
  });

  it('does not checkpoint or clean up when session restore fails', async () => {
    const { chrome, store } = makeStorageBackedChrome({
      offscreen: { ...makeStubChrome().offscreen, hasDocument: jest.fn(async () => true) },
    });
    const snapshot = {
      recordingId: VALID_UUID,
      status: 'recording',
      startedAt: Date.now(),
      lastActivityAt: Date.now(),
      strategy: 'offscreen',
      options: { mode: 'tab', includeMic: false, includeSystemAudio: false },
    };
    store.sessionSnapshot = snapshot;
    chrome.storage.get.mockRejectedValueOnce(new Error('Storage unavailable'));
    const svc = createRecordingService(chrome);

    await expect(svc.handleCheckpointAlarm()).rejects.toThrow();

    expect(store.sessionSnapshot).toEqual(snapshot);
    expect(chrome.storage.set).not.toHaveBeenCalled();
    expect(chrome.storage.remove).not.toHaveBeenCalled();
    expect(chrome.offscreen.closeDocument).not.toHaveBeenCalled();
    expect(chrome.alarms.create).not.toHaveBeenCalled();
  });
});

describe('session restore & heartbeat (service-worker restart recovery)', () => {
  it.each(['offscreen', 'page'])(
    'restores and cancels pending %s startup without promoting it to recording',
    async (strategy) => {
      const { chrome, store } = makeStorageBackedChrome({
        capabilities: { offscreen: strategy === 'offscreen' },
        offscreen: { ...makeStubChrome().offscreen, hasDocument: jest.fn(async () => true) },
      });
      const original = createRecordingService(chrome);
      await original.startRecording('tab', false, false);
      await flushMicrotasks(100);
      const recordingId = original.getState().recordingId;
      expect(snapshotFor(store, recordingId).status).toBe('starting');
      const restarted = simulateServiceWorkerRestart(chrome);

      expect(
        await restarted.handleMessage({ type: 'GET_STATE' }, { id: chrome.runtime.id })
      ).toEqual(expect.objectContaining({ status: 'starting', recordingId, strategy }));
      expect(await restarted.stopRecording()).toEqual({ ok: true });
      expect(restarted.getState().status).toBe('idle');
      if (strategy === 'page') expect(chrome.tabs.remove).toHaveBeenCalledWith(99);
      else expect(chrome.offscreen.closeDocument).toHaveBeenCalled();
      expect(
        strategy === 'page'
          ? restarted.handleRecorderStarted(recordingId)
          : restarted.handleOffscreenStarted(recordingId)
      ).toBe(false);
    }
  );

  it('serializes interrupted snapshot removal before a new session snapshot', async () => {
    const { chrome, store } = makeStorageBackedChrome();
    store[`sessionSnapshot:${VALID_UUID}`] = { recordingId: VALID_UUID, status: 'failed' };
    const svc = createRecordingService(chrome);
    let releaseRemoval;
    const pendingRemoval = new Promise((resolve) => {
      releaseRemoval = resolve;
    });
    chrome.storage.remove.mockImplementationOnce(async (key) => {
      await pendingRemoval;
      delete store[key];
    });
    const clearing = svc.clearInterruptedSessionSnapshot(VALID_UUID);
    await flushMicrotasks(100);
    expect(chrome.storage.remove).toHaveBeenCalled();
    const starting = svc.startRecording('tab', false, false);
    await flushMicrotasks();
    releaseRemoval();
    expect(await clearing).toBe(true);
    expect(await starting).toEqual(expect.objectContaining({ ok: true }));
    const newId = svc.getState().recordingId;
    await flushMicrotasks(100);
    expect(snapshotFor(store, newId).recordingId).toBe(newId);
    expect(await svc.clearInterruptedSessionSnapshot(newId)).toBe(false);
    expect(snapshotFor(store, newId).recordingId).toBe(newId);
  });

  it('accepts a page acknowledgement after restoring startup without microphone', async () => {
    const { chrome } = makeStorageBackedChrome({ capabilities: { offscreen: false } });
    const original = createRecordingService(chrome);
    await original.startRecording('tab', false, false);
    await flushMicrotasks(100);
    const recordingId = original.getState().recordingId;
    const restarted = simulateServiceWorkerRestart(chrome);
    expect(
      await restarted.handleMessage(
        { type: 'RECORDER_STARTED', recordingId },
        { id: chrome.runtime.id }
      )
    ).toEqual({ ok: true });
    expect(restarted.getState().status).toBe('recording');
  });

  it('finishes old error cleanup before persisting a retried session', async () => {
    const { chrome, store } = makeStorageBackedChrome();
    chrome.tabs.create.mockResolvedValueOnce({ id: 99 }).mockResolvedValueOnce({ id: 100 });
    const svc = createRecordingService(chrome);
    await svc.startRecording('tab', true, false);
    acknowledgeRecorder(svc);
    await flushMicrotasks(100);
    const oldId = svc.getState().recordingId;
    let releaseRemoval;
    const pendingRemoval = new Promise((resolve) => {
      releaseRemoval = resolve;
    });
    chrome.storage.remove.mockImplementationOnce(async (key) => {
      await pendingRemoval;
      delete store[key];
    });

    const error = svc.handleRecorderError('Permission denied', oldId);
    let retryFinished = false;
    const retry = svc.startRecording('tab', true, false).then((result) => {
      retryFinished = true;
      return result;
    });
    await flushMicrotasks(100);
    expect(retryFinished).toBe(false);
    expect(svc.getState().status).toBe('failed');
    releaseRemoval();
    await error;
    expect(await retry).toEqual(expect.objectContaining({ ok: true }));
    await flushMicrotasks(100);
    expect(snapshotFor(store, svc.getState().recordingId).recordingId).toBe(
      svc.getState().recordingId
    );
    expect(snapshotFor(store, svc.getState().recordingId).recordingId).not.toBe(oldId);
    expect(chrome.tabs.remove).not.toHaveBeenCalledWith(100);
  });

  async function startAndPersist(chrome) {
    const svc = createRecordingService(chrome);
    await svc.startRecording('tab', false, false);
    acknowledgeOffscreen(svc);
    expect(svc.getState().status).toBe('recording');
    const recordingId = svc.getState().recordingId;
    await flushMicrotasks(); // let the queued snapshot persist settle
    return { svc, recordingId };
  }

  it('returns unsuccessful GET_STATE when legacy snapshot storage is unavailable', async () => {
    const { chrome, store } = makeStorageBackedChrome({
      offscreen: { ...makeStubChrome().offscreen, hasDocument: jest.fn(async () => true) },
    });
    const snapshot = {
      recordingId: VALID_UUID,
      status: 'recording',
      startedAt: Date.now(),
      lastActivityAt: Date.now(),
      strategy: 'offscreen',
      options: { mode: 'tab', includeMic: false, includeSystemAudio: false },
    };
    store.sessionSnapshot = snapshot;
    expect(await readSessionOwner()).toBeNull();
    chrome.storage.get.mockRejectedValueOnce(new Error('Storage unavailable'));
    const restarted = createRecordingService(chrome);

    const result = await restarted.handleMessage({ type: 'GET_STATE' }, { id: chrome.runtime.id });

    expect(result).toMatchObject({ ok: false, error: expect.any(String) });
    expect(result).not.toMatchObject({ ok: true, status: 'idle' });
    expect(store.sessionSnapshot).toEqual(snapshot);
    expect(chrome.storage.set).not.toHaveBeenCalled();
    expect(await readSessionOwner()).toBeNull();
    expect(chrome.offscreen.closeDocument).not.toHaveBeenCalled();
    expect(chrome.storage.remove).not.toHaveBeenCalled();
  });

  it.each(['offscreen', 'page'])(
    'returns unsuccessful GET_STATE and preserves the %s owner when liveness lookup rejects',
    async (strategy) => {
      const { chrome, store } = makeStorageBackedChrome({
        capabilities: { offscreen: strategy === 'offscreen' },
        offscreen: { ...makeStubChrome().offscreen, hasDocument: jest.fn(async () => true) },
      });
      const original = createRecordingService(chrome);
      await original.startRecording('tab', strategy === 'page', false);
      const recordingId = original.getState().recordingId;
      expect(await original.handleHeartbeat(recordingId)).toEqual({ ok: true });
      await flushMicrotasks(100);
      const persistedSnapshot = snapshotFor(store, recordingId);
      const ownerBefore = await readSessionOwner();
      expect(ownerBefore).toMatchObject({ recordingId, status: 'active', strategy });

      if (strategy === 'offscreen') {
        chrome.offscreen.hasDocument.mockRejectedValueOnce(new Error('Browser unavailable'));
      } else {
        chrome.tabs.get.mockRejectedValueOnce(new Error('Tab lookup unavailable'));
        chrome.tabs.query.mockRejectedValueOnce(new Error('Tab query unavailable'));
      }
      const restarted = simulateServiceWorkerRestart(chrome);

      const result = await restarted.handleMessage(
        { type: 'GET_STATE' },
        { id: chrome.runtime.id }
      );

      expect(result).toMatchObject({ ok: false, error: expect.any(String) });
      expect(result).not.toMatchObject({ ok: true, status: 'idle' });
      expect(snapshotFor(store, recordingId)).toEqual(persistedSnapshot);
      const ownerAfter = await readSessionOwner();
      expect(ownerAfter).toMatchObject({
        recordingId,
        status: 'active',
        generation: ownerBefore.generation,
        strategy,
        recorderTabId: ownerBefore.recorderTabId,
        overlayTabId: ownerBefore.overlayTabId,
        snapshot: ownerBefore.snapshot,
      });
      expect(chrome.offscreen.closeDocument).not.toHaveBeenCalled();
      expect(chrome.tabs.remove).not.toHaveBeenCalled();
      expect(chrome.storage.remove).not.toHaveBeenCalled();
    }
  );

  it('returns unsuccessful GET_STATE when persisted-state recheck fails', async () => {
    const { chrome, store } = makeStorageBackedChrome({
      offscreen: { ...makeStubChrome().offscreen, hasDocument: jest.fn(async () => true) },
    });
    const original = createRecordingService(chrome);
    await original.startRecording('tab', false, false);
    const recordingId = original.getState().recordingId;
    expect(await original.handleHeartbeat(recordingId)).toEqual({ ok: true });
    await flushMicrotasks(100);
    const persistedSnapshot = snapshotFor(store, recordingId);
    const ownerBefore = await readSessionOwner();
    const readStorage = chrome.storage.get.getMockImplementation();
    const restarted = simulateServiceWorkerRestart(chrome);
    chrome.storage.get
      .mockImplementationOnce((key) => readStorage(key))
      .mockRejectedValueOnce(new Error('Storage unavailable during recheck'));

    const result = await restarted.handleMessage({ type: 'GET_STATE' }, { id: chrome.runtime.id });

    expect(result).toMatchObject({ ok: false, error: expect.any(String) });
    expect(result).not.toMatchObject({ ok: true, status: 'idle' });
    expect(snapshotFor(store, recordingId)).toEqual(persistedSnapshot);
    const ownerAfter = await readSessionOwner();
    expect(ownerAfter).toMatchObject({
      recordingId,
      status: 'active',
      generation: ownerBefore.generation,
      strategy: 'offscreen',
      recorderTabId: ownerBefore.recorderTabId,
      overlayTabId: ownerBefore.overlayTabId,
      snapshot: ownerBefore.snapshot,
    });
    expect(chrome.offscreen.closeDocument).not.toHaveBeenCalled();
    expect(chrome.storage.remove).not.toHaveBeenCalled();
  });

  it('accepts heartbeats for the active session', async () => {
    const chrome = makeStorageBackedChrome().chrome;
    const { svc, recordingId } = await startAndPersist(chrome);

    const result = await svc.handleHeartbeat(recordingId);

    expect(result).toEqual({ ok: true });
    expect(svc.getState().status).toBe('recording');
  });

  it.each([
    ['offscreen', false],
    ['page', true],
  ])(
    'promotes a restored %s startup on heartbeat and finalizes it normally',
    async (strategy, includeMic) => {
      const { chrome, store } = makeStorageBackedChrome({
        capabilities: { offscreen: strategy === 'offscreen' },
        offscreen: { ...makeStubChrome().offscreen, hasDocument: jest.fn(async () => true) },
      });
      const original = createRecordingService(chrome);
      await original.startRecording('tab', includeMic, false);
      const recordingId = original.getState().recordingId;
      await flushMicrotasks(100);
      expect(snapshotFor(store, recordingId).status).toBe('starting');

      const restarted = simulateServiceWorkerRestart(chrome);
      expect(await restarted.handleHeartbeat(recordingId)).toEqual({ ok: true });
      expect(restarted.getState()).toEqual(
        expect.objectContaining({ status: 'recording', recordingId })
      );

      expect(await restarted.stopRecording()).toEqual({ ok: true });
      expect(restarted.getState()).toEqual(
        expect.objectContaining({ status: 'stopping', recordingId })
      );
      if (strategy === 'page') {
        await restarted.handleRecorderData(recordingId, 'video/webm');
      } else {
        await restarted.handleOffscreenData(recordingId, 'video/webm');
      }
      expect(restarted.getState().status).toBe('saved');
      expect(chrome.tabs.create).toHaveBeenCalledWith({
        url: `chrome-extension://test/preview.html?id=${encodeURIComponent(recordingId)}`,
      });
    }
  );

  it('rejects a mismatched heartbeat without promoting the restored session', async () => {
    const { chrome } = makeStorageBackedChrome({
      offscreen: { ...makeStubChrome().offscreen, hasDocument: jest.fn(async () => true) },
    });
    const original = createRecordingService(chrome);
    await original.startRecording('tab', false, false);
    const recordingId = original.getState().recordingId;
    await flushMicrotasks(100);

    const restarted = simulateServiceWorkerRestart(chrome);
    const result = await restarted.handleHeartbeat('550e8400-e29b-41d4-a716-446655440001');

    expect(result).toEqual({ ok: false, error: 'Heartbeat for unknown session' });
    expect(restarted.getState()).toEqual(
      expect.objectContaining({ status: 'starting', recordingId })
    );
  });

  it('rejects heartbeats with an invalid id', async () => {
    const chrome = makeStorageBackedChrome().chrome;
    const svc = createRecordingService(chrome);
    const result = await svc.handleHeartbeat('not-a-uuid');
    expect(result).toEqual({ ok: false, error: 'Invalid recording ID' });
  });

  it('restores a live offscreen session after a service-worker restart', async () => {
    const { chrome } = makeStorageBackedChrome({
      offscreen: { ...makeStubChrome().offscreen, hasDocument: jest.fn(async () => true) },
    });
    const { recordingId } = await startAndPersist(chrome);

    const restarted = simulateServiceWorkerRestart(chrome);
    expect(restarted.getState().status).toBe('idle');

    const result = await restarted.handleHeartbeat(recordingId);

    expect(result).toEqual({ ok: true });
    expect(restarted.getState().status).toBe('recording');
    expect(restarted.getState().recordingId).toBe(recordingId);
  });

  it('does not start a second capture when GET_STATE restores during START recovery', async () => {
    const { chrome } = makeStorageBackedChrome({
      offscreen: { ...makeStubChrome().offscreen, hasDocument: jest.fn(async () => true) },
    });
    const { recordingId } = await startAndPersist(chrome);
    const restarted = simulateServiceWorkerRestart(chrome);
    chrome.runtime.sendMessage.mockClear();

    let releaseFirstLiveness;
    const firstLiveness = new Promise((resolve) => {
      releaseFirstLiveness = resolve;
    });
    chrome.offscreen.hasDocument
      .mockReset()
      .mockImplementationOnce(() => firstLiveness)
      .mockImplementation(async () => true);

    const start = restarted.startRecording('tab', false, false);
    await flushMicrotasks();
    expect(chrome.offscreen.hasDocument).toHaveBeenCalledTimes(1);

    const state = await restarted.handleMessage({ type: 'GET_STATE' }, { id: chrome.runtime.id });
    expect(state).toEqual(expect.objectContaining({ ok: true, status: 'recording', recordingId }));

    releaseFirstLiveness(true);
    await expect(start).resolves.toEqual({
      ok: false,
      error: 'A recording is already in progress',
    });
    expect(
      chrome.runtime.sendMessage.mock.calls.filter(
        ([message]) => message.type === 'OFFSCREEN_START'
      )
    ).toHaveLength(0);
  });

  it('does not clear a persisted session when a fresh actor starts in idle', async () => {
    const { chrome } = makeStorageBackedChrome({
      offscreen: { ...makeStubChrome().offscreen, hasDocument: jest.fn(async () => true) },
    });
    const { recordingId } = await startAndPersist(chrome);
    const removeCountBeforeRestart = chrome.storage.remove.mock.calls.length;
    const closeCountBeforeRestart = chrome.offscreen.closeDocument.mock.calls.length;

    const restarted = simulateServiceWorkerRestart(chrome);
    await flushMicrotasks();

    expect(restarted.getState().status).toBe('idle');
    expect(chrome.storage.remove.mock.calls.length).toBe(removeCountBeforeRestart);
    expect(chrome.offscreen.closeDocument.mock.calls.length).toBe(closeCountBeforeRestart);

    const state = await restarted.handleMessage({ type: 'GET_STATE' }, { id: chrome.runtime.id });
    expect(state).toEqual(expect.objectContaining({ ok: true, status: 'recording', recordingId }));
    expect(chrome.storage.remove.mock.calls.length).toBe(removeCountBeforeRestart);
    expect(chrome.offscreen.closeDocument.mock.calls.length).toBe(closeCountBeforeRestart);
  });

  it('restores before handling STOP on a fresh worker', async () => {
    const { chrome } = makeStorageBackedChrome({
      offscreen: { ...makeStubChrome().offscreen, hasDocument: jest.fn(async () => true) },
    });
    const { recordingId } = await startAndPersist(chrome);
    const restarted = simulateServiceWorkerRestart(chrome);

    const result = await restarted.handleMessage({ type: 'STOP' }, { id: chrome.runtime.id });

    expect(result).toEqual({ ok: true });
    expect(restarted.getState()).toEqual(
      expect.objectContaining({ status: 'stopping', recordingId })
    );
    expect(chrome.runtime.sendMessage).toHaveBeenCalledWith({ type: 'OFFSCREEN_STOP' });
  });

  it('preserves the stopping deadline across restarts and duplicate STOP', async () => {
    const { chrome, store } = makeStorageBackedChrome({
      offscreen: { ...makeStubChrome().offscreen, hasDocument: jest.fn(async () => true) },
    });
    const original = createRecordingService(chrome);
    await original.startRecording('tab', false, false);
    acknowledgeOffscreen(original);
    const recordingId = original.getState().recordingId;
    await flushMicrotasks(100);
    const stoppedAt = Date.now();
    await original.stopRecording();
    await flushMicrotasks(100);

    const deadline = snapshotFor(store, recordingId).saveDeadlineAt;
    expect(deadline).toBe(stoppedAt + 60_000);
    expect(snapshotFor(store, recordingId)).toEqual(
      expect.objectContaining({ status: 'stopping', saveDeadlineAt: deadline })
    );

    const restarted = simulateServiceWorkerRestart(chrome);
    expect(await restarted.stopRecording()).toEqual({ ok: true });
    await flushMicrotasks(100);
    expect(restarted.getState()).toEqual(
      expect.objectContaining({ status: 'stopping', recordingId })
    );
    expect(snapshotFor(store, recordingId).saveDeadlineAt).toBe(deadline);

    jest.advanceTimersByTime(25_000);
    expect(await restarted.stopRecording()).toEqual({ ok: true });
    await flushMicrotasks(100);
    expect(snapshotFor(store, recordingId).saveDeadlineAt).toBe(deadline);

    const restartedAgain = simulateServiceWorkerRestart(chrome);
    expect(await restartedAgain.stopRecording()).toEqual({ ok: true });
    await flushMicrotasks(100);
    expect(snapshotFor(store, recordingId).saveDeadlineAt).toBe(deadline);

    jest.advanceTimersByTime(deadline - Date.now() - 1);
    expect(restartedAgain.getState().status).toBe('stopping');
    jest.advanceTimersByTime(1);
    expect(restartedAgain.getState().status).toBe('recoverable');
    await flushMicrotasks(100);
  });

  it('persists STOP before a held badge side effect and restores the same absolute deadline', async () => {
    const { chrome, store } = makeStorageBackedChrome({
      offscreen: { ...makeStubChrome().offscreen, hasDocument: jest.fn(async () => true) },
    });
    const original = createRecordingService(chrome);
    await original.startRecording('tab', false, false);
    const recordingId = original.getState().recordingId;
    expect(await original.handleHeartbeat(recordingId)).toEqual({ ok: true });
    await flushMicrotasks(100);
    const stoppedAt = Date.now();
    let releaseBadge;
    const pendingBadge = new Promise((resolve) => {
      releaseBadge = resolve;
    });
    let stoppingBadgeHeld = false;
    chrome.action.setBadgeBackgroundColor.mockImplementation(async ({ color }) => {
      if (color === '#f9ab00') {
        stoppingBadgeHeld = true;
        await pendingBadge;
      }
    });
    let stopSettled = false;
    const stop = original.stopRecording().then((result) => {
      stopSettled = true;
      return result;
    });

    let deadline;
    try {
      await flushMicrotasks(100);
      expect(stoppingBadgeHeld).toBe(true);
      expect(stopSettled).toBe(true);
      expect(await stop).toEqual({ ok: true });

      const snapshot = snapshotFor(store, recordingId);
      deadline = snapshot.saveDeadlineAt;
      expect(deadline).toBe(stoppedAt + 60_000);
      expect(snapshot).toEqual(
        expect.objectContaining({ status: 'stopping', saveDeadlineAt: deadline })
      );
      expect(await readSessionOwner()).toMatchObject({
        recordingId,
        status: 'active',
        snapshot: expect.objectContaining({ status: 'stopping', saveDeadlineAt: deadline }),
      });
    } finally {
      releaseBadge();
      await stop.catch(() => undefined);
    }

    await flushMicrotasks(100);
    jest.clearAllTimers();
    const restarted = simulateServiceWorkerRestart(chrome);
    const state = await restarted.handleMessage({ type: 'GET_STATE' }, { id: chrome.runtime.id });

    expect(state).toMatchObject({ ok: true, status: 'stopping', recordingId });
    expect(snapshotFor(store, recordingId).saveDeadlineAt).toBe(deadline);
    expect((await readSessionOwner()).snapshot.saveDeadlineAt).toBe(deadline);

    const remaining = deadline - Date.now();
    expect(remaining).toBeGreaterThan(0);
    jest.advanceTimersByTime(remaining - 1);
    expect(restarted.getState().status).toBe('stopping');
    jest.advanceTimersByTime(1);
    expect(restarted.getState().status).toBe('recoverable');
    await flushMicrotasks(100);
  });

  it.each(['absolute deadline', 'legacy activity timestamp'])(
    'restores an expired %s as recoverable',
    async (deadlineKind) => {
      const { chrome, store } = makeStorageBackedChrome({
        offscreen: { ...makeStubChrome().offscreen, hasDocument: jest.fn(async () => true) },
      });
      const original = createRecordingService(chrome);
      await original.startRecording('tab', false, false);
      acknowledgeOffscreen(original);
      const recordingId = original.getState().recordingId;
      await flushMicrotasks(100);
      await original.stopRecording();
      await flushMicrotasks(100);

      const persisted = snapshotFor(store, recordingId);
      const expiredSnapshot =
        deadlineKind === 'absolute deadline'
          ? { ...persisted, saveDeadlineAt: Date.now() - 1 }
          : { ...persisted, lastActivityAt: Date.now() - 60_001 };
      if (deadlineKind === 'legacy activity timestamp') {
        delete expiredSnapshot.saveDeadlineAt;
      }
      store[`sessionSnapshot:${recordingId}`] = expiredSnapshot;
      await updateSessionOwner(recordingId, {
        strategy: expiredSnapshot.strategy,
        recorderTabId: expiredSnapshot.recorderTabId ?? null,
        overlayTabId: expiredSnapshot.overlayTabId ?? null,
        snapshot: expiredSnapshot,
      });

      const restarted = simulateServiceWorkerRestart(chrome);
      expect(await restarted.restoreSession()).toBe(true);
      expect(restarted.getState()).toEqual(
        expect.objectContaining({ status: 'recoverable', recordingId })
      );
      await flushMicrotasks(100);
    }
  );

  it('cancels the save deadline when final DATA arrives first', async () => {
    const { chrome } = makeStorageBackedChrome({
      offscreen: { ...makeStubChrome().offscreen, hasDocument: jest.fn(async () => true) },
    });
    const { svc, recordingId } = await startAndPersist(chrome);
    await svc.stopRecording();

    await svc.handleOffscreenData(recordingId, 'video/webm');
    expect(svc.getState().status).toBe('saved');
    jest.advanceTimersByTime(60_000);
    expect(svc.getState().status).toBe('idle');
  });

  it('finishes final DATA without resurrecting STOP while its snapshot write is pending', async () => {
    const { chrome, store } = makeStorageBackedChrome({
      offscreen: { ...makeStubChrome().offscreen, hasDocument: jest.fn(async () => true) },
    });
    const svc = createRecordingService(chrome);
    await svc.startRecording('tab', false, false);
    const recordingId = svc.getState().recordingId;
    expect(await svc.handleHeartbeat(recordingId)).toEqual({ ok: true });
    await flushMicrotasks(100);
    let releaseStoppingWrite;
    const pendingStoppingWrite = new Promise((resolve) => {
      releaseStoppingWrite = resolve;
    });
    let stoppingWriteHeld = false;
    chrome.storage.set.mockImplementation(async (data) => {
      const stoppingSnapshot = Object.entries(data).find(
        ([key, value]) => key.startsWith('sessionSnapshot:') && value?.status === 'stopping'
      )?.[1];
      if (stoppingSnapshot && !stoppingWriteHeld) {
        stoppingWriteHeld = true;
        await pendingStoppingWrite;
      }
      Object.assign(store, data);
    });
    let stopSettled = false;
    const stop = svc.stopRecording().then((result) => {
      stopSettled = true;
      return result;
    });
    let finalData;

    try {
      await flushMicrotasks(100);
      expect(stoppingWriteHeld).toBe(true);
      expect(stopSettled).toBe(false);

      finalData = svc.handleOffscreenData(recordingId, 'video/webm');
      expect(svc.getState().status).toBe('saved');
      releaseStoppingWrite();
      await expect(stop).resolves.toEqual({ ok: true });
      await finalData;
      await flushMicrotasks(100);

      expect(svc.getState().status).toBe('saved');
      expect(snapshotFor(store, recordingId)).toBeUndefined();
      expect(chrome.storage.remove).toHaveBeenCalledWith(`sessionSnapshot:${recordingId}`);
      expect(await readSessionOwner()).toMatchObject({ recordingId, status: 'retired' });
    } finally {
      releaseStoppingWrite();
      await stop.catch(() => undefined);
      if (finalData) await finalData.catch(() => undefined);
    }
  });

  it('does not restore when the offscreen document is gone', async () => {
    const { chrome } = makeStorageBackedChrome(); // hasDocument → false
    const { recordingId } = await startAndPersist(chrome);

    const restarted = simulateServiceWorkerRestart(chrome);
    const result = await restarted.handleHeartbeat(recordingId);

    expect(result.ok).toBe(false);
    expect(restarted.getState().status).toBe('idle');
  });

  it('accepts late OFFSCREEN_DATA for a live session after restart', async () => {
    const { chrome } = makeStorageBackedChrome({
      offscreen: { ...makeStubChrome().offscreen, hasDocument: jest.fn(async () => true) },
    });
    const { recordingId } = await startAndPersist(chrome);

    const restarted = simulateServiceWorkerRestart(chrome);
    await restarted.handleOffscreenData(recordingId, 'video/webm');

    expect(restarted.getState().status).toBe('saved');
    expect(chrome.tabs.create).toHaveBeenCalledWith({
      url: `chrome-extension://test/preview.html?id=${encodeURIComponent(recordingId)}`,
    });
  });

  it('rejects a new START while a live session is reclaimed after restart', async () => {
    const { chrome } = makeStorageBackedChrome({
      offscreen: { ...makeStubChrome().offscreen, hasDocument: jest.fn(async () => true) },
    });
    const { recordingId } = await startAndPersist(chrome);

    const restarted = simulateServiceWorkerRestart(chrome);
    const result = await restarted.startRecording('tab', false, false);

    expect(result.ok).toBe(false);
    expect(result.error).toMatch(/already in progress/);
    expect(restarted.getState().recordingId).toBe(recordingId);
  });

  it('accepts a new START after a permission failure without a worker restart', async () => {
    const chrome = makeStubChrome();
    const svc = createRecordingService(chrome);
    await svc.startRecording('tab', false, false);
    acknowledgeOffscreen(svc);

    await svc.handleOffscreenError('Permission denied', 'PERMISSION_DENIED');
    expect(svc.getState().status).toBe('failed');

    const retry = await svc.startRecording('tab', false, false);

    expect(retry.ok).toBe(true);
    expect(svc.getState().status).toBe('starting');
    expect(svc.getState().recordingId).not.toBeNull();
  });

  it('restores a live recorder-tab session after a service-worker restart', async () => {
    const { chrome } = makeStorageBackedChrome();
    const svc = createRecordingService(chrome);
    await svc.startRecording('tab', true, false); // mic → page strategy
    acknowledgeRecorder(svc);
    const recordingId = svc.getState().recordingId;
    await flushMicrotasks(); // let the queued snapshot persist settle

    chrome.tabs.query.mockResolvedValue([
      { id: 99, windowId: 1, url: `chrome-extension://test/recorder.html?id=${recordingId}` },
    ]);

    const restarted = simulateServiceWorkerRestart(chrome);
    const result = await restarted.handleHeartbeat(recordingId);

    expect(result).toEqual({ ok: true });
    expect(restarted.getState().status).toBe('recording');
    expect(restarted.recorderTabId).toBe(99);

    await restarted.stopRecording();
    expect(chrome.tabs.sendMessage).toHaveBeenCalledWith(99, { type: 'RECORDER_STOP' });
  });
});

describe('recording duration badge', () => {
  it('shows a ticking elapsed-time badge while recording', async () => {
    const chrome = makeStubChrome();
    const svc = createRecordingService(chrome);

    await svc.startRecording('tab', false, false);
    acknowledgeOffscreen(svc);
    expect(svc.getState().status).toBe('recording');
    await flushMicrotasks();

    // Entering `recording` writes the elapsed time immediately.
    expect(chrome.action.setBadgeText).toHaveBeenLastCalledWith({ text: '0:00' });

    // The 1s badge interval keeps the duration fresh.
    jest.advanceTimersByTime(1500);
    await flushMicrotasks();
    expect(chrome.action.setBadgeText).toHaveBeenLastCalledWith({ text: '0:01' });

    jest.advanceTimersByTime(65_000);
    await flushMicrotasks();
    expect(chrome.action.setBadgeText).toHaveBeenLastCalledWith({ text: '1:06' });
  });

  it('stops updating the badge once recording ends', async () => {
    const chrome = makeStubChrome();
    const svc = createRecordingService(chrome);

    await svc.startRecording('tab', false, false);
    acknowledgeOffscreen(svc);
    await flushMicrotasks();

    await svc.stopRecording();
    await flushMicrotasks();

    // Leaving `recording` flips the badge to SAVE and clears the ticker.
    expect(chrome.action.setBadgeText).toHaveBeenLastCalledWith({ text: 'SAVE' });
    const writesAfterStop = chrome.action.setBadgeText.mock.calls.length;

    // No further badge writes: the 1s ticker was cleared.
    jest.advanceTimersByTime(3000);
    await flushMicrotasks();
    expect(chrome.action.setBadgeText.mock.calls.length).toBe(writesAfterStop);
  });

  it('re-arms and refreshes the duration badge after a service-worker restart', async () => {
    const { chrome } = makeStorageBackedChrome({
      offscreen: { ...makeStubChrome().offscreen, hasDocument: jest.fn(async () => true) },
    });
    const svc = createRecordingService(chrome);
    await svc.startRecording('tab', false, false);
    acknowledgeOffscreen(svc);
    const recordingId = svc.getState().recordingId;
    await flushMicrotasks(); // let the queued snapshot persist settle

    const restarted = simulateServiceWorkerRestart(chrome);
    await restarted.handleHeartbeat(recordingId);

    expect(restarted.getState().status).toBe('recording');
    // The heartbeat writes the badge immediately and restarts the ticker.
    expect(chrome.action.setBadgeText).toHaveBeenLastCalledWith({ text: '0:00' });

    jest.advanceTimersByTime(1500);
    await flushMicrotasks();
    expect(chrome.action.setBadgeText).toHaveBeenLastCalledWith({ text: '0:01' });
  });
});

describe('overlay STATE_UPDATE push', () => {
  it('pushes starting→recording transitions to the overlay tab', async () => {
    const chrome = makeStubChrome();
    const svc = createRecordingService(chrome);

    await svc.startRecording('tab', false, false);
    await flushMicrotasks();
    expect(chrome.tabs.sendMessage).toHaveBeenCalledWith(42, {
      type: 'STATE_UPDATE',
      status: 'starting',
    });

    acknowledgeOffscreen(svc);
    await flushMicrotasks();
    expect(chrome.tabs.sendMessage).toHaveBeenCalledWith(42, {
      type: 'STATE_UPDATE',
      status: 'recording',
    });
  });

  it('keeps recording when the overlay tab rejects the push', async () => {
    const chrome = makeStubChrome();
    chrome.tabs.sendMessage.mockRejectedValue(new Error('no receiver'));
    const svc = createRecordingService(chrome);

    await svc.startRecording('tab', false, false);
    acknowledgeOffscreen(svc);
    await flushMicrotasks();

    expect(svc.getState().status).toBe('recording');
  });
});

describe('durable session ownership across workers', () => {
  function liveOffscreen() {
    const backed = makeStorageBackedChrome();
    let documentOpen = false;
    backed.chrome.offscreen.hasDocument.mockImplementation(async () => documentOpen);
    backed.chrome.offscreen.createDocument.mockImplementation(async () => {
      documentOpen = true;
    });
    backed.chrome.offscreen.closeDocument.mockImplementation(async () => {
      documentOpen = false;
    });
    return { ...backed, isOpen: () => documentOpen };
  }

  it('returns unsuccessful GET_STATE when a legacy owner-claim transaction aborts', async () => {
    const { chrome, store } = makeStorageBackedChrome({
      offscreen: { ...makeStubChrome().offscreen, hasDocument: jest.fn(async () => true) },
    });
    const snapshot = {
      recordingId: VALID_UUID,
      status: 'recording',
      startedAt: Date.now(),
      lastActivityAt: Date.now(),
      strategy: 'offscreen',
      options: { mode: 'tab', includeMic: false, includeSystemAudio: false },
    };
    store.sessionSnapshot = snapshot;
    expect(await readSessionOwner()).toBeNull();
    const restoreTransaction = await abortNextSessionMetadataWrite();

    let result;
    try {
      const svc = createRecordingService(chrome);
      result = await svc.handleMessage({ type: 'GET_STATE' }, { id: chrome.runtime.id });
    } finally {
      restoreTransaction();
    }

    expect(result).toMatchObject({ ok: false, error: expect.any(String) });
    expect(result).not.toMatchObject({ ok: true, status: 'idle' });
    expect(store.sessionSnapshot).toEqual(snapshot);
    expect(await readSessionOwner()).toBeNull();
    expect(chrome.storage.set).not.toHaveBeenCalled();
    expect(chrome.storage.remove).not.toHaveBeenCalled();
    expect(chrome.offscreen.closeDocument).not.toHaveBeenCalled();
  });

  it.each(['offscreen', 'page'])(
    'cleans a %s retirement with no session snapshot',
    async (strategy) => {
      const { chrome, store } = makeStorageBackedChrome();
      let open = true;
      chrome.offscreen.hasDocument.mockImplementation(async () => strategy === 'offscreen' && open);
      chrome.offscreen.closeDocument.mockImplementation(async () => {
        open = false;
      });
      chrome.tabs.remove.mockImplementation(async () => {
        open = false;
      });
      store[`sessionRetirement:${VALID_UUID}`] = {
        recordingId: VALID_UUID,
        strategy,
        recorderTabId: strategy === 'page' ? 99 : null,
        overlayTabId: 42,
      };
      const service = createRecordingService(chrome);
      expect(await service.restoreSession()).toBe(false);
      expect(service.getState().recording).toBe(false);
      expect(open).toBe(false);
      expect(store[`sessionRetirement:${VALID_UUID}`]).toBeUndefined();
    }
  );

  it('restores the durable snapshot when the Chrome storage snapshot is absent', async () => {
    const { chrome, store, isOpen } = liveOffscreen();
    const first = createRecordingService(chrome);
    await first.startRecording('tab', false, false);
    const recordingId = first.getState().recordingId;
    await acknowledgeOffscreen(first);
    await flushMicrotasks();
    delete store[`sessionSnapshot:${recordingId}`];
    const restarted = simulateServiceWorkerRestart(chrome);
    expect(await restarted.restoreSession()).toBe(true);
    expect(restarted.getState()).toMatchObject({ recordingId, status: 'recording' });
    expect(isOpen()).toBe(true);
  });

  it.each(['write', 'remove'])(
    'protects a newer recorder when an older worker finishes a delayed snapshot %s',
    async (operation) => {
      const { chrome, store, isOpen } = liveOffscreen();
      let release;
      const gate = new Promise((resolve) => {
        release = resolve;
      });
      let held = false;
      if (operation === 'write') {
        chrome.storage.set.mockImplementation(async (data) => {
          if (!held && Object.keys(data).some((key) => key.startsWith('sessionSnapshot:'))) {
            held = true;
            await gate;
          }
          Object.assign(store, data);
        });
      }
      const oldWorker = createRecordingService(chrome);
      try {
        await oldWorker.startRecording('tab', false, false);
        const oldId = oldWorker.getState().recordingId;
        await flushMicrotasks();
        if (operation === 'remove') {
          chrome.storage.remove.mockImplementation(async (key) => {
            if (!held && key === `sessionSnapshot:${oldId}`) {
              held = true;
              await gate;
            }
            delete store[key];
          });
        }
        const stop = oldWorker.stopRecording();
        await flushMicrotasks();
        expect(held).toBe(true);
        expect(oldWorker.getState().status).toBe('idle');
        const newWorker = simulateServiceWorkerRestart(chrome);
        await newWorker.restoreSession();
        expect((await newWorker.startRecording('tab', false, false)).ok).toBe(true);
        const newId = newWorker.getState().recordingId;
        expect(newId).not.toBe(oldId);
        await flushMicrotasks();
        release();
        await stop;
        await flushMicrotasks();
        expect(newWorker.getState()).toMatchObject({ recordingId: newId, status: 'starting' });
        expect(await newWorker.getPersistedSessionSnapshot()).toMatchObject({ recordingId: newId });
        expect(isOpen()).toBe(true);
        expect(store[`sessionSnapshot:${newId}`]).toMatchObject({ recordingId: newId });
      } finally {
        release();
        await flushMicrotasks();
      }
    }
  );

  it('retries marker-only cleanup after a transient browser close failure', async () => {
    const { chrome, store } = makeStorageBackedChrome();
    let open = true;
    chrome.offscreen.hasDocument.mockImplementation(async () => open);
    chrome.offscreen.closeDocument
      .mockRejectedValueOnce(new Error('Browser busy'))
      .mockImplementation(async () => {
        open = false;
      });
    store[`sessionRetirement:${VALID_UUID}`] = {
      recordingId: VALID_UUID,
      strategy: 'offscreen',
      recorderTabId: null,
      overlayTabId: null,
    };
    const service = createRecordingService(chrome);
    await service.restoreSession();
    expect(open).toBe(true);
    expect(store[`sessionRetirement:${VALID_UUID}`]).toBeDefined();
    await service.restoreSession();
    expect(open).toBe(false);
    expect(store[`sessionRetirement:${VALID_UUID}`]).toBeUndefined();
  });
});
