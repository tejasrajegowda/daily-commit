// An independent maker of sync files, written from the layout's description alone with node:crypto
// and node:zlib, never with the app's WebCrypto path, so a test that the app's files equal its files
// checks the layout, not the app against itself. Run as a script it writes file-v1.fixture.bin
// beside it: `node tests/sync/fixtures/writeFileVector.ts`. The fixture is golden: never remake it
// to make a test pass; a change to it means files already in a folder would stop opening.
//
// The layout: u32 BE header length | header (UTF-8 JSON, keys sorted) | 12-byte IV |
// AES-256-GCM(key, aad = header bytes) of plain, where plain = [64-byte P1363 ECDSA-P256-SHA256
// signature over header | u32 | gzip]? | u32 BE gzip length | gzip(UTF-8 JSON, OS byte 255) |
// zero bytes up to the first of 4, 16, 64, 256 or 1024 KiB that holds it.
import { createCipheriv, createDecipheriv, sign, type KeyObject } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { gzipSync } from 'node:zlib';

const SIZES = [4096, 16384, 65536, 262144, 1048576];

/** The vector's invented key, IV and S id: bytes 0..31, bytes 0xa0..0xab, and bytes 0..15 as base64url. */
export const VECTOR_KEY = Buffer.from(Array.from({ length: 32 }, (_, i) => i));
export const VECTOR_IV = Buffer.from(Array.from({ length: 12 }, (_, i) => 0xa0 + i));
export const VECTOR_S_ID = 'AAECAwQFBgcICQoLDA0ODw';

/** The vector's header and content, written out by hand with their keys in sorted order. */
export const VECTOR_HEADER_TEXT = `{"f":1,"kind":"seg","n":1,"name":"${'5a'.repeat(16)}","s":"${VECTOR_S_ID}","tag":"0123456789abcdef0123"}`;
export const VECTOR_CONTENT_TEXT = '{"changes":[{"at":1767603600000,"id":"01900000-0000-7000-8000-000000000001","r":"CANARY-TEST","ref":"habits|01900000-0000-7000-8000-000000000002"}]}';

export const FIXTURE_PATH = fileURLToPath(new URL('./file-v1.fixture.bin', import.meta.url));

const u32 = (n: number): Buffer => {
  const b = Buffer.alloc(4);
  b.writeUInt32BE(n);
  return b;
};

/** gzip as the layout writes it: zlib's defaults, with the OS byte set to 255 ("unknown"). */
export function layoutGzip(text: string | Buffer): Buffer {
  const gz = gzipSync(typeof text === 'string' ? Buffer.from(text, 'utf8') : text);
  gz[9] = 0xff;
  return gz;
}

export interface MakeOptions {
  readonly headerText: string;
  /** the content as JSON text, or gzip bytes made some other way */
  readonly content: string | Buffer;
  readonly key?: Buffer;
  readonly iv?: Buffer;
  /** an ECDSA P-256 private key: the file carries its signature */
  readonly signer?: KeyObject;
  /** what the padding is filled with (the layout says 0) */
  readonly padByte?: number;
  /** the gzip length written in front of it (the layout says its own) */
  readonly declaredLength?: number;
}

/** A sealed file, made by this maker alone. */
export function makeFile(o: MakeOptions): Buffer {
  const header = Buffer.from(o.headerText, 'utf8');
  const gz = typeof o.content === 'string' ? layoutGzip(o.content) : o.content;
  const len = u32(o.declaredLength ?? gz.length);
  const sig = o.signer ? sign('sha256', Buffer.concat([header, len, gz]), { key: o.signer, dsaEncoding: 'ieee-p1363' }) : Buffer.alloc(0);
  const body = Buffer.concat([sig, len, gz]);
  const size = SIZES.find(s => s >= body.length);
  if (size === undefined) throw new RangeError('too big for the layout');
  const plain = Buffer.alloc(size, o.padByte ?? 0);
  body.copy(plain);
  const cipher = createCipheriv('aes-256-gcm', o.key ?? VECTOR_KEY, o.iv ?? VECTOR_IV);
  cipher.setAAD(header);
  const ct = Buffer.concat([cipher.update(plain), cipher.final(), cipher.getAuthTag()]);
  return Buffer.concat([u32(header.length), header, o.iv ?? VECTOR_IV, ct]);
}

/** A file opened by this maker alone: its header text, and the plain bytes under the key (padding included). */
export function openFile(bytes: Buffer, key: Buffer = VECTOR_KEY): { readonly headerText: string; readonly header: Buffer; readonly plain: Buffer } {
  const hlen = bytes.readUInt32BE(0);
  const header = bytes.subarray(4, 4 + hlen);
  const iv = bytes.subarray(4 + hlen, 16 + hlen);
  const rest = bytes.subarray(16 + hlen);
  const decipher = createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAAD(header);
  decipher.setAuthTag(rest.subarray(rest.length - 16));
  const plain = Buffer.concat([decipher.update(rest.subarray(0, rest.length - 16)), decipher.final()]);
  return { headerText: header.toString('utf8'), header, plain };
}

/** The golden file:the vector's header and content, unsigned, under the vector's key and IV. */
export const makeVector = (): Buffer => makeFile({ headerText: VECTOR_HEADER_TEXT, content: VECTOR_CONTENT_TEXT });

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  writeFileSync(FIXTURE_PATH, makeVector());
  console.log(`wrote ${FIXTURE_PATH.split(/[\\/]/).slice(-1)[0]}`);
}
