import { sortedJson } from '../../vault/aad.ts';
import type { Envelope } from '../../vault/cipher.ts';
import type { DataCopy } from '../../vault/dataCopy.ts';
import { fromBase64url, toBase64url, utf8Bytes } from '../../vault/encoding.ts';
import { gcmOpen, gcmSeal, importAesKey, sameBytes } from '../../vault/gcm.ts';
import { exportVaultKeys, importMaster, openKeys, VK_ALG } from '../../vault/keys.ts';
import { systemRandom, type Random } from '../../vault/random.ts';
import type { StoredVault } from '../../vault/stored.ts';
import type { Unopened } from '../../vault/vault.ts';
import { fileName, isNameId, isVaultTag, newNameId, parseName, vaultTag, type JoinPart } from '../format/names.ts';
import { isRemoved, mergeRemoved, verifyRemoved, type RemovedEntry } from '../format/removed.ts';
import { currentCerts, plainP256, signCert, verifyCert, type Certificate, type SignedBlob } from './cert.ts';
import { devicePublicJwks, makeDeviceKeys, sealDeviceKeys, type DeviceKeys, type DevicePublicJwks } from './deviceKeys.ts';
import {
  checkReveal, code as codeOf, codeTranscript, commitment, importJoinPub, joinKey, makeJoinPair, openAnswer, sealAnswer,
  sealDeviceId, type CodeInput, type JoinAnswer, type Reveal,
} from './join.ts';
import { openSyncKeys, syncIsOn } from './syncKeys.ts';
import { PURPOSES } from '../../vault/purposes.ts';

// Joining a device by approval (design §3.4), both sides as state machines over the folder the
// messages travel through and a clock they are handed. The crypto is join.ts's; this is the order.
//
//   new device (Joiner)                        approving full device (Approver)
//   start: posts .req, a commitment C only
//                                              step: takes one request, posts .ape (its key PE)
//   step: reads .ape, posts .rev (PN, its keys,
//         its device id sealed), shows the code
//                                              step: checks .rev against C, shows the code
//   confirm: the user taps "they match"        approve({ wordsOn }): posts .ans, sealed
//   step: opens .ans, only after its own tap
//                                              cleanup: removes the four files once the new
//                                              device's first manifest appears, or after 24 h
//
// Rules: a request expires 15 minutes after it was made (or first seen, if its time is ahead); an
// approver shows one request at a time; a commitment or reveal that changes after the code is shown
// is refused, as is an approver's key that changes after the joiner's code; the joiner opens an
// answer only after its own tap, and only one sealed under the key that went into its code, for the
// vault it asked to join; a full joiner gets M, a words-off one never. PN and PE live in memory
// only. No device id is ever plain in a message: name ids only (R2-18).
//
// Re-join of a known device (R2-9): a device whose own unlock is gone, holding its record, asks
// under its own vault's tag with its own device id and name id. It keeps its record, gets new device
// keys and a certificate one serial above its highest, of the same kind as before (words-off is
// chosen once, §3.3). The approver shows which device a re-join replaces and never approves one
// naming itself. The re-joining device refuses an answer under another vault key than its record's,
// with an older vault row, or whose seen vector is below a sequence it has already seen from another
// device (R2-19).

/** Where the join messages travel: the Drive folder, or a stand-in. */
export interface JoinChannel {
  put(name: string, bytes: Uint8Array): Promise<void>;
  get(name: string): Promise<Uint8Array | undefined>;
  list(prefix: string): Promise<readonly string[]>;
  remove(name: string): Promise<void>;
}

export type { JoinPart } from '../format/names.ts';

/** A request is taken only within 15 minutes of when it was made. */
export const REQUEST_LIFETIME_MS = 15 * 60_000;
/** A join's files are removed after 24 hours if the new device's first manifest hasn't appeared by then. */
export const CLEANUP_AFTER_MS = 24 * 60 * 60_000;

const MESSAGE_V = 1;
const MAX_MESSAGE = 256 * 1024;
const NONCE_BYTES = 32;
const PARTS: readonly JoinPart[] = ['req', 'ape', 'rev', 'ans'];

// ---- names ----

/** Every join file of a vault starts with this. */
export const joinPrefix = (tag: string): string => `dc1.${tag}.join.`;

/** A join message's file name: `dc1.<vaultTag>.join.<joinId>.<part>`. */
export function joinFileName(tag: string, joinId: string, part: JoinPart): string {
  return fileName({ tag, kind: 'join', joinId, part });
}

/** A join file's id and part, or undefined for any other name, or one of another vault. */
export function parseJoinFileName(name: string, tag: string): { readonly joinId: string; readonly part: JoinPart } | undefined {
  const p = parseName(name);
  if (p?.kind !== 'join' || p.tag !== tag || p.joinId === undefined || p.part === undefined) return undefined;
  return { joinId: p.joinId, part: p.part };
}

// ---- the messages: sorted JSON, every byte field base64url, nothing a device id ----

interface Req { readonly c: Uint8Array; readonly at: number }
interface Ape { readonly c: Uint8Array; readonly pe: Uint8Array; readonly nE: Uint8Array; readonly name: string; readonly at: number }
interface Rev { readonly reveal: Reveal; readonly at: number }
interface Ans { readonly sealed: Uint8Array; readonly at: number }

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const isTime = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;
const b64 = toBase64url;

function encode(part: JoinPart, fields: Record<string, unknown>): Uint8Array<ArrayBuffer> {
  return utf8Bytes(sortedJson({ f: MESSAGE_V, part, ...fields }));
}

/** A message's fields if it is exactly this part's message, in the form it is written; anything else is undefined. */
function decode(bytes: Uint8Array | undefined, part: JoinPart, fields: readonly string[]): Record<string, unknown> | undefined {
  if (!(bytes instanceof Uint8Array) || bytes.length > MAX_MESSAGE) return undefined;
  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    const v: unknown = JSON.parse(text);
    if (!isObject(v) || v.f !== MESSAGE_V || v.part !== part || sortedJson(v) !== text) return undefined;
    const keys = Object.keys(v).sort();
    const want = ['f', 'part', ...fields].sort();
    return keys.length === want.length && keys.every((k, i) => k === want[i]) && isTime(v.at) ? v : undefined;
  } catch {
    return undefined;
  }
}

function bytesOf(v: unknown, n?: number): Uint8Array<ArrayBuffer> | undefined {
  if (typeof v !== 'string') return undefined;
  try {
    const out = fromBase64url(v);
    return n === undefined || out.length === n ? out : undefined;
  } catch {
    return undefined;
  }
}

function readReq(bytes: Uint8Array | undefined): Req | undefined {
  const v = decode(bytes, 'req', ['at', 'c']);
  const c = bytesOf(v?.c, 32);
  return v && c ? { c, at: v.at as number } : undefined;
}

function readApe(bytes: Uint8Array | undefined): Ape | undefined {
  const v = decode(bytes, 'ape', ['at', 'c', 'nE', 'name', 'pe']);
  if (!v) return undefined;
  const c = bytesOf(v.c, 32), pe = bytesOf(v.pe, 65), nE = bytesOf(v.nE, NONCE_BYTES);
  return c && pe && nE && isNameId(v.name) ? { c, pe, nE, name: v.name, at: v.at as number } : undefined;
}

function readRev(bytes: Uint8Array | undefined): Rev | undefined {
  const v = decode(bytes, 'rev', ['at', 'boxPub', 'name', 'nonce', 'pn', 'sealedId', 'signPub']);
  if (!v) return undefined;
  const pn = bytesOf(v.pn, 65), nonce = bytesOf(v.nonce, NONCE_BYTES), sealedId = bytesOf(v.sealedId);
  if (!pn || !nonce || !sealedId || !isNameId(v.name) || !plainP256(v.signPub) || !plainP256(v.boxPub)) return undefined;
  return { reveal: { pn, nonce, nameId: v.name, signPub: v.signPub, boxPub: v.boxPub, sealedId }, at: v.at as number };
}

function readAns(bytes: Uint8Array | undefined): Ans | undefined {
  const v = decode(bytes, 'ans', ['at', 'sealed']);
  const sealed = bytesOf(v?.sealed);
  return v && sealed ? { sealed, at: v.at as number } : undefined;
}

/** The time a message was written by its sender's clock, whatever its part, or undefined if it isn't one. */
function messageTime(bytes: Uint8Array | undefined, part: JoinPart): number | undefined {
  const read = { req: readReq, ape: readApe, rev: readRev, ans: readAns }[part];
  return read(bytes)?.at;
}

const jwkText = (k: JsonWebKey): string => sortedJson({ kty: k.kty, crv: k.crv, x: k.x, y: k.y });
const hexOf = (b: Uint8Array): string => Array.from(b, v => v.toString(16).padStart(2, '0')).join('');

// ---- the new device ----

/** What the new device's record knows, when it has one: a join under this vault's tag is a re-join. */
export interface LocalIdentity {
  readonly vaultId: string;
  readonly deviceId: string;
  readonly nameId: string;
  /** the highest manifest sequence it has seen from each name id */
  readonly seen: Readonly<Record<string, number>>;
  /** its vault row's generation: a re-join's answer may not carry an older row */
  readonly generation: number;
  /**
   * VK's public half as its record holds it, once sync was on there: a re-join's answer must be under
   * this same vault key, so an insider who knows the vault id can't hand it a vault of its own
   */
  readonly vkPub?: JsonWebKey;
  /** whether its own certificate said words on, once it had one: a re-join never changes it (§3.3) */
  readonly wordsOn?: boolean;
  /** the removed list its record keeps (sync_removed): a re-join never takes an answer from a removed approver */
  readonly removed?: readonly RemovedEntry[];
}

export interface JoinerDeps {
  readonly channel: JoinChannel;
  readonly clock: () => number;
  readonly random?: Random;
  /** a new device id (uuid v7), for a device that isn't re-joining */
  readonly newDeviceId: () => string;
  readonly local?: LocalIdentity;
}

export type JoinerRefusal =
  /** the approver's key changed or went after the code was shown */
  | 'approver-changed'
  /** the answer didn't open under the key in the code, or its parts don't agree */
  | 'answer'
  /** the answer is for another vault than the one asked to join; on a re-join, also one under another vault key */
  | 'vault'
  /** a certificate in it isn't signed with its vault key, the new device's isn't its own and current, or a re-join's changes words on or off */
  | 'certificate'
  /** the approver isn't a words-on device of that vault */
  | 'approver'
  /** its seen vector is below what this device has already seen, or (on a re-join) its vault row is older than this device's */
  | 'stale'
  /** the approver, or this device itself, is on a removed list the answer carries or this device keeps */
  | 'removed'
  /** its keys don't agree with its vault row */
  | 'keys';

export type JoinerState =
  | { readonly kind: 'idle' }
  /** the request is posted; no approver has answered yet */
  | { readonly kind: 'requested' }
  /** the code is shown; waiting for the tap */
  | { readonly kind: 'code'; readonly code: string }
  /** tapped; waiting for the answer */
  | { readonly kind: 'confirmed'; readonly code: string }
  | { readonly kind: 'joined' }
  | { readonly kind: 'refused'; readonly reason: JoinerRefusal }
  | { readonly kind: 'expired' };

/** How the new device keeps its keys from now on. */
export type KeysAtRest =
  /** a full device: M, to enrol its own unlock with, and its device keys sealed under M */
  | { readonly kind: 'full'; readonly master: Uint8Array<ArrayBuffer>; readonly devkeys: Envelope }
  /** a words-off device: the one payload its own unlock will wrap (enrolData zero-fills it) */
  | { readonly kind: 'words-off'; readonly copy: DataCopy };

/** What a finished join gives the caller to store. Every key in it either can't be read out or is zero-filled by wipeJoinResult. */
export interface JoinResult {
  /** it kept its record, device id and name id */
  readonly rejoin: boolean;
  readonly vaultId: string;
  readonly origin: string;
  readonly deviceId: string;
  readonly nameId: string;
  readonly wordsOn: boolean;
  readonly vaultRow: StoredVault;
  /** VK's public half, pinned */
  readonly vkPub: CryptoKey;
  /** the new device keys, private halves that can't be read out */
  readonly device: DeviceKeys;
  readonly cert: Certificate;
  readonly certBlob: SignedBlob;
  /** every current certificate, each checked against VK, by device id */
  readonly certs: ReadonlyMap<string, Certificate>;
  readonly certBlobs: readonly SignedBlob[];
  /** the signed removed lists as the approver holds them, only those VK signed (any other is left out) */
  readonly removed: readonly SignedBlob[];
  /** their union with what this device's record kept (on a re-join): every device removed, checked against VK */
  readonly removedEntries: readonly RemovedEntry[];
  readonly seen: Readonly<Record<string, number>>;
  readonly atRest: KeysAtRest;
}

/** Zero-fills every raw key a join result holds. */
export function wipeJoinResult(r: JoinResult): void {
  if (r.atRest.kind === 'full') r.atRest.master.fill(0);
  else {
    const c = r.atRest.copy;
    for (const b of [c.r.key, ...c.s.map(s => s.key), c.vkPub, c.device.sign, c.device.box]) b.fill(0);
  }
}

/** Whether two AES-GCM keys are the same key: what one seals, the other opens. The copy imported is zero-filled. */
async function sameAesKey(raw: Uint8Array<ArrayBuffer>, held: CryptoKey): Promise<boolean> {
  const probe = utf8Bytes(PURPOSES.joinProbe), iv = systemRandom(12);
  const copy = raw.slice();
  try {
    const key = await importAesKey(copy, ['encrypt']);
    return (await gcmOpen(held, iv, probe, await gcmSeal(key, iv, probe, probe))) !== undefined;
  } finally {
    copy.fill(0);
  }
}

export class Joiner {
  readonly #deps: JoinerDeps;
  readonly #random: Random;
  #state: JoinerState = { kind: 'idle' };
  #result: JoinResult | undefined;
  // set by start; PN's private half lives here only
  #tag = '';
  #joinId = '';
  #rejoin = false;
  #deviceId = '';
  #nameId = '';
  #startedAt = 0;
  #pair: { readonly priv: CryptoKey; readonly raw: Uint8Array<ArrayBuffer> } | undefined;
  #nonce: Uint8Array = new Uint8Array(0);
  #c: Uint8Array = new Uint8Array(0);
  #keys: DeviceKeys | undefined;
  #pub: DevicePublicJwks | undefined;
  #pkcs8: { sign: Uint8Array; box: Uint8Array } | undefined;
  // set when the approver's key is read
  #apeBytes: Uint8Array | undefined;
  #approverName = '';
  #key: CryptoKey | undefined;

  constructor(deps: JoinerDeps) {
    this.#deps = deps;
    this.#random = deps.random ?? systemRandom;
  }

  state(): JoinerState { return this.#state; }
  /** this request's id (its files carry it), once started */
  joinId(): string { return this.#joinId; }
  code(): string | undefined { return this.#state.kind === 'code' || this.#state.kind === 'confirmed' ? this.#state.code : undefined; }
  result(): JoinResult | undefined { return this.#result; }

  #name(part: JoinPart): string { return joinFileName(this.#tag, this.#joinId, part); }

  /** Asks to join the vault with this tag: new device keys, a one-time key, and the commitment posted. */
  async start(tag: string): Promise<JoinerState> {
    if (this.#state.kind !== 'idle') throw new Error('join: already started');
    if (!isVaultTag(tag)) throw new TypeError('join: not a vault tag');
    const { local } = this.#deps;
    this.#tag = tag;
    this.#rejoin = local !== undefined && (await vaultTag(local.vaultId)) === tag;
    this.#deviceId = this.#rejoin && local ? local.deviceId : this.#deps.newDeviceId();
    this.#nameId = this.#rejoin && local ? local.nameId : newNameId(this.#random);
    if (!isNameId(this.#nameId) || this.#deviceId === '') throw new TypeError('join: a malformed device id or name id');
    const made = await makeDeviceKeys();
    this.#keys = made.keys;
    this.#pkcs8 = { sign: made.pkcs8.sign, box: made.pkcs8.box };
    this.#pub = await devicePublicJwks(made.keys);
    this.#pair = await makeJoinPair();
    this.#nonce = this.#random(NONCE_BYTES);
    this.#joinId = hexOf(this.#random(16));
    this.#c = await commitment({ pn: this.#pair.raw, nonce: this.#nonce, nameId: this.#nameId, signPub: this.#pub.sign, boxPub: this.#pub.box }, this.#deviceId);
    this.#startedAt = this.#deps.clock();
    await this.#deps.channel.put(this.#name('req'), encode('req', { c: b64(this.#c), at: this.#startedAt }));
    this.#state = { kind: 'requested' };
    return this.#state;
  }

  /** The user has compared the codes on both devices and tapped "they match" here. */
  async confirm(): Promise<JoinerState> {
    if (this.#state.kind === 'code') this.#state = { kind: 'confirmed', code: this.#state.code };
    return this.#state;
  }

  #expired(): boolean { return this.#deps.clock() - this.#startedAt > REQUEST_LIFETIME_MS; }

  /** Moves the join on as far as the folder allows. */
  async step(): Promise<JoinerState> {
    const kind = this.#state.kind;
    if (kind === 'requested') return this.#readApproverKey();
    if (kind !== 'code' && kind !== 'confirmed') return this.#state;
    const ape = await this.#deps.channel.get(this.#name('ape'));
    if (!ape || !this.#apeBytes || !sameBytes(ape, this.#apeBytes)) return this.#end({ kind: 'refused', reason: 'approver-changed' });
    if (kind === 'confirmed') {
      const ans = readAns(await this.#deps.channel.get(this.#name('ans')));
      if (ans) return this.#accept(ans);
    }
    return this.#expired() ? this.#end({ kind: 'expired' }) : this.#state;
  }

  async #readApproverKey(): Promise<JoinerState> {
    if (this.#expired()) return this.#end({ kind: 'expired' });
    const bytes = await this.#deps.channel.get(this.#name('ape'));
    const ape = readApe(bytes);
    const pair = this.#pair, pub = this.#pub;
    // an approver's message not bound to this request's commitment is not for it: keep waiting
    if (!bytes || !ape || !sameBytes(ape.c, this.#c) || !pair || !pub) return this.#state;
    let pe: CryptoKey;
    try {
      pe = await importJoinPub(ape.pe);
    } catch {
      return this.#state;
    }
    const input: CodeInput = {
      c: this.#c, pn: pair.raw, pe: ape.pe, nN: this.#nonce, nE: ape.nE, joinerName: this.#nameId,
      approverName: ape.name, vaultTag: this.#tag, signPub: pub.sign, boxPub: pub.box,
    };
    this.#key = await joinKey(pair.priv, pe, codeTranscript(input));
    this.#apeBytes = bytes.slice();
    this.#approverName = ape.name;
    const shown = await codeOf(input);
    const sealedId = await sealDeviceId(this.#deviceId, this.#key, this.#random);
    await this.#deps.channel.put(this.#name('rev'), encode('rev', {
      pn: b64(pair.raw), nonce: b64(this.#nonce), name: this.#nameId, signPub: pub.sign, boxPub: pub.box,
      sealedId: b64(sealedId), at: this.#deps.clock(),
    }));
    this.#state = { kind: 'code', code: shown };
    return this.#state;
  }

  async #accept(ans: Ans): Promise<JoinerState> {
    const key = this.#key, keys = this.#keys, pkcs8 = this.#pkcs8, pub = this.#pub;
    if (!key || !keys || !pkcs8 || !pub) return this.#end({ kind: 'refused', reason: 'answer' });
    let a: JoinAnswer;
    try {
      a = await openAnswer(ans.sealed, key);
    } catch {
      return this.#end({ kind: 'refused', reason: 'answer' });
    }
    // the vault it asked to join, and on a re-join exactly its own record's: the same id, and the same vault key
    // once its record holds one (an insider holding S knows the id and could make a vault of its own under it)
    const local = this.#rejoin ? this.#deps.local : undefined;
    if ((await vaultTag(a.vaultId)) !== this.#tag) return this.#end({ kind: 'refused', reason: 'vault' });
    if (this.#rejoin && a.vaultId !== local?.vaultId) return this.#end({ kind: 'refused', reason: 'vault' });
    if (local?.vkPub !== undefined && jwkText(a.vkPub) !== jwkText(local.vkPub)) return this.#end({ kind: 'refused', reason: 'vault' });
    if (a.deviceId !== this.#deviceId) return this.#end({ kind: 'refused', reason: 'answer' });

    // every certificate signed with the vault key the answer pins; its own names it, with its own keys, and is current
    let vkPub: CryptoKey;
    try {
      vkPub = await crypto.subtle.importKey('jwk', { kty: a.vkPub.kty, crv: a.vkPub.crv, x: a.vkPub.x, y: a.vkPub.y }, VK_ALG, true, ['verify']);
    } catch {
      return this.#end({ kind: 'refused', reason: 'certificate' });
    }
    const cert = await verifyCert(a.cert, vkPub, a.vaultId);
    if ('refused' in cert || cert.device !== this.#deviceId || cert.nameId !== this.#nameId
      || jwkText(cert.signPub) !== jwkText(pub.sign) || jwkText(cert.boxPub) !== jwkText(pub.box)) return this.#end({ kind: 'refused', reason: 'certificate' });
    const others: Certificate[] = [];
    for (const blob of a.certs) {
      const c = await verifyCert(blob, vkPub, a.vaultId);
      if ('refused' in c) return this.#end({ kind: 'refused', reason: 'certificate' });
      others.push(c);
    }
    const certs = currentCerts([...others, cert]);
    if (sortedJson(certs.get(this.#deviceId)) !== sortedJson(cert)) return this.#end({ kind: 'refused', reason: 'certificate' });
    if (![...certs.values()].some(c => c.nameId === this.#approverName && c.wordsOn && c.device !== this.#deviceId)) return this.#end({ kind: 'refused', reason: 'approver' });
    // a re-join keeps the kind of device it was: words-off is chosen once (§3.3)
    if (local?.wordsOn !== undefined && cert.wordsOn !== local.wordsOn) return this.#end({ kind: 'refused', reason: 'certificate' });

    // the removed lists: only those VK signed count; a removed approver's answer, or one for a removed device, is refused
    const removed: SignedBlob[] = [];
    const lists: RemovedEntry[][] = [];
    for (const blob of a.removed) {
      const entries = await verifyRemoved(blob, vkPub);
      if (!Array.isArray(entries)) continue;
      removed.push(blob);
      lists.push(entries);
    }
    const removedEntries = mergeRemoved(local?.removed ?? [], ...lists);
    const approver = [...certs.values()].find(c => c.nameId === this.#approverName);
    if (isRemoved(removedEntries, { device: approver?.device, nameId: this.#approverName })
      || isRemoved(removedEntries, { device: this.#deviceId, nameId: this.#nameId })) return this.#end({ kind: 'refused', reason: 'removed' });

    // never an older view than this device has already seen from another device (R2-19), nor an older vault row
    if (local) {
      if (a.vaultRow.generation < local.generation) return this.#end({ kind: 'refused', reason: 'stale' });
      for (const [name, n] of Object.entries(local.seen)) {
        if (name !== this.#nameId && (a.seen[name] ?? 0) < n) return this.#end({ kind: 'refused', reason: 'stale' });
      }
    }

    const atRest = cert.wordsOn ? await this.#fullAtRest(a, pkcs8) : await this.#wordsOffAtRest(a, vkPub, pkcs8);
    if (!atRest) return this.#end({ kind: 'refused', reason: 'keys' });
    this.#pkcs8 = undefined;
    this.#result = {
      rejoin: this.#rejoin, vaultId: a.vaultId, origin: a.origin, deviceId: this.#deviceId, nameId: this.#nameId,
      wordsOn: cert.wordsOn, vaultRow: a.vaultRow, vkPub, device: keys, cert, certBlob: a.cert, certs,
      certBlobs: [...a.certs], removed, removedEntries, seen: { ...a.seen }, atRest,
    };
    return this.#end({ kind: 'joined' });
  }

  /** M must open the vault row, and the answer's W, R and every S must be the row's own; the device keys are sealed under M. */
  async #fullAtRest(a: JoinAnswer, pkcs8: { sign: Uint8Array; box: Uint8Array }): Promise<KeysAtRest | undefined> {
    if (a.m === undefined || a.w === undefined) return undefined;
    const master = fromBase64url(a.m);
    const raws: Uint8Array<ArrayBuffer>[] = [];
    let atRest: KeysAtRest | undefined;
    try {
      const opened = await openKeys(master.slice(), a.vaultRow);
      const { master: mKey, base } = await importMaster(master.slice());
      const sync = await openSyncKeys(mKey, a.vaultRow);
      const w = fromBase64url(a.w), r = fromBase64url(a.r);
      raws.push(w, r);
      let agree = (await sameAesKey(w, opened.w.key)) && (await sameAesKey(r, opened.r.key));
      for (const s of a.s) {
        const raw = fromBase64url(s.key);
        raws.push(raw);
        const held = sync.s.get(s.id);
        agree = agree && held !== undefined && (await sameAesKey(raw, held));
      }
      if (agree) atRest = { kind: 'full', master, devkeys: await sealDeviceKeys(pkcs8, base) };
    } catch {
      atRest = undefined;
    } finally {
      for (const b of raws) b.fill(0);
      if (!atRest) master.fill(0);
    }
    return atRest;
  }

  /** The words-off device's copy: R, every S with its made-at time from the row, VK's public point, and its device keys. */
  async #wordsOffAtRest(a: JoinAnswer, vkPub: CryptoKey, pkcs8: { sign: Uint8Array; box: Uint8Array }): Promise<KeysAtRest | undefined> {
    const made = new Map((a.vaultRow.keys.s ?? []).map(s => [s.id, s.made_at] as const));
    const s: { id: string; madeAt: number; key: Uint8Array<ArrayBuffer> }[] = [];
    for (const v of a.s) {
      const madeAt = made.get(v.id);
      if (madeAt === undefined) {
        for (const done of s) done.key.fill(0);
        return undefined;
      }
      s.push({ id: v.id, madeAt, key: fromBase64url(v.key) });
    }
    const copy: DataCopy = {
      vaultId: a.vaultId,
      r: { id: a.vaultRow.keys.r.id, key: fromBase64url(a.r) },
      s,
      vkPub: new Uint8Array(await crypto.subtle.exportKey('raw', vkPub)),
      device: { sign: pkcs8.sign, box: pkcs8.box },
    };
    return { kind: 'words-off', copy };
  }

  /** A final state: the one-time key dropped; on any end but a join, the device keys' bytes zero-filled and its own messages removed. */
  async #end(state: JoinerState): Promise<JoinerState> {
    this.#state = state;
    this.#pair = undefined;
    this.#key = undefined;
    if (state.kind !== 'joined') {
      this.#pkcs8?.sign.fill(0);
      this.#pkcs8?.box.fill(0);
      this.#pkcs8 = undefined;
      this.#keys = undefined;
      for (const part of ['req', 'rev'] as const) {
        try {
          await this.#deps.channel.remove(this.#name(part));
        } catch {
          // the approver's cleanup removes it later
        }
      }
    }
    return state;
  }
}

// ---- the approving device ----

/** What the approving device holds of its vault while unlocked. */
export interface ApproverVault {
  readonly row: StoredVault;
  /** the certificates it holds; each is checked against VK before use */
  readonly certs: readonly SignedBlob[];
  readonly removed: readonly SignedBlob[];
  /** the highest manifest sequence it has seen from each name id */
  readonly seen: Readonly<Record<string, number>>;
}

/**
 * The door to the raw master key for one approval: the device's own unlock or the passphrase, asked
 * again (as `withRawMasterKey`). The job's bytes are zero-filled by the door afterwards.
 */
export type MasterDoor = <T>(job: (raw: Uint8Array<ArrayBuffer>) => Promise<T>) => Promise<{ readonly kind: 'Done'; readonly value: T } | Unopened>;

export interface ApproverDeps {
  readonly channel: JoinChannel;
  readonly clock: () => number;
  readonly random?: Random;
  /** this device's name id */
  readonly nameId: string;
  readonly vault: ApproverVault;
  readonly openMaster: MasterDoor;
}

export type ApproverRefusal =
  /** the request's commitment changed or went after it was taken */
  | 'commitment-changed'
  /** the reveal changed or went after the code was shown */
  | 'reveal-changed'
  | 'shape'
  /** the device id doesn't open under the key from the reveal's PN: another PN, or another transcript */
  | 'sealed-id'
  /** the reveal isn't what was committed to */
  | 'commitment'
  /** it names this approver itself, its name id is another device's, or its device id goes with another name id */
  | 'identity'
  /** the device (by its id or name id) is on the removed list: a removed device never comes back under its old id */
  | 'removed'
  /** a re-join approved with words on or off other than the device's current certificate says (§3.3: chosen once) */
  | 'words-change'
  /** the user said no */
  | 'declined';

/** The device a re-join replaces: its current certificate's name id, kind and serial. */
export interface Replaces {
  readonly nameId: string;
  readonly wordsOn: boolean;
  readonly serial: number;
}

export type ApproverState =
  | { readonly kind: 'idle' }
  /** its key is posted; waiting for the new device to reveal */
  | { readonly kind: 'waiting'; readonly joinId: string }
  /**
   * the code is shown. `replaces` is there when the request re-joins a device this vault already
   * certified: the screen must say which device it replaces before the yes, and the approval keeps its kind.
   */
  | { readonly kind: 'code'; readonly joinId: string; readonly code: string; readonly replaces?: Replaces }
  | { readonly kind: 'approved'; readonly joinId: string; readonly wordsOn: boolean }
  | { readonly kind: 'refused'; readonly joinId: string; readonly reason: ApproverRefusal }
  | { readonly kind: 'expired'; readonly joinId: string };

export interface PendingRequest {
  readonly joinId: string;
  /** when it was made, or first seen here if its time is ahead */
  readonly at: number;
}

interface HeldCerts {
  readonly held: readonly { readonly cert: Certificate; readonly blob: SignedBlob }[];
  /** the current certificate of each device */
  readonly current: ReadonlyMap<string, Certificate>;
  /** the removed lists it holds that VK signed, and their union */
  readonly removed: readonly SignedBlob[];
  readonly removedEntries: readonly RemovedEntry[];
}

interface Taken {
  readonly joinId: string;
  readonly reqBytes: Uint8Array;
  readonly c: Uint8Array;
  readonly since: number;
  readonly pair: { readonly priv: CryptoKey; readonly raw: Uint8Array<ArrayBuffer> };
  readonly nE: Uint8Array<ArrayBuffer>;
  revBytes?: Uint8Array;
  reveal?: Reveal;
  deviceId?: string;
  key?: CryptoKey | undefined;
}

export class Approver {
  readonly #deps: ApproverDeps;
  readonly #random: Random;
  #state: ApproverState = { kind: 'idle' };
  #taken: Taken | undefined;
  #tag: string | undefined;
  /** requests this device has finished with: never taken again */
  readonly #done = new Set<string>();
  /** when each request was first seen here, by this device's clock */
  readonly #firstSeen = new Map<string, number>();
  /** the certificates it holds that VK signed, worked out once: the vault it is handed doesn't change */
  #held: Promise<HeldCerts> | undefined;

  constructor(deps: ApproverDeps) {
    if (!isNameId(deps.nameId)) throw new TypeError('join: the approver\'s name id is malformed');
    if (!syncIsOn(deps.vault.row) || !deps.vault.row.sync_origin || !deps.vault.row.keys.v) throw new TypeError('join: sync is not on for this vault');
    this.#deps = deps;
    this.#random = deps.random ?? systemRandom;
  }

  state(): ApproverState { return this.#state; }
  code(): string | undefined { return this.#state.kind === 'code' ? this.#state.code : undefined; }

  async #vaultTag(): Promise<string> {
    this.#tag ??= await vaultTag(this.#deps.vault.row.vault_id);
    return this.#tag;
  }

  #name(tag: string, joinId: string, part: JoinPart): string { return joinFileName(tag, joinId, part); }

  /** When a request counts from: when it was made, but never later than when this device first saw it. */
  #since(joinId: string, at: number): number {
    const now = this.#deps.clock();
    if (!this.#firstSeen.has(joinId)) this.#firstSeen.set(joinId, now);
    return Math.min(at, this.#firstSeen.get(joinId) ?? now);
  }

  #expired(since: number): boolean { return this.#deps.clock() - since > REQUEST_LIFETIME_MS; }

  /** The certificates it holds, each checked against VK (one that fails is left out), and the current one per device. */
  #certs(): Promise<HeldCerts> {
    this.#held ??= (async () => {
      const { row, certs, removed } = this.#deps.vault;
      const pub = row.keys.v?.pub;
      if (!pub) throw new TypeError('join: sync is not on for this vault');
      const vkPub = await crypto.subtle.importKey('jwk', { kty: pub.kty, crv: pub.crv, x: pub.x, y: pub.y }, VK_ALG, true, ['verify']);
      const held: { cert: Certificate; blob: SignedBlob }[] = [];
      for (const blob of certs) {
        const c = await verifyCert(blob, vkPub, row.vault_id);
        if (!('refused' in c)) held.push({ cert: c, blob });
      }
      const signed: SignedBlob[] = [];
      const lists: RemovedEntry[][] = [];
      for (const blob of removed) {
        const entries = await verifyRemoved(blob, vkPub);
        if (!Array.isArray(entries)) continue;
        signed.push(blob);
        lists.push(entries);
      }
      return { held, current: currentCerts(held.map(h => h.cert)), removed: signed, removedEntries: mergeRemoved(...lists) };
    })();
    return this.#held;
  }

  /**
   * Whether a reveal's identity can't be approved here: it names this approver itself (by name id, or by
   * the device id its own certificate names), or a name id and device id that don't go together.
   */
  #identityClash(current: ReadonlyMap<string, Certificate>, nameId: string, deviceId: string): boolean {
    if (nameId === this.#deps.nameId) return true;
    for (const c of current.values()) {
      if ((c.nameId === nameId) !== (c.device === deviceId)) return true;
    }
    return false;
  }

  /**
   * Requests waiting to be taken, oldest first: not expired, not the one taken now, and not answered:
   * a request counts as answered only by an approver's key that reads and is bound to its commitment,
   * so an unreadable or unbound file in its place hides nothing.
   */
  async pending(): Promise<readonly PendingRequest[]> {
    const tag = await this.#vaultTag();
    const names = await this.#deps.channel.list(joinPrefix(tag));
    const byId = new Map<string, Set<JoinPart>>();
    for (const n of names) {
      const p = parseJoinFileName(n, tag);
      if (p) byId.set(p.joinId, (byId.get(p.joinId) ?? new Set()).add(p.part));
    }
    const out: PendingRequest[] = [];
    for (const [joinId, parts] of byId) {
      if (!parts.has('req') || this.#done.has(joinId) || this.#taken?.joinId === joinId) continue;
      const req = readReq(await this.#deps.channel.get(this.#name(tag, joinId, 'req')));
      if (!req) continue;
      if (parts.has('ape')) {
        const ape = readApe(await this.#deps.channel.get(this.#name(tag, joinId, 'ape')));
        if (ape && sameBytes(ape.c, req.c)) continue;
      }
      const since = this.#since(joinId, req.at);
      if (!this.#expired(since)) out.push({ joinId, at: since });
    }
    return out.sort((a, b) => a.at - b.at || (a.joinId < b.joinId ? -1 : a.joinId > b.joinId ? 1 : 0));
  }

  /** Moves the join on: takes the oldest request when none is shown, reads the reveal, and re-checks what is shown. */
  async step(): Promise<ApproverState> {
    const kind = this.#state.kind;
    if (kind === 'idle' || kind === 'approved' || kind === 'refused' || kind === 'expired') return this.#takeNext();
    return this.#recheck();
  }

  async #takeNext(): Promise<ApproverState> {
    this.#taken = undefined;
    this.#state = { kind: 'idle' };
    const [next] = await this.pending();
    if (!next) return this.#state;
    const tag = await this.#vaultTag();
    const reqBytes = await this.#deps.channel.get(this.#name(tag, next.joinId, 'req'));
    const req = readReq(reqBytes);
    if (!reqBytes || !req) return this.#state;
    const pair = await makeJoinPair();
    const nE = this.#random(NONCE_BYTES);
    this.#taken = { joinId: next.joinId, reqBytes: reqBytes.slice(), c: req.c, since: next.at, pair, nE };
    await this.#deps.channel.put(this.#name(tag, next.joinId, 'ape'), encode('ape', {
      c: b64(req.c), pe: b64(pair.raw), nE: b64(nE), name: this.#deps.nameId, at: this.#deps.clock(),
    }));
    this.#state = { kind: 'waiting', joinId: next.joinId };
    return this.#state;
  }

  /** The request taken is still the one taken, unexpired; once the code is shown, the reveal is unchanged too; and a reveal that arrived is checked. */
  async #recheck(): Promise<ApproverState> {
    const t = this.#taken;
    if (!t) return this.#takeNext();
    const tag = await this.#vaultTag();
    const req = await this.#deps.channel.get(this.#name(tag, t.joinId, 'req'));
    if (!req || !sameBytes(req, t.reqBytes)) return this.#finish({ kind: 'refused', joinId: t.joinId, reason: 'commitment-changed' });
    const rev = await this.#deps.channel.get(this.#name(tag, t.joinId, 'rev'));
    if (t.revBytes && (!rev || !sameBytes(rev, t.revBytes))) return this.#finish({ kind: 'refused', joinId: t.joinId, reason: 'reveal-changed' });
    if (this.#expired(t.since)) return this.#finish({ kind: 'expired', joinId: t.joinId });
    if (t.revBytes || !rev) return this.#state;
    return this.#readReveal(t, tag, rev);
  }

  async #readReveal(t: Taken, tag: string, revBytes: Uint8Array): Promise<ApproverState> {
    const rev = readRev(revBytes);
    if (!rev) return this.#finish({ kind: 'refused', joinId: t.joinId, reason: 'shape' });
    const { reveal } = rev;
    let pn: CryptoKey;
    try {
      pn = await importJoinPub(reveal.pn);
    } catch {
      return this.#finish({ kind: 'refused', joinId: t.joinId, reason: 'shape' });
    }
    const input: CodeInput = {
      c: t.c, pn: reveal.pn, pe: t.pair.raw, nN: reveal.nonce, nE: t.nE, joinerName: reveal.nameId,
      approverName: this.#deps.nameId, vaultTag: tag, signPub: reveal.signPub, boxPub: reveal.boxPub,
    };
    const key = await joinKey(t.pair.priv, pn, codeTranscript(input));
    const check = await checkReveal(reveal, t.c, key);
    if ('refused' in check) return this.#finish({ kind: 'refused', joinId: t.joinId, reason: check.refused });
    // no code for a request this device can't approve; a re-join shows the device it replaces
    const { current, removedEntries } = await this.#certs();
    if (this.#identityClash(current, reveal.nameId, check.deviceId)) return this.#finish({ kind: 'refused', joinId: t.joinId, reason: 'identity' });
    if (isRemoved(removedEntries, { device: check.deviceId, nameId: reveal.nameId })) return this.#finish({ kind: 'refused', joinId: t.joinId, reason: 'removed' });
    const was = current.get(check.deviceId);
    t.revBytes = revBytes.slice();
    t.reveal = reveal;
    t.deviceId = check.deviceId;
    t.key = key;
    this.#state = {
      kind: 'code', joinId: t.joinId, code: await codeOf(input),
      ...(was ? { replaces: { nameId: was.nameId, wordsOn: was.wordsOn, serial: was.serial } } : {}),
    };
    return this.#state;
  }

  /**
   * The user has compared the codes and says yes, choosing words on or off for the new device. The
   * request and reveal are checked once more; the master key is opened through the door; the new
   * device's certificate is signed with VK, one serial above its highest; the answer is sealed under
   * the join key and posted. A door that doesn't open leaves the code shown. A re-join keeps the kind
   * of device its current certificate names: another choice is refused (`words-change`) and posts nothing.
   */
  async approve(choice: { readonly wordsOn: boolean }): Promise<ApproverState> {
    if (this.#state.kind !== 'code') return this.#state;
    await this.#recheck();
    const t = this.#taken;
    if (this.#state.kind !== 'code' || !t?.reveal || !t.deviceId || !t.key) return this.#state;
    const { reveal, deviceId, key } = t;
    const { row, seen } = this.#deps.vault;
    const vkPubJwk = row.keys.v?.pub;
    const origin = row.sync_origin;
    if (!vkPubJwk || !origin) return this.#state;

    // the certificates it holds, each checked against VK; the new device's identity must not collide,
    // and a re-join keeps its kind (§3.3: words-off is chosen once)
    const { held, current, removed, removedEntries } = await this.#certs();
    if (this.#identityClash(current, reveal.nameId, deviceId)) return this.#finish({ kind: 'refused', joinId: t.joinId, reason: 'identity' });
    if (isRemoved(removedEntries, { device: deviceId, nameId: reveal.nameId })) return this.#finish({ kind: 'refused', joinId: t.joinId, reason: 'removed' });
    const was = current.get(deviceId);
    if (was && was.wordsOn !== choice.wordsOn) return this.#finish({ kind: 'refused', joinId: t.joinId, reason: 'words-change' });
    const serial = (was?.serial ?? 0) + 1;
    const keep = held.filter(h => h.cert.device !== deviceId && sortedJson(current.get(h.cert.device)) === sortedJson(h.cert));

    const sealed = await this.#deps.openMaster(async raw => {
      const { master } = await importMaster(raw.slice());
      const { vkPriv } = await openSyncKeys(master, row);
      if (!vkPriv) throw new Error('join: VK did not open');
      const keys = await exportVaultKeys(master, row);
      try {
        const cert: Certificate = { device: deviceId, nameId: reveal.nameId, signPub: reveal.signPub, boxPub: reveal.boxPub, wordsOn: choice.wordsOn, vaultId: row.vault_id, serial };
        const blob = await signCert(cert, vkPriv);
        const answer: JoinAnswer = {
          vaultId: row.vault_id, origin, deviceId,
          ...(choice.wordsOn ? { m: b64(raw), w: b64(keys.w) } : {}),
          r: b64(keys.r), s: keys.s.map(s => ({ id: s.id, key: b64(s.key) })),
          vkPub: { kty: vkPubJwk.kty, crv: vkPubJwk.crv, x: vkPubJwk.x, y: vkPubJwk.y }, vaultRow: row,
          cert: blob, certs: [...keep.map(h => h.blob), blob], removed: [...removed], seen: { ...seen },
        };
        return await sealAnswer(answer, key, this.#random);
      } finally {
        keys.w.fill(0);
        keys.r.fill(0);
        for (const s of keys.s) s.key.fill(0);
      }
    });
    if (sealed.kind !== 'Done') return this.#state;
    const tag = await this.#vaultTag();
    await this.#deps.channel.put(this.#name(tag, t.joinId, 'ans'), encode('ans', { sealed: b64(sealed.value), at: this.#deps.clock() }));
    return this.#finish({ kind: 'approved', joinId: t.joinId, wordsOn: choice.wordsOn });
  }

  /** The user says no (the codes differ, or the device is unknown): the request ends and its files go. */
  async refuse(): Promise<ApproverState> {
    const t = this.#taken;
    if (!t || (this.#state.kind !== 'waiting' && this.#state.kind !== 'code')) return this.#state;
    await this.#finish({ kind: 'refused', joinId: t.joinId, reason: 'declined' });
    const tag = await this.#vaultTag();
    for (const part of PARTS) await this.#deps.channel.remove(this.#name(tag, t.joinId, part));
    return this.#state;
  }

  /** A request ends: never taken again, and its one-time key, the reveal and the join key are dropped. */
  async #finish(state: ApproverState): Promise<ApproverState> {
    if (this.#taken) {
      this.#done.add(this.#taken.joinId);
      this.#taken = undefined;
    }
    this.#state = state;
    return state;
  }

  /** The request whose code or waiting is shown now, or undefined: a cleanup leaves its files alone. */
  shown(): string | undefined {
    return this.#taken !== undefined && (this.#state.kind === 'waiting' || this.#state.kind === 'code') ? this.#taken.joinId : undefined;
  }

  /**
   * Removes finished joins' files (cleanupJoins), leaving the request shown now alone. Returns how many files it
   * removed.
   */
  async cleanup(nowMs: number, joinerManifestSeen: (nameId: string) => boolean): Promise<number> {
    const shown = this.shown();
    return cleanupJoins(this.#deps.channel, await this.#vaultTag(), nowMs, joinerManifestSeen, shown === undefined ? new Set() : new Set([shown]));
  }
}

/**
 * Removes finished joins' files of the vault with this tag: all four once the new device's first signed manifest has
 * appeared (`joinerManifestSeen(its name id)`), or once the newest of them is 24 hours old by `nowMs` (or as far ahead).
 * It reads only the files, so any full device can run it at any time, after a restart too (plan: at each run on a
 * device that can approve). The requests named in `skip` (shown on a screen now) are left alone. Returns how many
 * files it removed.
 */
export async function cleanupJoins(channel: JoinChannel, tag: string, nowMs: number, joinerManifestSeen: (nameId: string) => boolean, skip: ReadonlySet<string> = new Set()): Promise<number> {
  const groups = new Map<string, Map<JoinPart, string>>();
  for (const n of await channel.list(joinPrefix(tag))) {
    const p = parseJoinFileName(n, tag);
    if (p) groups.set(p.joinId, (groups.get(p.joinId) ?? new Map<JoinPart, string>()).set(p.part, n));
  }
  let removed = 0;
  for (const [joinId, parts] of groups) {
    if (skip.has(joinId)) continue;
    let newest: number | undefined;
    let joinerName: string | undefined;
    for (const [part, name] of parts) {
      const bytes = await channel.get(name);
      const at = messageTime(bytes, part);
      if (at !== undefined) newest = Math.max(newest ?? at, at);
      if (part === 'rev') joinerName = readRev(bytes)?.reveal.nameId;
    }
    if (newest === undefined) continue;
    const answered = parts.has('ans') && joinerName !== undefined && joinerManifestSeen(joinerName);
    const old = nowMs - newest > CLEANUP_AFTER_MS || newest - nowMs > CLEANUP_AFTER_MS;
    if (!answered && !old) continue;
    for (const name of parts.values()) {
      await channel.remove(name);
      removed++;
    }
  }
  return removed;
}
