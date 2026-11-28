// Imported first by main.tsx, so the walls are up before any other module of the app is evaluated.
import { removePagePaths } from './walls.ts';

removePagePaths(globalThis);
