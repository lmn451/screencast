import { finishRecording, createRecordingStub, RECORDING_STATUS } from '../lib/recording.js';
import { createLogger } from '../logger.js';
import {
  createMediaRecorder,
  applyContentHints,
  combineStreams,
  waitForCombinedStreamReady,
  cleanupCombinedStream,
  setupAutoStop,
  getDisplayVideoConstraints,
  CHUNK_INTERVAL_MS,
  BEST_QUALITY_VIDEO_BITS_PER_SECOND,
} from '../lib/media-recorder-utils.js';
import { createError, CODES } from '../error-codes.js';
import {
  MSG_RECORDER_STARTED,
  MSG_RECORDER_DATA,
  MSG_RECORDER_ERROR,
  MSG_RECORDER_STOP,
  MSG_HEARTBEAT,
  buildMessage,
} from '../messages.js';

const logger = createLogger('Recorder');

// Global error handlers
globalThis.addEventListener('unhandledrejection', (event) => {
  logger.error('Unhandled Rejection:', event.reason);
});
globalThis.addEventListener('error', (event) => {
  logger.error('Uncaught Exception:', event.error || event.message);
});

function getQueryParam(name) {
  const url = new URL(location.href);
  return url.searchParams.get(name);
}

// Validate UUID format for security
function isValidUUID(str) {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(str);
}

let mediaStream = null;
let mediaRecorder = null;
let recordingId = null;
let heartbeatTimer = null;

// Heartbeat cadence. MV3 terminates the background service worker after ~30s
// of inactivity, wiping its in-memory recording state even though this page
// keeps capturing. Pinging every 20s keeps the SW awake for the whole recording
// and doubles as the post-restart session-recovery trigger.
const HEARTBEAT_INTERVAL_MS = 20_000;

function startHeartbeat() {
  stopHeartbeat();
  heartbeatTimer = setInterval(() => {
    chrome.runtime.sendMessage(buildMessage(MSG_HEARTBEAT, { recordingId })).catch((error) => {
      logger.warn('Heartbeat send failed (non-fatal):', error);
    });
  }, HEARTBEAT_INTERVAL_MS);
}

function stopHeartbeat() {
  if (heartbeatTimer) {
    clearInterval(heartbeatTimer);
    heartbeatTimer = null;
  }
}

async function notifyRecorderStartError(captureError, isPermissionDenied) {
  try {
    const payload = createError(
      isPermissionDenied ? CODES.SCREEN_PERMISSION_DENIED : CODES.SCREEN_PERMISSION_CANCELLED,
      isPermissionDenied
        ? 'Screen capture permission was denied. Please allow access and try again.'
        : 'Failed to start screen capture: ' + (captureError.message || captureError),
      captureError.message || String(captureError)
    );
    await chrome.runtime.sendMessage(
      buildMessage(MSG_RECORDER_ERROR, { error: payload, recordingId })
    );
  } catch (sendErr) {
    logger.error('Failed to send RECORDER_ERROR to background:', sendErr);
  }
}

async function requestDisplayStream(wantSys, bestQuality, status, startBtn) {
  try {
    return await navigator.mediaDevices.getDisplayMedia({
      video: getDisplayVideoConstraints(bestQuality),
      audio: wantSys, // only ask for system audio if requested
    });
  } catch (captureError) {
    const isPermissionDenied =
      captureError.name === 'NotAllowedError' || captureError.name === 'AbortError';
    if (isPermissionDenied) {
      alert('ScreenSilo: Screen capture permission was denied. Please allow access and try again.');
      status.textContent = 'Screen capture permission denied.';
    } else {
      alert(
        'ScreenSilo: Failed to start screen capture: ' + (captureError.message || captureError)
      );
      status.textContent = 'Failed to capture screen: ' + captureError.message;
    }
    await notifyRecorderStartError(captureError, isPermissionDenied);
    logger.error('getDisplayMedia failed:', captureError);
    startBtn.classList.remove('hidden');
    return null;
  }
}

/**
 * Attempt to save partial recording data before unload.
 * Best-effort only: `beforeunload` is not guaranteed to run/complete before the
 * document is torn down. Real durability comes from the 1s periodic chunk saves
 * and the start-time metadata stub, not from this handler.
 */
function attemptPartialSave() {
  const streamAtUnload = mediaStream;
  if (mediaRecorder && mediaRecorder.state !== 'inactive') {
    logger.log('Attempting partial save before unload');
    try {
      if (mediaRecorder.state === 'recording') {
        mediaRecorder.requestData();
      }
      mediaRecorder.stop();
    } catch (err) {
      logger.warn('Partial save failed:', err);
    }
  }

  // A mixed stream owns the original screen/microphone audio tracks and its
  // AudioContext. Release those resources even when the document is closing
  // before MediaRecorder's asynchronous stop callback can run.
  if (streamAtUnload) {
    void cleanupCombinedStream(streamAtUnload).catch((err) => {
      logger.warn('Failed to clean up mixed audio before unload:', err);
    });
  }
}

// Save partial data on unexpected document close
globalThis.addEventListener('beforeunload', attemptPartialSave);

async function start() {
  if (mediaRecorder && mediaRecorder.state !== 'inactive') return;

  const _mode = getQueryParam('mode') || 'tab';
  void _mode;
  recordingId = getQueryParam('id');
  const wantMic = getQueryParam('mic') === '1';
  const wantSys = getQueryParam('sys') === '1';
  const bestQuality = getQueryParam('best') === '1';

  const status = document.getElementById('status');
  const preview = document.getElementById('preview');
  const startBtn = document.getElementById('start');
  const stopBtn = document.getElementById('stop');

  if (!status || !preview || !startBtn || !stopBtn) {
    logger.error('Required DOM elements not found');
    alert('ScreenSilo: Recorder page failed to load properly. Please close and try again.');
    return;
  }

  let displayStream = null;
  let micStream = null;

  try {
    // Validate recording ID
    if (!recordingId || !isValidUUID(recordingId)) {
      throw new Error('Invalid recording ID');
    }

    status.textContent = 'Requesting screen capture…';
    startBtn.classList.add('hidden');
    // 1. Request screen share (requires user gesture, if auto-start fails this needs a button click)
    displayStream = await requestDisplayStream(wantSys, bestQuality, status, startBtn);
    if (!displayStream) return;

    // Apply content hints to screen stream
    applyContentHints(displayStream, { hasSystemAudio: wantSys });

    // 2. Request microphone separately if needed
    if (wantMic) {
      status.textContent = 'Requesting microphone…';
      try {
        micStream = await navigator.mediaDevices.getUserMedia({
          audio: {
            echoCancellation: true,
            noiseSuppression: true,
            autoGainControl: true,
          },
        });
        // Apply content hints for voice
        applyContentHints(micStream, { hasMicrophone: true });
        logger.log('Microphone stream obtained.');
      } catch (e) {
        logger.warn('Mic request failed, proceeding without mic:', e);
        const isMicDenied = e.name === 'NotAllowedError' || e.name === 'NotFoundError';
        const micMsg = isMicDenied
          ? 'Microphone permission denied. Recording without mic.'
          : 'Microphone request failed. Recording without mic.';
        alert('ScreenSilo: ' + micMsg);
        status.textContent = micMsg;
      }
    }

    mediaStream = combineStreams({ displayStream, micStream });
    // A newly-created AudioContext is allowed to begin suspended. Do not let
    // MediaRecorder start until the mixer is running, or a successful-looking
    // recording could contain silence. Resume failures propagate to the
    // startup cleanup path instead of falling back to a single audio source.
    await waitForCombinedStreamReady(mediaStream);
    preview.srcObject = mediaStream;
    preview.classList.remove('hidden');
    stopBtn.classList.remove('hidden');

    // Create recorder with standard handlers
    const recorderCallbacks = {
      onStart: () => {
        logger.log('Recording started');
      },
      onStop: async (mimeType, duration, totalSize, extra) => {
        const failedChunks = extra?.failedChunks ?? 0;
        let status = RECORDING_STATUS.SAVED;

        try {
          // Determine recording status based on chunk save results
          if (totalSize === 0) {
            status = RECORDING_STATUS.FAILED;
          } else if (failedChunks > 0) {
            status = failedChunks > 5 ? RECORDING_STATUS.FAILED : RECORDING_STATUS.PARTIAL;
            logger.warn(`Recording finished with ${failedChunks} failed chunks, status: ${status}`);
          }

          // Finish recording in DB
          await finishRecording(recordingId, mimeType, duration, totalSize, status);
          if (totalSize === 0) throw new Error('No recording data was saved.');
          logger.log('Finished recording in DB');

          await chrome.runtime.sendMessage(
            buildMessage(MSG_RECORDER_DATA, { recordingId, mimeType })
          );
        } catch (dbError) {
          logger.error('Failed to finish recording in DB:', dbError);
          const structuredError = createError(
            CODES.SAVE_FAILED,
            'Failed to save recording',
            dbError.message || String(dbError)
          );
          await chrome.runtime.sendMessage(
            buildMessage(MSG_RECORDER_ERROR, { error: structuredError, recordingId })
          );
          alert('Failed to save recording: ' + dbError.message);
          return;
        } finally {
          stopHeartbeat();
          try {
            await cleanupCombinedStream(mediaStream);
          } catch (e) {
            logger.log('Error stopping tracks (non-fatal):', e);
          }
          mediaStream = null;
          mediaRecorder = null;
          window.close();
        }
      },
      onError: (e) => {
        logger.error('MediaRecorder error:', e);
      },
    };
    const recordingOptions = {
      videoBitsPerSecond: bestQuality ? BEST_QUALITY_VIDEO_BITS_PER_SECOND : undefined,
    };
    const { recorder } = createMediaRecorder(
      mediaStream,
      recordingId,
      recorderCallbacks,
      recordingOptions
    );

    mediaRecorder = recorder;

    // Write the start-time metadata stub now that the mimeType/codec is known,
    // so a mid-recording crash still leaves a recoverable row. Non-fatal on failure.
    try {
      await createRecordingStub(recordingId, recorder.mimeType);
    } catch (stubErr) {
      logger.warn('Failed to write recording stub (non-fatal):', stubErr);
    }

    // Auto-stop when screen sharing ends
    setupAutoStop(mediaStream, mediaRecorder);

    mediaRecorder.start(CHUNK_INTERVAL_MS);
    startHeartbeat();
    try {
      await chrome.runtime.sendMessage(buildMessage(MSG_RECORDER_STARTED, { recordingId }));
    } catch (e) {
      logger.warn('Failed to send RECORDER_STARTED message, continuing anyway:', e);
    }
    status.textContent = 'Recording…';
    stopBtn.focus();
  } catch (e) {
    const details =
      e && typeof e === 'object' ? `${e.name || 'DOMException'}: ${e.message || e}` : String(e);
    status.textContent =
      'Failed to start: ' + details + '. Ensure this tab is focused and click Start again.';
    logger.error('start failed:', {
      name: e?.name,
      message: e?.message,
      toString: e?.toString?.(),
    });
    // Mixer construction/resume failures happen after display capture has
    // succeeded, so they do not pass through requestDisplayStream's error
    // notification. Report them here with the active recording ID so the
    // background lifecycle can leave `starting` immediately.
    if (recordingId && isValidUUID(recordingId)) {
      await notifyRecorderStartError(e, false);
    }
    // Stop any acquired capture tracks so a failure in recorder creation/start
    // doesn't leak the screen-share/mic indicator.
    stopHeartbeat();
    try {
      await cleanupCombinedStream(mediaStream);
    } catch (cleanupErr) {
      logger.log('Error cleaning up combined stream after failed start (non-fatal):', cleanupErr);
    }
    try {
      displayStream?.getTracks().forEach((t) => t.stop());
    } catch (stopErr) {
      logger.log('Error stopping display stream tracks after failed start (non-fatal):', stopErr);
    }
    try {
      micStream?.getTracks().forEach((t) => t.stop());
    } catch (stopErr) {
      logger.log('Error stopping mic stream tracks after failed start (non-fatal):', stopErr);
    }
    mediaStream = null;
    mediaRecorder = null;
    alert('ScreenSilo: Recording failed to start — ' + details);
    startBtn.classList.remove('hidden');
  }
}

async function stop() {
  if (mediaRecorder && mediaRecorder.state !== 'inactive') {
    if (mediaRecorder.state === 'recording') mediaRecorder.requestData();
    mediaRecorder.stop();
  }
}

window.addEventListener('DOMContentLoaded', () => {
  document.getElementById('start').addEventListener('click', start, { once: false });
  document.getElementById('stop').addEventListener('click', stop);

  // Auto-start recording (mic mode is triggered from popup → background)
  const startBtn = document.getElementById('start');
  startBtn.classList.add('hidden');
  start().catch((err) => {
    // If auto-start fails (e.g., user gesture required), show the button
    startBtn.classList.remove('hidden');
    document.getElementById('status').textContent = 'Auto-start failed. Click Start to begin.';
    logger.error('Auto-start failed:', err);
  });
});

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (sender.id !== chrome.runtime.id) return false;
  if (message.type !== MSG_RECORDER_STOP) {
    return false;
  }

  (async () => {
    if (message.type === MSG_RECORDER_STOP) {
      try {
        await stop();
        sendResponse({ ok: true });
      } catch (e) {
        sendResponse({ ok: false, error: String(e) });
      }
    }
  })();
  return true;
});
