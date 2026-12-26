import './style.css';
import { App } from './app';
import { buildUi } from './ui/ui';
import { Files } from './ui/files';

const root = document.getElementById('app')!;
try {
  const { app, files } = buildUi(root, (stage, box) => new App(stage, box), (a) => new Files(a));
  void files.restore();
  // Handy for poking at the scene from the browser console.
  Object.assign(window, { modeler: app });
} catch (e) {
  console.error(e);
  root.replaceChildren('The 3D view couldn\'t start. This browser may have WebGL turned off.');
}
