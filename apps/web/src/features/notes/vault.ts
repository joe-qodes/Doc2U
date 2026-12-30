/** Encrypted text as stored in IndexedDB. */
export interface Sealed {
  nonce: Uint8Array<ArrayBuffer>;
  ciphertext: ArrayBuffer;
}

/** What is stored so the vault can be reopened. Useless without the PIN. */
export interface VaultRecord {
  salt: Uint8Array<ArrayBuffer>;
  iterations: number;
  nonce: Uint8Array<ArrayBuffer>;
  wrappedKey: ArrayBuffer;
}

export const MIN_PIN_LENGTH = 6;
const PBKDF2_ITERATIONS = 600_000;

export class WrongPinError extends Error {
  constructor() {
    super('That PIN is not correct');
    this.name = 'WrongPinError';
  }
}

/**
 * Encrypts local clinical data (Report 4.5). A random AES-256-GCM data key does the work. It is
 * stored only wrapped by a key derived from the PIN, and is held in memory only while unlocked.
 */
export class Vault {
  private constructor(private readonly dataKey: CryptoKey) {}

  static async create(pin: string): Promise<{ vault: Vault; record: VaultRecord }> {
    const salt = randomBytes(16);
    const nonce = randomBytes(12);
    const wrappingKey = await deriveWrappingKey(pin, salt, PBKDF2_ITERATIONS);
    const extractable = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, true, [
      'encrypt',
      'decrypt',
    ]);
    const wrappedKey = await crypto.subtle.wrapKey('raw', extractable, wrappingKey, {
      name: 'AES-GCM',
      iv: nonce,
    });
    const record = { salt, iterations: PBKDF2_ITERATIONS, nonce, wrappedKey };
    // Reopen it, so the key kept in memory is the non-extractable one.
    return { vault: await Vault.unlock(pin, record), record };
  }

  static async unlock(pin: string, record: VaultRecord): Promise<Vault> {
    const wrappingKey = await deriveWrappingKey(pin, record.salt, record.iterations);
    try {
      const dataKey = await crypto.subtle.unwrapKey(
        'raw',
        record.wrappedKey,
        wrappingKey,
        { name: 'AES-GCM', iv: record.nonce },
        { name: 'AES-GCM' },
        false,
        ['encrypt', 'decrypt'],
      );
      return new Vault(dataKey);
    } catch {
      throw new WrongPinError();
    }
  }

  /** `context` names the record, so ciphertext copied onto another record will not open. */
  async seal(context: string, text: string): Promise<Sealed> {
    const nonce = randomBytes(12); // Never reuse a nonce with the same key.
    const ciphertext = await crypto.subtle.encrypt(
      { name: 'AES-GCM', iv: nonce, additionalData: encode(context) },
      this.dataKey,
      encode(text),
    );
    return { nonce, ciphertext };
  }

  async open(context: string, sealed: Sealed): Promise<string> {
    const plain = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: sealed.nonce, additionalData: encode(context) },
      this.dataKey,
      sealed.ciphertext,
    );
    return new TextDecoder().decode(plain);
  }
}

async function deriveWrappingKey(
  pin: string,
  salt: Uint8Array<ArrayBuffer>,
  iterations: number,
): Promise<CryptoKey> {
  const material = await crypto.subtle.importKey('raw', encode(pin), 'PBKDF2', false, [
    'deriveKey',
  ]);
  return crypto.subtle.deriveKey(
    { name: 'PBKDF2', hash: 'SHA-256', salt, iterations },
    material,
    { name: 'AES-GCM', length: 256 },
    false,
    ['wrapKey', 'unwrapKey'],
  );
}

const randomBytes = (length: number) => crypto.getRandomValues(new Uint8Array(length));
const encode = (text: string) => new TextEncoder().encode(text);
