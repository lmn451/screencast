import { finishRecording, RECORDING_STATUS } from './recording.js';
import { CODES, createError } from '../error-codes.js';
import {
  buildMessage,
  MSG_OFFSCREEN_DATA,
  MSG_OFFSCREEN_ERROR,
  MSG_RECORDER_DATA,
  MSG_RECORDER_ERROR,
  type ExtensionMessage,
} from '../messages.js';
import type { RecordingStrategy } from '../machines/types.js';
import { createLogger } from '../logger.js';

const logger = createLogger('Recording');

function recordingStatus(size: number, failedChunks: number) {
  if (!size || failedChunks > 5) return RECORDING_STATUS.FAILED;
  return failedChunks ? RECORDING_STATUS.PARTIAL : RECORDING_STATUS.SAVED;
}

export async function finalizeRecording(
  strategy: RecordingStrategy,
  recordingId: string,
  mimeType: string,
  duration: number,
  size: number,
  { failedChunks = 0 } = {}
): Promise<string | null> {
  let message: ExtensionMessage;
  let failure: string | null = null;
  try {
    await finishRecording(
      recordingId,
      mimeType,
      duration,
      size,
      recordingStatus(size, failedChunks)
    );
    if (!size) throw new Error('No recording data was saved.');
    const type = strategy === 'page' ? MSG_RECORDER_DATA : MSG_OFFSCREEN_DATA;
    message = buildMessage(type, { recordingId, mimeType });
  } catch (cause) {
    failure = cause instanceof Error ? cause.message : String(cause);
    logger.error('Failed to save recording:', cause);
    const error = createError(CODES.SAVE_FAILED, 'Failed to save recording', failure);
    const fields = { recordingId, error };
    message =
      strategy === 'page'
        ? buildMessage(MSG_RECORDER_ERROR, fields)
        : buildMessage(MSG_OFFSCREEN_ERROR, { ...fields, code: CODES.SAVE_FAILED });
  }
  // Losing the response channel cannot undo an IndexedDB commit.
  try {
    await chrome.runtime.sendMessage(message);
  } catch (cause) {
    logger.error('Failed to deliver recording result:', cause);
  }
  return failure;
}
