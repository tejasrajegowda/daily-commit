// A stand-in for the PC's vault commands (desktop/src-tauri/src/main.rs over crates/hello_keys), answering `invoke`
// with the shapes the Rust side sends (pinned there in crates/hello_keys/tests/wire.rs). Its behaviour is the key
// store's: the Hello gesture happens at enrol; the copy waits, in memory only, until it opened back; a restart drops
// it; only phone-lock. It keeps copies as plain text, so it lives in tests/ and can never ship.

type Args = Record<string, unknown> | undefined;
type Copy = { readonly flavour: 'master' | 'data'; readonly secret: string };
type Waiting = { readonly copy: Copy } | { readonly answer: 'Cancelled' | 'Missing' };

export function fakeDesktopBackend(o: { supported?: boolean } = {}) {
  const saved = new Map<string, Copy>();
  const calls: { cmd: string; args: Args }[] = [];
  let waiting: Waiting | undefined;
  let cancelNext = false;
  const supported = o.supported ?? true;

  const mode = (args: Args): string => {
    const m = args?.mode;
    if (m !== 'phone-lock' && m !== 'own-code' && m !== 'fingerprint') throw 'bad-input';
    return m;
  };
  const answer = (c: Copy) => (c.flavour === 'data' ? { kind: 'Data', payload: c.secret } : { kind: 'Key', masterKey: c.secret });

  const invoke = async <T>(cmd: string, args?: Record<string, unknown>): Promise<T> => {
    calls.push({ cmd, args });
    const out = ((): unknown => {
      switch (cmd) {
        case 'vault_status': {
          const modes = [...saved.keys()];
          return { modes, flavours: Object.fromEntries(modes.map(m => [m, saved.get(m)!.flavour])), enrollable: supported ? ['phone-lock'] : [] };
        }
        case 'vault_enrol': {
          if (mode(args) !== 'phone-lock') throw 'mode-not-offered';
          if (!supported) throw 'not-supported';
          const flavour = args?.flavour ?? 'master';
          if (flavour !== 'master' && flavour !== 'data') throw 'bad-input';
          if (cancelNext) { cancelNext = false; waiting = { answer: 'Cancelled' }; return null; }
          waiting = { copy: { flavour, secret: String(args?.secret) } };
          return null;
        }
        case 'vault_unwrap': {
          const m = mode(args);
          if (m === 'phone-lock' && waiting) {
            const w = waiting;
            waiting = undefined;
            if ('answer' in w) return { kind: w.answer };
            saved.set(m, w.copy);
            return answer(w.copy);
          }
          const c = saved.get(m);
          if (!c) return { kind: 'Missing' };
          if (cancelNext) { cancelNext = false; return { kind: 'Cancelled' }; }
          return answer(c);
        }
        case 'vault_verify_code': return { kind: 'Missing' };
        case 'vault_remove': {
          const m = mode(args);
          if (m === 'phone-lock') waiting = undefined;
          saved.delete(m);
          return null;
        }
        default: throw `no command ${cmd}`;
      }
    })();
    return out as T;
  };

  return {
    invoke,
    calls,
    cancelNext: () => { cancelNext = true; },
    /** the app started again: what was written stays, a waiting copy doesn't */
    restart: () => { waiting = undefined; cancelNext = false; },
  };
}
