import { I } from '../ui/icons.tsx';
import { said } from './pcWords.ts';
import { TOO_OLD_WORDS } from './tooOldWords.ts';

export function TooOld({ onWindows, version }: { readonly onWindows: boolean; readonly version: string }) {
  const W = said(TOO_OLD_WORDS, onWindows);
  return (
    <div className="center-col first" data-a="too-old">
      <div className="fr-mark">{I.brand()}</div>
      <h1 className="t-l" style={{ marginTop: 8 }}>{W.title}</h1>
      <p className="body" style={{ margin: '12px 0 0' }}>{W.text}</p>
      <p className="meta" style={{ margin: '16px 0 0' }}>{W.fix}</p>
      <p className="meta" style={{ margin: '16px 0 0' }}>{W.version(version)}</p>
    </div>
  );
}
