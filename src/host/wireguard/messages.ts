/** Wire layout of the WireGuard messages a client sends or reads (whitepaper section 5.4). Each starts with a type
 *  byte and three zero bytes; integers are little-endian. */

import { AEAD_TAG_LENGTH, KEY_LENGTH, MAC_LENGTH, MessageType, TIMESTAMP_LENGTH } from "./constants";

const TYPE_FIELD_LENGTH = 4;
const INDEX_LENGTH = 4;

const INITIATION_EPHEMERAL_OFFSET = TYPE_FIELD_LENGTH + INDEX_LENGTH;
const INITIATION_STATIC_OFFSET = INITIATION_EPHEMERAL_OFFSET + KEY_LENGTH;
const INITIATION_TIMESTAMP_OFFSET = INITIATION_STATIC_OFFSET + KEY_LENGTH + AEAD_TAG_LENGTH;
export const INITIATION_MAC1_OFFSET = INITIATION_TIMESTAMP_OFFSET + TIMESTAMP_LENGTH + AEAD_TAG_LENGTH;
export const INITIATION_MAC2_OFFSET = INITIATION_MAC1_OFFSET + MAC_LENGTH;

const RESPONSE_EPHEMERAL_OFFSET = TYPE_FIELD_LENGTH + 2 * INDEX_LENGTH;
const RESPONSE_EMPTY_OFFSET = RESPONSE_EPHEMERAL_OFFSET + KEY_LENGTH;
export const RESPONSE_MAC1_OFFSET = RESPONSE_EMPTY_OFFSET + AEAD_TAG_LENGTH;
export const RESPONSE_MAC2_OFFSET = RESPONSE_MAC1_OFFSET + MAC_LENGTH;

const COOKIE_NONCE_OFFSET = TYPE_FIELD_LENGTH + INDEX_LENGTH;
const COOKIE_CIPHERTEXT_OFFSET = COOKIE_NONCE_OFFSET + 24;

const TRANSPORT_COUNTER_OFFSET = TYPE_FIELD_LENGTH + INDEX_LENGTH;

const dataView = (bytes: Uint8Array): DataView => new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);

/** The message type, or null when the reserved bytes are not zero or the datagram is too short to say. */
export const messageTypeOf = (datagram: Uint8Array): number | null => {
  const hasZeroReserved = datagram[1] === 0 && datagram[2] === 0 && datagram[3] === 0;
  return datagram.byteLength >= TYPE_FIELD_LENGTH && hasZeroReserved ? (datagram[0] ?? null) : null;
};

/** The receiver index of a response, cookie reply or transport message: the index this client chose. */
export const receiverIndexOf = (message: Uint8Array): number => {
  const offset = message[0] === MessageType.response ? TYPE_FIELD_LENGTH + INDEX_LENGTH : TYPE_FIELD_LENGTH;
  return dataView(message).getUint32(offset, true);
};

export interface InitiationFields {
  readonly senderIndex: number;
  readonly ephemeral: Uint8Array;
  readonly encryptedStatic: Uint8Array;
  readonly encryptedTimestamp: Uint8Array;
}

/** Returns the initiation with mac1 and mac2 still zero. */
export const encodeInitiation = (fields: InitiationFields): Uint8Array => {
  const message = new Uint8Array(INITIATION_MAC2_OFFSET + MAC_LENGTH);
  message[0] = MessageType.initiation;
  dataView(message).setUint32(TYPE_FIELD_LENGTH, fields.senderIndex, true);
  message.set(fields.ephemeral, INITIATION_EPHEMERAL_OFFSET);
  message.set(fields.encryptedStatic, INITIATION_STATIC_OFFSET);
  message.set(fields.encryptedTimestamp, INITIATION_TIMESTAMP_OFFSET);
  return message;
};

export interface ResponseFields {
  readonly senderIndex: number;
  readonly ephemeral: Uint8Array;
  readonly encryptedNothing: Uint8Array;
}

export const decodeResponse = (message: Uint8Array): ResponseFields => ({
  senderIndex: dataView(message).getUint32(TYPE_FIELD_LENGTH, true),
  ephemeral: message.subarray(RESPONSE_EPHEMERAL_OFFSET, RESPONSE_EMPTY_OFFSET),
  encryptedNothing: message.subarray(RESPONSE_EMPTY_OFFSET, RESPONSE_MAC1_OFFSET),
});

export interface CookieReplyFields {
  readonly nonce: Uint8Array;
  readonly encryptedCookie: Uint8Array;
}

export const decodeCookieReply = (message: Uint8Array): CookieReplyFields => ({
  nonce: message.subarray(COOKIE_NONCE_OFFSET, COOKIE_CIPHERTEXT_OFFSET),
  encryptedCookie: message.subarray(COOKIE_CIPHERTEXT_OFFSET),
});

export const transportCounterOf = (message: Uint8Array): number => {
  const view = dataView(message);
  const low = view.getUint32(TRANSPORT_COUNTER_OFFSET, true);
  const high = view.getUint32(TRANSPORT_COUNTER_OFFSET + 4, true);
  return high * 2 ** 32 + low;
};

/** Writes the transport header (type, receiver index, counter) in front of `ciphertextLength` bytes of room. */
export const allocateTransport = (receiverIndex: number, counter: number, ciphertextLength: number): Uint8Array => {
  const message = new Uint8Array(TRANSPORT_COUNTER_OFFSET + 8 + ciphertextLength);
  const view = dataView(message);
  message[0] = MessageType.transportData;
  view.setUint32(TYPE_FIELD_LENGTH, receiverIndex, true);
  view.setUint32(TRANSPORT_COUNTER_OFFSET, counter >>> 0, true);
  view.setUint32(TRANSPORT_COUNTER_OFFSET + 4, Math.floor(counter / 2 ** 32), true);
  return message;
};
