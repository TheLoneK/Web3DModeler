# Web 3D Modeler

A polygon modeler that runs in the browser, made for designing parts to 3D print.
Nothing is uploaded: projects stay in the browser and in the files you save.

**Open it: https://thelonek.github.io/Web3DModeler/**

## What it does

- Box, cylinder, cone, sphere, torus, tube and wedge, with typed sizes in millimeters
- Object, vertex, edge and face modes with extrude, inset, bevel, loop cut, bridge, subdivide, connect, fill and merge
- Deleting that closes the surface behind it by default, so solids stay printable
- Union, subtract, intersect and slicing in two
- An outliner with layers, visibility and locking
- Material channels (color and roughness) for whole models or selected faces
- Opens STL, OBJ and 3MF. Exports 3MF (with colors), STL and OBJ
- A print check for open edges, volume and direction, and a repair tool
- Undo, autosave in the browser, and project files (`.w3dm`)

Press `?` in the app for the shortcuts.

## Working on it

```sh
npm install
npm run dev      # local server
npm test         # geometry tests
npm run build    # static site in dist/
```

Pushing to `main` tests, builds and publishes to GitHub Pages.

## How it is put together

| Path | What it holds |
| --- | --- |
| `src/core/mesh.ts` | `PolyMesh`: immutable n-gon mesh in flat arrays, edge connectivity, triangulation |
| `src/core/ops/` | Modeling tools. Each takes a mesh and a selection and returns a new mesh |
| `src/core/boolean.ts` | Booleans through [Manifold](https://github.com/elalish/manifold), run in a worker |
| `src/core/io.ts` | STL, OBJ, 3MF and project files |
| `src/core/store.ts` | The open project, selection and undo history |
| `src/view/` | Three.js drawing and picking |
| `src/app.ts` | Connects tools, pointer input and handles to the store |
| `src/ui/` | Panels, menus, shortcuts and files |

Units are millimeters with Z up. Coordinates are 32-bit floats, which is finer than
0.0001 mm at print-bed sizes. Scaling a model changes its mesh directly, so tool
sizes are always real millimeters.
