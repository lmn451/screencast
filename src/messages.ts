// Message type constants
export const MSG_START = 'START';
export const MSG_STOP = 'STOP';
export const MSG_GET_STATE = 'GET_STATE';
export const MSG_OFFSCREEN_STARTED = 'OFFSCREEN_STARTED';
export const MSG_OFFSCREEN_DATA = 'OFFSCREEN_DATA';
export const MSG_RECORDER_DATA = 'RECORDER_DATA';
export const MSG_RECORDER_STARTED = 'RECORDER_STARTED';
export const MSG_OFFSCREEN_START = 'OFFSCREEN_START';
export const MSG_OFFSCREEN_STOP = 'OFFSCREEN_STOP';
export const MSG_RECORDER_STOP = 'RECORDER_STOP';
export const MSG_TAB_CLOSING = 'TAB_CLOSING';
export const MSG_PREVIEW_READY = 'PREVIEW_READY';
export const MSG_OFFSCREEN_ERROR = 'OFFSCREEN_ERROR';
export const MSG_RECORDER_ERROR = 'RECORDER_ERROR';
export const MSG_OFFSCREEN_TEST = 'OFFSCREEN_TEST';
export const MSG_RECOVERY_DISCARD = 'RECOVERY_DISCARD';
export const MSG_HEARTBEAT = 'HEARTBEAT';
// Outbound (background → overlay content script, via chrome.tabs.sendMessage)
export const MSG_STATE_UPDATE = 'STATE_UPDATE';
export const MSG_OVERLAY_REMOVE = 'OVERLAY_REMOVE';

const RECORDING_MODES = ['tab', 'window', 'screen'] as const;
// Status values of the recording machine (src/machines/recordingMachine.ts).
export const RECORDING_STATUSES = [
  'idle',
  'starting',
  'recording',
  'stopping',
  'saved',
  'failed',
  'recoverable',
] as const;
export type RecordingMode = (typeof RECORDING_MODES)[number];
export type RecordingStatus = (typeof RECORDING_STATUSES)[number];
// Messages the background broadcasts via chrome.runtime.sendMessage to other
// extension contexts (offscreen document, recorder tab). The background's own
// onMessage listener also receives them and must not respond, otherwise it can
// win the sendResponse race and mask the target context's real acknowledgement.
export const OUTBOUND_CONTROL_MESSAGES = new Set([
  MSG_OFFSCREEN_START,
  MSG_OFFSCREEN_STOP,
  MSG_RECORDER_STOP,
  MSG_OFFSCREEN_TEST,
]);

/** Structured error payload produced by src/error-codes.js createError(). */
export interface StructuredError {
  ok: false;
  code: string;
  userMessage: string;
  technicalMessage: string;
  retryable: boolean;
  correlationId: string | null;
}
type Values = { string: string; boolean: boolean; number: number; object: StructuredError };
type Field = readonly [string, keyof Values | undefined, (readonly string[])?];
export interface MessageSchema {
  required: readonly Field[];
  optional: readonly Field[];
}
// Message schemas: required + optional fields per type (typed for strict validation)
export const schemas = {
  [MSG_START]: {
    required: [
      ['type', 'string'],
      ['mode', 'string', RECORDING_MODES],
    ],
    optional: [
      ['mic', 'boolean'],
      ['systemAudio', 'boolean'],
      ['bestQuality', 'boolean'],
    ],
  },
  [MSG_STOP]: {
    required: [['type', 'string']],
    optional: [],
  },
  [MSG_GET_STATE]: {
    required: [['type', 'string']],
    optional: [],
  },
  [MSG_OFFSCREEN_STARTED]: {
    required: [
      ['type', 'string'],
      ['recordingId', 'string'],
    ],
    optional: [['strategy', 'string']],
  },
  [MSG_OFFSCREEN_DATA]: {
    required: [
      ['type', 'string'],
      ['recordingId', 'string'],
      ['mimeType', 'string'],
    ],
    optional: [],
  },
  [MSG_RECORDER_DATA]: {
    required: [
      ['type', 'string'],
      ['recordingId', 'string'],
      ['mimeType', 'string'],
    ],
    optional: [],
  },
  [MSG_RECORDER_STARTED]: {
    required: [
      ['type', 'string'],
      ['recordingId', 'string'],
    ],
    optional: [['strategy', 'string']],
  },
  [MSG_OFFSCREEN_START]: {
    required: [
      ['type', 'string'],
      ['mode', 'string', RECORDING_MODES],
      ['recordingId', 'string'],
      ['includeAudio', 'boolean'],
    ],
    optional: [
      ['targetTabId', 'number'],
      ['bestQuality', 'boolean'],
    ],
  },
  [MSG_OFFSCREEN_STOP]: {
    required: [['type', 'string']],
    optional: [],
  },
  [MSG_RECORDER_STOP]: {
    required: [['type', 'string']],
    optional: [],
  },
  [MSG_TAB_CLOSING]: {
    required: [
      ['type', 'string'],
      ['tabId', 'number'],
    ],
    optional: [],
  },
  [MSG_PREVIEW_READY]: {
    required: [['type', 'string']],
    optional: [['recordingId', 'string']],
  },
  [MSG_OFFSCREEN_ERROR]: {
    required: [
      ['type', 'string'],
      ['error', 'object'],
      ['recordingId', 'string'],
    ],
    optional: [['code', 'string']],
  },
  [MSG_RECORDER_ERROR]: {
    required: [
      ['type', 'string'],
      ['error', 'object'],
      ['recordingId', 'string'],
    ],
    optional: [['code', 'string']],
  },
  [MSG_OFFSCREEN_TEST]: {
    required: [['type', 'string']],
    optional: [],
  },
  [MSG_RECOVERY_DISCARD]: {
    required: [
      ['type', 'string'],
      ['recordingId', 'string'],
    ],
    optional: [],
  },
  [MSG_HEARTBEAT]: {
    required: [
      ['type', 'string'],
      ['recordingId', 'string'],
    ],
    optional: [],
  },
  // Outbound: background → overlay content script (chrome.tabs.sendMessage).
  // Never arrive at the background's onMessage listener, but live in the same
  // registry so every message type in the extension has exactly one contract.
  [MSG_STATE_UPDATE]: {
    required: [
      ['type', 'string'],
      ['status', 'string', RECORDING_STATUSES],
    ],
    optional: [],
  },
  [MSG_OVERLAY_REMOVE]: {
    required: [['type', 'string']],
    optional: [],
  },
  // Catch-all entry for unknown types with '*' field wildcard
  UNKNOWN: {
    required: [],
    optional: [['*', undefined]], // '*' = catch-all for unknown fields
  },
} as const satisfies Record<string, MessageSchema>;

// Infer each payload from the same field descriptors used at runtime.
type Fields<F extends readonly Field[]> = {
  [P in F[number] as P[0]]: P extends readonly [string, 'string', readonly (infer V)[]]
    ? V
    : P[1] extends keyof Values
    ? Values[P[1]]
    : unknown;
};
type Registry = typeof schemas;
export type MessageType = Exclude<keyof Registry, 'UNKNOWN'>;

export function getMessageSchema(type: unknown): MessageSchema | undefined {
  if (typeof type !== 'string' || type === 'UNKNOWN' || !Object.hasOwn(schemas, type))
    return undefined;
  return schemas[type as MessageType];
}

export type MessageOfType<T extends MessageType> = { type: T } & Fields<Registry[T]['required']> &
  Partial<Fields<Registry[T]['optional']>>;
export type ExtensionMessage = { [K in MessageType]: MessageOfType<K> }[MessageType];
type MessageFields<T extends MessageType> = Omit<MessageOfType<T>, 'type'>;
type MessageFieldArgument<T extends MessageType> = keyof MessageFields<T> extends never
  ? Record<string, never>
  : MessageFields<T>;

function isStructuredError(value: unknown): value is StructuredError {
  if (!value || typeof value !== 'object') return false;
  const error = value as Record<string, unknown>;
  return (
    error.ok === false &&
    typeof error.code === 'string' &&
    typeof error.userMessage === 'string' &&
    typeof error.technicalMessage === 'string' &&
    typeof error.retryable === 'boolean' &&
    (error.correlationId === null || typeof error.correlationId === 'string')
  );
}

export function validateMessageStrict(message: unknown, schema?: MessageSchema) {
  if (!message || typeof message !== 'object')
    return { valid: false, errors: ['Message is not an object'] };
  if (!('type' in message) || !message.type)
    return { valid: false, errors: ['Message missing type field'] };
  if (!schema) return { valid: false, errors: [`Unknown message type: ${message.type}`] };
  const payload = message as Record<string, unknown>;
  const errors: string[] = [];
  const allowed = new Set<string>();
  for (const group of ['required', 'optional'] as const) {
    for (const [field, kind, choices] of schema[group]) {
      allowed.add(field);
      const value = payload[field];
      if (field === '*') continue;
      const label = group === 'required' ? 'Field' : 'Optional field';
      if (value === undefined) {
        if (group === 'required') errors.push(`Missing required field: ${field}`);
      } else if (kind && typeof value !== kind) {
        errors.push(`${label} '${field}' must be type '${kind}', got '${typeof value}'`);
      } else if (kind === 'object' && !isStructuredError(value)) {
        errors.push(`Invalid structured error: ${field}`);
      } else if (choices && !choices.some((choice) => choice === value)) {
        errors.push(`${label} '${field}' must be one of: ${choices.join(', ')}`);
      }
    }
  }
  if (!allowed.has('*')) {
    for (const key of Object.keys(message))
      if (!allowed.has(key)) errors.push(`Unknown field: ${key}`);
  }
  return { valid: !errors.length, errors };
}

export function validateMessage(message: unknown, schema?: MessageSchema | null) {
  const result = validateMessageStrict(message, schema ?? undefined);
  if (!schema && message && typeof message === 'object' && 'type' in message && message.type)
    return { ...result, valid: true };
  return result;
}

/**
 * Build an outbound message, validated against its schema at the send site.
 * Throws on contract violations. `undefined` field values are omitted.
 * The second argument is required whenever the message type has required fields.
 */
export function buildMessage<T extends MessageType>(
  ...args: Record<string, never> extends MessageFields<T>
    ? [type: T, fields?: MessageFieldArgument<T>]
    : [type: T, fields: MessageFieldArgument<T>]
): MessageOfType<T>;
export function buildMessage(type: MessageType, fields: Record<string, unknown> = {}) {
  const message: Record<string, unknown> = { type };
  for (const [key, value] of Object.entries(fields)) {
    if (key === 'type') throw new Error('Cannot override message type');
    if (value !== undefined) message[key] = value;
  }
  const schema = getMessageSchema(type);
  const { valid, errors } = validateMessageStrict(message, schema);
  if (!valid) throw new Error(`buildMessage(${type}): ${errors.join(', ')}`);
  return message;
}
