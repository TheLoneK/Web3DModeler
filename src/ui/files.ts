import type { App } from '../app';
import { decodeProject, encodeProject, read3MF, readOBJ, readSTL, write3MF, writeOBJ, writeSTL } from '../core/io';
import { emptyProject } from '../core/store';

const DB = 'web3dmodeler', STORE = 'autosave', KEY = 'project';

function idb<T>(mode: IDBTransactionMode, fn: (s: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  return new Promise((ok, fail) => {
    const open = indexedDB.open(DB, 1);
    open.onupgradeneeded = () => open.result.createObjectStore(STORE);
    open.onerror = () => fail(open.error);
    open.onsuccess = () => {
      const db = open.result, tx = db.transaction(STORE, mode), req = fn(tx.objectStore(STORE));
      tx.oncomplete = () => { db.close(); ok(req.result); };
      tx.onerror = tx.onabort = () => { db.close(); fail(tx.error ?? req.error); };
    };
  });
}

/** Opening, saving, exporting and the browser autosave. */
export class Files {
  onSaved: (text: string) => void = () => {};
  private name = 'project';
  private timer = 0;
  private savedRevision = 0;
  private failed = false;

  constructor(private readonly app: App) {
    app.store.onChange(() => this.schedule());
    addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') void this.autosave(); });
  }

  private schedule() {
    if (this.app.store.revision === this.savedRevision) return;
    clearTimeout(this.timer);
    this.timer = window.setTimeout(() => void this.autosave(), 2500);
  }

  private async autosave() {
    const { store } = this.app, rev = store.revision;
    if (rev === this.savedRevision) return;
    clearTimeout(this.timer);
    try {
      const data = encodeProject(store.doc);
      await idb('readwrite', (s) => s.put({ data, name: this.name }, KEY));
      this.savedRevision = rev;
      this.failed = false;
      this.onSaved('Saved in this browser');
    } catch (e) {
      console.error(e);
      this.onSaved('Not saved');
      if (!this.failed) this.app.toast('The browser couldn\'t autosave this project. Use File, Save project to keep it.', 'error');
      this.failed = true;
    }
  }

  async restore() {
    try {
      const s = await idb<{ data: Uint8Array; name: string } | undefined>('readonly', (q) => q.get(KEY));
      if (!s) return;
      const doc = decodeProject(s.data);
      this.name = s.name;
      this.app.store.replace(doc);
      this.savedRevision = this.app.store.revision;
      if (doc.models.length) { this.app.frame(true); this.onSaved('Saved in this browser'); }
    } catch (e) {
      console.error(e);
      this.app.toast('The last autosaved project couldn\'t be opened.', 'error');
    }
  }

  newProject() {
    if (this.app.store.doc.models.length && !confirm('Start a new project? The current one is replaced, so save it first if you want to keep it.')) return;
    this.app.cancelLive();
    this.name = 'project';
    this.app.store.replace(emptyProject());
  }

  open() {
    const input = document.createElement('input');
    input.type = 'file';
    input.multiple = true;
    input.accept = '.w3dm,.stl,.obj,.3mf';
    input.onchange = () => { if (input.files?.length) void this.load([...input.files]); };
    input.click();
  }

  async load(list: File[]) {
    const { app } = this;
    for (const f of list) {
      const dot = f.name.lastIndexOf('.'), base = dot > 0 ? f.name.slice(0, dot) : f.name, ext = f.name.slice(dot + 1).toLowerCase();
      try {
        const data = new Uint8Array(await f.arrayBuffer());
        if (ext === 'w3dm') {
          const doc = decodeProject(data);
          if (app.store.doc.models.length && !confirm(`Open "${f.name}"? It replaces the current project, so save that first if you want to keep it.`)) continue;
          app.cancelLive();
          this.name = base;
          app.store.replace(doc);
        } else if (ext === 'stl') app.addMeshes('Import STL', [{ name: base, mesh: readSTL(data) }]);
        else if (ext === 'obj') { const o = readOBJ(new TextDecoder().decode(data)); app.addMeshes('Import OBJ', o.map((q) => ({ ...q, name: o.length === 1 ? base : q.name }))); }
        else if (ext === '3mf') { const o = read3MF(data); app.addMeshes('Import 3MF', o.map((q) => ({ ...q, name: o.length === 1 ? base : q.name }))); }
        else throw new Error(`"${f.name}" isn't an STL, OBJ, 3MF or project file.`);
        app.frame();
      } catch (e) { app.fail(e); }
    }
  }

  saveProject() {
    this.app.applyLive();
    download(encodeProject(this.app.store.doc), `${this.name}.w3dm`);
  }

  /** Exports the selected models, or all visible ones when nothing is selected. */
  export(kind: 'stl' | '3mf' | 'obj') {
    const { app } = this;
    app.applyLive();
    const picked = app.store.selectedModels, list = (picked.length ? picked : app.store.doc.models).filter((m) => app.store.isVisible(m));
    if (!list.length) return app.toast('There are no visible models to export.');
    try {
      const items = list.map((m) => ({ name: m.name, mesh: app.worldMesh(m) })), mats = app.store.doc.materials;
      const data = kind === 'stl' ? writeSTL(items) : kind === '3mf' ? write3MF(items, mats) : writeOBJ(items, mats);
      const name = list.length === 1 ? list[0].name : this.name;
      download(data, kind === 'obj' ? `${name} obj.zip` : `${name}.${kind}`);
      const open = items.filter((i) => i.mesh.triangleCount < 300_000 && !i.mesh.topo.closed).map((i) => `"${i.name}"`);
      app.toast(`Exported ${list.length === 1 ? `"${list[0].name}"` : `${list.length} models`}.${open.length ? ` ${open.join(', ')} ${open.length === 1 ? 'isn\'t a closed solid' : 'aren\'t closed solids'}, so a slicer may complain.` : ''}`);
    } catch (e) { app.fail(e); }
  }
}

function download(data: Uint8Array<ArrayBuffer>, name: string) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([data], { type: 'application/octet-stream' }));
  a.download = name.replace(/[\\/:*?"<>|]/g, '_');
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 10_000);
}
