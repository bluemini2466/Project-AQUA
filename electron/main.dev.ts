import { startAquaApp } from './appMain';
import { attachDevHooksIfEnabled } from './devHooks';

startAquaApp({
  onMainWindowCreated: (win, ctx) => {
    attachDevHooksIfEnabled(win, ctx);
  },
});
