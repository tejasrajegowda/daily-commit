import { fromBase64url, toBase64url } from '../../vault/encoding.ts';
import { verifyCert, type Certificate, type SignedBlob } from '../keys/cert.ts';
import type { SyncKeys } from '../keys/syncKeys.ts';
import { isNameId, isVaultTag } from './names.ts';
import { FileRefused, openFile, sealFile, type FileHeader, type FileRefusal } from './sealed.ts';

// A device's certificate file, `dc1.<tag>.<nameId>.cert` (design §3.6, §4.1). It is sealed under S like
// every file of the layout, and not signed as a file (Task 3.2): its content is the certificate exactly as
// VK signed it, and that VK signature is what a reader trusts. A replayed older certificate changes
// nothing, because the highest serial wins (cert.ts, currentCerts). The file's name id must be the one
// the certificate names, so a certificate can't be filed under another device's name.

export type CertFileRefusal = 'name' | 'vault' | 'cert' | FileRefusal;

export interface CertFileContext {
  /** this vault's tag */
  readonly tag: string;
  /** the name id the file's name carries (from parseName) */
  readonly nameIdFromFile: string;
  readonly s: SyncKeys;
  /** VK's public half, as this device holds it */
  readonly vkPub: CryptoKey;
  readonly vaultId: string;
}

const CONTENT_KEYS = ['body', 'sig'];

/** A certificate as a file: the signed bytes and the signature, each base64url, under the current S. */
export async function writeCertFile(blob: SignedBlob, nameId: string, tag: string, s: SyncKeys): Promise<Uint8Array> {
  if (!isNameId(nameId) || !isVaultTag(tag)) throw new TypeError('a certificate file needs a name id and a vault tag');
  if (!(blob.body instanceof Uint8Array) || !(blob.sig instanceof Uint8Array)) throw new TypeError('not a signed certificate');
  const key = s.s.get(s.current);
  if (!key) throw new TypeError('the current S version is not held');
  const header: FileHeader = { f: 1, kind: 'cert', tag, name: nameId, s: s.current };
  return sealFile(header, { body: toBase64url(blob.body), sig: toBase64url(blob.sig) }, key);
}

function bytesOf(v: unknown): Uint8Array<ArrayBuffer> | undefined {
  if (typeof v !== 'string') return undefined;
  try {
    return fromBase64url(v);
  } catch {
    return undefined;
  }
}

/**
 * A certificate file's certificate, checked: the file opens under a held S ('key', 'seal', … as openFile
 * says), its signed-in header is a certificate file of this vault ('vault' for another tag, 'shape' for
 * another kind), filed under the name the file's name carries ('name'), holding exactly a signed
 * certificate ('shape') that VK signed for this vault ('cert'), naming that same name id ('name').
 */
export async function readCertFile(bytes: Uint8Array, ctx: CertFileContext): Promise<{ readonly cert: Certificate; readonly blob: SignedBlob } | { readonly refused: CertFileRefusal }> {
  let opened;
  try {
    opened = await openFile(bytes, { s: id => ctx.s.s.get(id) });
  } catch (e) {
    if (e instanceof FileRefused) return { refused: e.reason };
    throw e;
  }
  const { header, content } = opened;
  if (header.kind !== 'cert') return { refused: 'shape' };
  if (header.tag !== ctx.tag) return { refused: 'vault' };
  if (header.name !== ctx.nameIdFromFile) return { refused: 'name' };
  if (typeof content !== 'object' || content === null || Array.isArray(content)) return { refused: 'shape' };
  const keys = Object.keys(content).sort();
  if (keys.length !== CONTENT_KEYS.length || keys.some((k, i) => k !== CONTENT_KEYS[i])) return { refused: 'shape' };
  const body = bytesOf((content as Record<string, unknown>).body), sig = bytesOf((content as Record<string, unknown>).sig);
  if (!body || !sig) return { refused: 'shape' };
  const blob: SignedBlob = { body, sig };
  const cert = await verifyCert(blob, ctx.vkPub, ctx.vaultId);
  if ('refused' in cert) return { refused: 'cert' };
  if (cert.nameId !== header.name) return { refused: 'name' };
  return { cert, blob };
}
