// Imported first by main.tsx, so the walls are up before any other module of the app is evaluated.
import { guardFrames } from './walls.ts';

guardFrames(globalThis as unknown as Parameters<typeof guardFrames>[0]);
