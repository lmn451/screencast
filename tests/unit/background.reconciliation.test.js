import { jest } from '@jest/globals';

let serviceState = { recording: false, recordingId: null };
let reconcileUnfinishedSessions;
const handleTabClosing = jest.fn();
let onRemovedListener;

const getAllRecordings = jest.fn();
const hasChunks = jest.fn();
const markRecordingRecoverable = jest.fn(async () => undefined);
const clearInterruptedSessionSnapshot = jest.fn(async () => true);
const restoreSession = jest.fn(async () => false);
const getPersistedSessionSnapshot = jest.fn(async () => {
  const result = await chrome.storage.local.get('sessionSnapshot');
  return result.sessionSnapshot;
});

jest.unstable_mockModule('../../src/services/recordingService.js', () => ({
  CHECKPOINT_ALARM_NAME: 'screensilo-checkpoint',
  createRecordingService: jest.fn(() => ({
    getState: () => serviceState,
    handleMessage: jest.fn(),
    handleCheckpointAlarm: jest.fn(async () => undefined),
    handleTabClosing,
    restoreSession,
    clearInterruptedSessionSnapshot,
    getPersistedSessionSnapshot,
  })),
}));
jest.unstable_mockModule('../../src/lib/db.js', () => ({
  cleanupOldRecordings: jest.fn(async () => undefined),
}));
jest.unstable_mockModule('../../src/lib/recording.js', () => ({ getAllRecordings }));
jest.unstable_mockModule('../../src/lib/chunkStorage.js', () => ({
  hasChunks,
  markRecordingRecoverable,
}));
jest.unstable_mockModule('../../src/logger.js', () => ({
  createLogger: jest.fn(() => ({ log: jest.fn(), warn: jest.fn(), error: jest.fn() })),
}));
jest.unstable_mockModule('../../src/messages.js', () => ({
  getMessageSchema: jest.fn(),
  validateMessageStrict: jest.fn(() => ({ valid: true, errors: [] })),
  OUTBOUND_CONTROL_MESSAGES: new Set([
    'OFFSCREEN_START',
    'OFFSCREEN_STOP',
    'RECORDER_STOP',
    'OFFSCREEN_TEST',
  ]),
}));

function makeChrome() {
  return {
    storage: {
      local: {
        get: jest.fn(async () => ({})),
        set: jest.fn(async () => undefined),
        remove: jest.fn(async () => undefined),
      },
    },
    tabs: {
      query: jest.fn(),
      create: jest.fn(async () => ({})),
      remove: jest.fn(),
      update: jest.fn(),
      get: jest.fn(),
      sendMessage: jest.fn(),
      onRemoved: { addListener: jest.fn() },
    },
    scripting: { executeScript: jest.fn() },
    offscreen: { createDocument: jest.fn(), closeDocument: jest.fn(), hasDocument: jest.fn() },
    action: { setBadgeBackgroundColor: jest.fn(), setBadgeText: jest.fn() },
    runtime: {
      id: 'test-extension',
      getURL: jest.fn((path) => `chrome-extension://test/${path}`),
      sendMessage: jest.fn(),
      onMessage: { addListener: jest.fn() },
      onInstalled: { addListener: jest.fn() },
      onStartup: { addListener: jest.fn() },
    },
    windows: { update: jest.fn() },
    alarms: { create: jest.fn(), clear: jest.fn(), onAlarm: { addListener: jest.fn() } },
  };
}

beforeAll(async () => {
  global.chrome = makeChrome();
  ({ reconcileUnfinishedSessions } = await import('../../src/background.ts'));
  onRemovedListener = chrome.tabs.onRemoved.addListener.mock.calls[0][0];
});

beforeEach(() => {
  jest.clearAllMocks();
  serviceState = { recording: false, recordingId: null };
  getAllRecordings.mockResolvedValue([]);
  hasChunks.mockResolvedValue(false);
  clearInterruptedSessionSnapshot.mockReset();
  clearInterruptedSessionSnapshot.mockResolvedValue(true);
  getPersistedSessionSnapshot.mockClear();
  getPersistedSessionSnapshot.mockImplementation(async () => {
    const result = await chrome.storage.local.get('sessionSnapshot');
    return result.sessionSnapshot;
  });
  chrome.storage.local.get.mockResolvedValue({});
});

afterAll(() => {
  delete global.chrome;
});

it('leaves the current live recording untouched during periodic reconciliation', async () => {
  serviceState = { recording: true, recordingId: 'live-recording' };
  getAllRecordings.mockResolvedValue([{ id: 'live-recording', status: 'active' }]);
  chrome.storage.local.get.mockResolvedValue({
    sessionSnapshot: { recordingId: 'live-recording', status: 'recording' },
  });

  await reconcileUnfinishedSessions();

  expect(markRecordingRecoverable).not.toHaveBeenCalled();
  expect(chrome.storage.local.remove).not.toHaveBeenCalled();
  expect(chrome.tabs.create).not.toHaveBeenCalled();
});

it('preserves a recording that starts while the orphan scan is loading rows', async () => {
  getAllRecordings.mockImplementationOnce(async () => {
    serviceState = { recording: true, recordingId: 'new-live-recording' };
    return [{ id: 'new-live-recording', status: 'active' }];
  });

  await reconcileUnfinishedSessions();

  expect(markRecordingRecoverable).not.toHaveBeenCalled();
  expect(chrome.storage.local.remove).not.toHaveBeenCalled();
  expect(chrome.tabs.create).not.toHaveBeenCalled();
});

it('protects both sessions observed live during one orphan scan', async () => {
  serviceState = { recording: true, recordingId: 'old-live-recording' };
  getAllRecordings.mockImplementationOnce(async () => {
    serviceState = { recording: true, recordingId: 'new-live-recording' };
    return [
      { id: 'old-live-recording', status: 'active' },
      { id: 'new-live-recording', status: 'active' },
      { id: 'orphan-recording', status: 'active' },
    ];
  });

  await reconcileUnfinishedSessions();

  expect(markRecordingRecoverable).toHaveBeenCalledTimes(1);
  expect(markRecordingRecoverable).toHaveBeenCalledWith('orphan-recording');
  expect(markRecordingRecoverable).not.toHaveBeenCalledWith('old-live-recording');
  expect(markRecordingRecoverable).not.toHaveBeenCalledWith('new-live-recording');
});

it('does not clear a newer session snapshot after an interrupted snapshot was inspected', async () => {
  const interruptedSnapshot = {
    recordingId: 'interrupted-recording',
    status: 'recording',
    strategy: 'offscreen',
  };
  const newSnapshot = {
    recordingId: 'new-live-recording',
    status: 'recording',
    strategy: 'offscreen',
  };
  clearInterruptedSessionSnapshot.mockResolvedValueOnce(false);
  chrome.storage.local.get.mockResolvedValueOnce({ sessionSnapshot: interruptedSnapshot });
  getAllRecordings.mockImplementationOnce(async () => {
    // Model a START whose snapshot persistence completes while DB rows are
    // still being enumerated. The service mock remains idle here so this test
    // specifically exercises the inspected-snapshot re-read guard.
    chrome.storage.local.get.mockResolvedValue({ sessionSnapshot: newSnapshot });
    return [];
  });

  await reconcileUnfinishedSessions();

  expect(clearInterruptedSessionSnapshot).toHaveBeenCalledWith('interrupted-recording');
  expect(chrome.storage.local.remove).not.toHaveBeenCalledWith('sessionSnapshot');
  expect(hasChunks).not.toHaveBeenCalled();
  expect(chrome.tabs.create).not.toHaveBeenCalled();
});

it('prompts after recovering an orphan that has no session snapshot', async () => {
  getAllRecordings.mockResolvedValue([{ id: 'orphan-recording', status: 'active' }]);

  await reconcileUnfinishedSessions();

  expect(markRecordingRecoverable).toHaveBeenCalledWith('orphan-recording');
  expect(chrome.tabs.create).toHaveBeenCalledWith({
    url: 'chrome-extension://test/recovery.html',
  });
});

it('recovers and prompts for an interrupted persisted snapshot', async () => {
  hasChunks.mockResolvedValue(true);
  chrome.storage.local.get.mockResolvedValue({
    sessionSnapshot: { recordingId: 'interrupted-recording', status: 'recording' },
  });

  await reconcileUnfinishedSessions();

  expect(clearInterruptedSessionSnapshot).toHaveBeenCalledWith('interrupted-recording');
  expect(markRecordingRecoverable).toHaveBeenCalledWith('interrupted-recording');
  expect(chrome.tabs.create).toHaveBeenCalledTimes(1);
});

it('skips reconciling an active recording that still appears live after SW restart', async () => {
  chrome.offscreen.hasDocument.mockResolvedValueOnce(true);
  getAllRecordings.mockResolvedValue([
    { id: 'live-recording', status: 'active' },
    { id: 'orphan-recording', status: 'active' },
  ]);
  chrome.storage.local.get.mockResolvedValue({
    sessionSnapshot: {
      recordingId: 'live-recording',
      status: 'recording',
      strategy: 'offscreen',
      lastActivityAt: Date.now(),
    },
  });

  await reconcileUnfinishedSessions();

  expect(markRecordingRecoverable).toHaveBeenCalledTimes(1);
  expect(markRecordingRecoverable).toHaveBeenCalledWith('orphan-recording');
  expect(chrome.storage.local.remove).not.toHaveBeenCalledWith('sessionSnapshot');
  expect(chrome.tabs.create).not.toHaveBeenCalled();
});

it('registers a tab removed listener wired to TAB_CLOSING handling', async () => {
  await onRemovedListener(123, { isWindowClosing: false });

  expect(handleTabClosing).toHaveBeenCalledWith(123);
});

it('runs retirement cleanup even when no live snapshot exists', async () => {
  await reconcileUnfinishedSessions();
  expect(restoreSession).toHaveBeenCalled();
});

it('defers orphan recovery when canonical session metadata cannot be read', async () => {
  getPersistedSessionSnapshot.mockRejectedValueOnce(new Error('Storage unavailable'));
  getAllRecordings.mockResolvedValue([{ id: 'live-recording', status: 'active' }]);
  await expect(reconcileUnfinishedSessions()).rejects.toThrow();
  expect(markRecordingRecoverable).not.toHaveBeenCalled();
  expect(getAllRecordings).not.toHaveBeenCalled();
  expect(clearInterruptedSessionSnapshot).not.toHaveBeenCalled();
  expect(hasChunks).not.toHaveBeenCalled();
  expect(chrome.storage.local.remove).not.toHaveBeenCalled();
  expect(chrome.tabs.create).not.toHaveBeenCalled();
});

it('defers orphan recovery when capture liveness is unknown', async () => {
  getPersistedSessionSnapshot.mockResolvedValueOnce({
    recordingId: 'live-recording',
    status: 'recording',
    strategy: 'offscreen',
  });
  chrome.offscreen.hasDocument.mockRejectedValueOnce(new Error('Browser unavailable'));
  getAllRecordings.mockResolvedValue([{ id: 'live-recording', status: 'active' }]);
  await expect(reconcileUnfinishedSessions()).rejects.toThrow();
  expect(markRecordingRecoverable).not.toHaveBeenCalled();
  expect(getAllRecordings).not.toHaveBeenCalled();
  expect(clearInterruptedSessionSnapshot).not.toHaveBeenCalled();
  expect(hasChunks).not.toHaveBeenCalled();
  expect(chrome.storage.local.remove).not.toHaveBeenCalled();
  expect(chrome.tabs.create).not.toHaveBeenCalled();
});

it('halts destructive recovery when service restoration fails', async () => {
  chrome.storage.local.get.mockResolvedValue({
    sessionSnapshot: {
      recordingId: 'live-recording',
      status: 'recording',
      strategy: 'offscreen',
    },
  });
  chrome.offscreen.hasDocument.mockResolvedValueOnce(false);
  restoreSession.mockRejectedValueOnce(new Error('Session owner unavailable'));
  getAllRecordings.mockResolvedValue([{ id: 'orphan-recording', status: 'active' }]);

  await expect(reconcileUnfinishedSessions()).rejects.toThrow();

  expect(restoreSession).toHaveBeenCalled();
  expect(getAllRecordings).not.toHaveBeenCalled();
  expect(markRecordingRecoverable).not.toHaveBeenCalled();
  expect(clearInterruptedSessionSnapshot).not.toHaveBeenCalled();
  expect(hasChunks).not.toHaveBeenCalled();
  expect(chrome.storage.local.remove).not.toHaveBeenCalled();
  expect(chrome.tabs.create).not.toHaveBeenCalled();
});
