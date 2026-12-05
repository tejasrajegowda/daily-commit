import { I } from '../ui/icons.tsx';
import { FIRST_PULL_WORDS as W } from './syncWords.ts';

/** A device that has just joined, open before its first pull has brought the record: the screens wait for it. */
export function FirstPull() {
  return (
    <div className="center-col first" data-a="first-pull">
      <div className="fr-mark">{I.brand()}</div>
      <h1 className="t-l" style={{ marginTop: 8 }}>{W.title}</h1>
      <p className="body" style={{ margin: '12px 0 0' }}>{W.body}</p>
    </div>
  );
}
