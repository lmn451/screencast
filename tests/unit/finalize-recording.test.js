import { jest } from '@jest/globals';
import { setupIndexedDB, clearDatabase, teardownIndexedDB } from '../lib/indexeddb-mock.js';
import { getRecording } from '../../src/lib/recording.js';
import { finalizeRecording } from '../../src/lib/finalize-recording.js';

const id = '550e8400-e29b-41d4-a716-446655440000';
beforeEach(async () => {
  setupIndexedDB();
  await clearDatabase();
  global.chrome = { runtime: { sendMessage: jest.fn() } };
});
afterEach(() => {
  teardownIndexedDB();
  delete global.chrome;
});

it.each([
  ['page', 'RECORDER'],
  ['offscreen', 'OFFSCREEN'],
])('reports an empty %s recording as failed', async (strategy, prefix) => {
  expect(await finalizeRecording(strategy, id, 'video/webm', 100, 0)).toMatch(/No recording data/);
  expect((await getRecording(id)).status).toBe('failed');
  expect(chrome.runtime.sendMessage).toHaveBeenCalledWith(
    expect.objectContaining({
      type: prefix + '_ERROR',
      recordingId: id,
      error: expect.objectContaining({ ok: false }),
    })
  );
});

it.each([
  [0, 'saved'],
  [1, 'partial'],
  [5, 'partial'],
  [6, 'failed'],
])(
  'preserves the save status after a lost response with %i failed chunks',
  async (failedChunks, status) => {
    chrome.runtime.sendMessage.mockRejectedValue(new Error('Channel closed'));
    expect(await finalizeRecording('page', id, 'video/webm', 100, 42, { failedChunks })).toBeNull();
    expect((await getRecording(id)).status).toBe(status);
    expect(chrome.runtime.sendMessage).toHaveBeenCalledTimes(1);
    expect(chrome.runtime.sendMessage).toHaveBeenCalledWith({
      type: 'RECORDER_DATA',
      recordingId: id,
      mimeType: 'video/webm',
    });
  }
);
