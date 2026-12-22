import './device/wallsFirst.ts';
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './app/App.tsx';
import { APP_VERSION, compose, openingView, type Composed } from './app/compose.ts';
import { StartFailed } from './app/StartFailed.tsx';
import { TooOld } from './app/TooOld.tsx';
import { platformOf, type Bridges } from './device/index.ts';
import './ui/fonts.css';
import './ui/app.css';

// __DC_TESTS__ is defined by Vite: true only in the tests app. There, an error that unmounts the screens is kept as
// a short line on the page (its kind and message, where it was thrown) for the two-device check to read back.
declare const __DC_TESTS__: boolean | undefined;
const TESTS_BUILD = typeof __DC_TESTS__ === 'boolean' && __DC_TESTS__;
const keepUncaught = (e: unknown, info: { readonly componentStack?: string }) => {
  const where = (info.componentStack ?? '').trim().split(/\r?\n/).slice(0, 3).map(l => l.trim()).join(' < ');
  document.documentElement.dataset.dcError = `${e instanceof Error ? `${e.name}: ${e.message}` : 'thrown'} @ ${where}`.slice(0, 300);
};

const root = document.getElementById('root');
if (!root) throw new Error('daily-commit: #root is missing from index.html');
// these two screens are drawn without the app around them, so they are told which device this is
const onWindows = platformOf(globalThis as Bridges) === 'windows';
const show = (made: Composed | undefined) => {
  const view = openingView(made);
  createRoot(root, TESTS_BUILD ? { onUncaughtError: keepUncaught } : undefined).render(<StrictMode>{
    view === 'ready' && made?.kind === 'Ready' ? <App deps={made.deps} />
      : view === 'too-old' ? <TooOld onWindows={onWindows} version={APP_VERSION} />
        : <StartFailed onWindows={onWindows} version={APP_VERSION} step={made?.kind === 'StartFailed' ? made.step : 'app'} error={made?.kind === 'StartFailed' ? made.error : 'Error'} />
  }</StrictMode>);
};
void compose().then(show, () => show(undefined));
