/* ChaCha20-Poly1305 (RFC 8439), compiled to WebAssembly by scripts/build-chacha20poly1305-wasm.ts and loaded by
 * chacha20poly1305.ts. There is no libc and no allocator: JavaScript writes the key, nonce, associated data and
 * message into the memory above __heap_base, and seal and open work on the message in place. */

#include <stdint.h>

#define EXPORT(name) __attribute__((export_name(name)))

#define KEY_LENGTH 32
#define NONCE_LENGTH 12
#define TAG_LENGTH 16
#define BLOCK_LENGTH 64

/* WebAssembly is little-endian and allows unaligned access, so these compile to single loads and stores */
static inline uint32_t load32(const uint8_t *bytes) {
  uint32_t value;
  __builtin_memcpy(&value, bytes, sizeof value);
  return value;
}

static inline void store32(uint8_t *bytes, uint32_t value) { __builtin_memcpy(bytes, &value, sizeof value); }

static inline void store64(uint8_t *bytes, uint64_t value) { __builtin_memcpy(bytes, &value, sizeof value); }

/* The ChaCha20 state (RFC 8439 section 2.3); chacha20_block takes the block counter, word 12, separately */
static void chacha20_init(uint32_t state[16], const uint8_t key[KEY_LENGTH], const uint8_t nonce[NONCE_LENGTH]) {
  /* "expand 32-byte k" */
  state[0] = 0x61707865;
  state[1] = 0x3320646e;
  state[2] = 0x79622d32;
  state[3] = 0x6b206574;

  for (int i = 0; i < 8; i++) {
    state[4 + i] = load32(key + 4 * i);
  }

  state[12] = 0;

  for (int i = 0; i < 3; i++) {
    state[13 + i] = load32(nonce + 4 * i);
  }
}

#define ROTL32(x, n) (((x) << (n)) | ((x) >> (32 - (n))))

#define QUARTER_ROUND(a, b, c, d)                                                                                     \
  (a += b, d = ROTL32(d ^ a, 16), c += d, b = ROTL32(b ^ c, 12), a += b, d = ROTL32(d ^ a, 8), c += d,               \
   b = ROTL32(b ^ c, 7))

/* Block `counter` of the key stream. Inlined into a caller that keeps `block` to itself, its words stay in locals.
 * (Four blocks at once in SIMD lanes ran a third slower in Bun's JavaScriptCore.) */
static inline void chacha20_block(const uint32_t state[16], uint32_t counter, uint32_t block[16]) {
  uint32_t x[16];

  for (int i = 0; i < 16; i++) {
    x[i] = state[i];
  }

  x[12] = counter;

  for (int i = 0; i < 10; i++) {
    QUARTER_ROUND(x[0], x[4], x[8], x[12]);
    QUARTER_ROUND(x[1], x[5], x[9], x[13]);
    QUARTER_ROUND(x[2], x[6], x[10], x[14]);
    QUARTER_ROUND(x[3], x[7], x[11], x[15]);
    QUARTER_ROUND(x[0], x[5], x[10], x[15]);
    QUARTER_ROUND(x[1], x[6], x[11], x[12]);
    QUARTER_ROUND(x[2], x[7], x[8], x[13]);
    QUARTER_ROUND(x[3], x[4], x[9], x[14]);
  }

  for (int i = 0; i < 16; i++) {
    block[i] = x[i] + (i == 12 ? counter : state[i]);
  }
}

/* The last partial block: its key stream goes through memory, to be read byte by byte */
__attribute__((noinline)) static void chacha20_xor_tail(const uint32_t state[16], uint32_t counter, uint8_t *data,
                                                       uint32_t length) {
  uint32_t block[16];
  chacha20_block(state, counter, block);
  const uint8_t *key_stream = (const uint8_t *)block;

  for (uint32_t i = 0; i < length; i++) {
    data[i] ^= key_stream[i];
  }
}

/* Encrypts or decrypts in place with the key stream from block `counter` on */
static void chacha20_xor(const uint32_t state[16], uint32_t counter, uint8_t *data, uint32_t length) {
  for (; length >= BLOCK_LENGTH; length -= BLOCK_LENGTH, data += BLOCK_LENGTH, counter++) {
    uint32_t block[16];
    chacha20_block(state, counter, block);

    for (int i = 0; i < 16; i++) {
      store32(data + 4 * i, load32(data + 4 * i) ^ block[i]);
    }
  }

  if (length > 0) {
    chacha20_xor_tail(state, counter, data, length);
  }
}

/* Poly1305 in five 26-bit limbs (after Andrew Moon's poly1305-donna-32): WebAssembly multiplies 32 by 32 bits
 * into 64 natively, while a 64-bit limb's 128-bit product would take a library call */
typedef struct {
  uint32_t r[5];
  uint32_t h[5];
  uint32_t s[4];
} poly1305;

static void poly1305_init(poly1305 *mac, const uint8_t key[32]) {
  /* r &= 0x0ffffffc0ffffffc0ffffffc0fffffff, split into limbs */
  mac->r[0] = load32(key) & 0x3ffffff;
  mac->r[1] = (load32(key + 3) >> 2) & 0x3ffff03;
  mac->r[2] = (load32(key + 6) >> 4) & 0x3ffc0ff;
  mac->r[3] = (load32(key + 9) >> 6) & 0x3f03fff;
  mac->r[4] = (load32(key + 12) >> 8) & 0x00fffff;

  for (int i = 0; i < 5; i++) {
    mac->h[i] = 0;
  }

  for (int i = 0; i < 4; i++) {
    mac->s[i] = load32(key + 16 + 4 * i);
  }
}

/* h = (h + block + 2^128) * r modulo 2^130 - 5, for each whole 16-byte block */
static void poly1305_blocks(poly1305 *mac, const uint8_t *message, uint32_t length) {
  const uint32_t r0 = mac->r[0], r1 = mac->r[1], r2 = mac->r[2], r3 = mac->r[3], r4 = mac->r[4];
  /* 2^130 is 5 modulo 2^130 - 5, so product limbs past the fifth come back multiplied by 5 */
  const uint32_t s1 = r1 * 5, s2 = r2 * 5, s3 = r3 * 5, s4 = r4 * 5;
  uint32_t h0 = mac->h[0], h1 = mac->h[1], h2 = mac->h[2], h3 = mac->h[3], h4 = mac->h[4];

  for (; length >= 16; length -= 16, message += 16) {
    h0 += load32(message) & 0x3ffffff;
    h1 += (load32(message + 3) >> 2) & 0x3ffffff;
    h2 += (load32(message + 6) >> 4) & 0x3ffffff;
    h3 += (load32(message + 9) >> 6) & 0x3ffffff;
    h4 += (load32(message + 12) >> 8) | (1 << 24);

    uint64_t d0 = (uint64_t)h0 * r0 + (uint64_t)h1 * s4 + (uint64_t)h2 * s3 + (uint64_t)h3 * s2 + (uint64_t)h4 * s1;
    uint64_t d1 = (uint64_t)h0 * r1 + (uint64_t)h1 * r0 + (uint64_t)h2 * s4 + (uint64_t)h3 * s3 + (uint64_t)h4 * s2;
    uint64_t d2 = (uint64_t)h0 * r2 + (uint64_t)h1 * r1 + (uint64_t)h2 * r0 + (uint64_t)h3 * s4 + (uint64_t)h4 * s3;
    uint64_t d3 = (uint64_t)h0 * r3 + (uint64_t)h1 * r2 + (uint64_t)h2 * r1 + (uint64_t)h3 * r0 + (uint64_t)h4 * s4;
    uint64_t d4 = (uint64_t)h0 * r4 + (uint64_t)h1 * r3 + (uint64_t)h2 * r2 + (uint64_t)h3 * r1 + (uint64_t)h4 * r0;

    /* Partial reduction: every limb back under 26 bits but h1, which may exceed them slightly */
    uint32_t carry = (uint32_t)(d0 >> 26);
    h0 = (uint32_t)d0 & 0x3ffffff;
    d1 += carry;
    carry = (uint32_t)(d1 >> 26);
    h1 = (uint32_t)d1 & 0x3ffffff;
    d2 += carry;
    carry = (uint32_t)(d2 >> 26);
    h2 = (uint32_t)d2 & 0x3ffffff;
    d3 += carry;
    carry = (uint32_t)(d3 >> 26);
    h3 = (uint32_t)d3 & 0x3ffffff;
    d4 += carry;
    carry = (uint32_t)(d4 >> 26);
    h4 = (uint32_t)d4 & 0x3ffffff;
    h0 += carry * 5;
    carry = h0 >> 26;
    h0 &= 0x3ffffff;
    h1 += carry;
  }

  mac->h[0] = h0;
  mac->h[1] = h1;
  mac->h[2] = h2;
  mac->h[3] = h3;
  mac->h[4] = h4;
}

/* The whole message, its last partial block padded with zeros as RFC 8439's AEAD construction pads it */
static void poly1305_padded(poly1305 *mac, const uint8_t *message, uint32_t length) {
  uint32_t whole = length & ~15u;
  poly1305_blocks(mac, message, whole);

  if (whole < length) {
    uint8_t block[16] = {0};

    for (uint32_t i = whole; i < length; i++) {
      block[i - whole] = message[i];
    }

    poly1305_blocks(mac, block, 16);
  }
}

static void poly1305_finish(const poly1305 *mac, uint8_t tag[TAG_LENGTH]) {
  uint32_t h0 = mac->h[0], h1 = mac->h[1], h2 = mac->h[2], h3 = mac->h[3], h4 = mac->h[4];

  /* Full carry */
  uint32_t carry = h1 >> 26;
  h1 &= 0x3ffffff;
  h2 += carry;
  carry = h2 >> 26;
  h2 &= 0x3ffffff;
  h3 += carry;
  carry = h3 >> 26;
  h3 &= 0x3ffffff;
  h4 += carry;
  carry = h4 >> 26;
  h4 &= 0x3ffffff;
  h0 += carry * 5;
  carry = h0 >> 26;
  h0 &= 0x3ffffff;
  h1 += carry;

  /* g = h - (2^130 - 5) */
  uint32_t g0 = h0 + 5;
  carry = g0 >> 26;
  g0 &= 0x3ffffff;
  uint32_t g1 = h1 + carry;
  carry = g1 >> 26;
  g1 &= 0x3ffffff;
  uint32_t g2 = h2 + carry;
  carry = g2 >> 26;
  g2 &= 0x3ffffff;
  uint32_t g3 = h3 + carry;
  carry = g3 >> 26;
  g3 &= 0x3ffffff;
  uint32_t g4 = h4 + carry - (1u << 26);

  /* h modulo 2^130 - 5 is g unless g went negative; chosen without branching on the secret */
  uint32_t take_g = (g4 >> 31) - 1;
  h0 = (h0 & ~take_g) | (g0 & take_g);
  h1 = (h1 & ~take_g) | (g1 & take_g);
  h2 = (h2 & ~take_g) | (g2 & take_g);
  h3 = (h3 & ~take_g) | (g3 & take_g);
  h4 = (h4 & ~take_g) | (g4 & take_g);

  /* h modulo 2^128 in 32-bit words, plus s */
  uint64_t sum = (uint64_t)(h0 | (h1 << 26)) + mac->s[0];
  store32(tag, (uint32_t)sum);
  sum = (uint64_t)((h1 >> 6) | (h2 << 20)) + mac->s[1] + (sum >> 32);
  store32(tag + 4, (uint32_t)sum);
  sum = (uint64_t)((h2 >> 12) | (h3 << 14)) + mac->s[2] + (sum >> 32);
  store32(tag + 8, (uint32_t)sum);
  sum = (uint64_t)((h3 >> 18) | (h4 << 8)) + mac->s[3] + (sum >> 32);
  store32(tag + 12, (uint32_t)sum);
}

/* Poly1305 over the associated data and the ciphertext, each padded to 16 bytes, then their lengths (RFC 8439
 * section 2.8), keyed with block 0 */
static void aead_tag(const uint32_t state[16], const uint8_t *aad, uint32_t aad_length, const uint8_t *ciphertext,
                     uint32_t length, uint8_t tag[TAG_LENGTH]) {
  uint32_t block[16];
  chacha20_block(state, 0, block);

  poly1305 mac;
  poly1305_init(&mac, (const uint8_t *)block);
  poly1305_padded(&mac, aad, aad_length);
  poly1305_padded(&mac, ciphertext, length);

  uint8_t lengths[16];
  store64(lengths, aad_length);
  store64(lengths + 8, length);
  poly1305_blocks(&mac, lengths, sizeof lengths);
  poly1305_finish(&mac, tag);
}

static int tags_equal(const uint8_t *left, const uint8_t *right) {
  uint32_t difference = 0;

  for (int i = 0; i < TAG_LENGTH; i++) {
    difference |= left[i] ^ right[i];
  }

  return difference == 0;
}

/* Encrypts the `length` bytes at `data` in place and writes the tag after them */
EXPORT("seal")
void chacha20poly1305_seal(const uint8_t *key, const uint8_t *nonce, const uint8_t *aad, uint32_t aad_length,
                           uint8_t *data, uint32_t length) {
  uint32_t state[16];
  chacha20_init(state, key, nonce);
  chacha20_xor(state, 1, data, length);
  aead_tag(state, aad, aad_length, data, length, data + length);
}

/* Checks the tag after the `length` bytes at `data`, and only if they authenticate decrypts them in place and
 * returns 1 */
EXPORT("open")
int chacha20poly1305_open(const uint8_t *key, const uint8_t *nonce, const uint8_t *aad, uint32_t aad_length,
                          uint8_t *data, uint32_t length) {
  uint32_t state[16];
  chacha20_init(state, key, nonce);

  uint8_t tag[TAG_LENGTH];
  aead_tag(state, aad, aad_length, data, length, tag);

  if (!tags_equal(tag, data + length)) {
    return 0;
  }

  chacha20_xor(state, 1, data, length);
  return 1;
}
