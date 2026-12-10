# `@galfus/demos`

Unified interactive catalog of Galfus Engine demonstrations built on `@galfus/engine`.

## Quick Start

```bash
# Launch the interactive @clack/prompts + Fuse.js fuzzy browser
bun demo

# List demos grouped by category
bun demo --list

# Run a specific demo by ID or alias
bun demo 3d5
bun demo 3d16
bun demo plnt1
bun demo plnt2
bun demo plnt3
bun demo phys3d2
bun demo tutorial
bun demo ui3
bun demo ui4
bun demo ui5
bun demo ui6
bun demo ui7
bun demo ui8

# Run any demo in headless mode for N frames (CI / smoke testing)
bun demo phys3d2 --headless --frames 10
```

## Categories

`ui1` demonstrates the named `display` family and a `monospace` family using
JetBrains Mono with Noto Sans as an explicit fallback. JetBrains Mono is included
only in the demos package; its SIL Open Font License is in
`src/assets/fonts/LICENSE-JetBrainsMono.txt`.

The `ui3` demo shows the core-backed `@galfus/ui` button, button group, app
bar, and toolbar. Use Tab and Shift+Tab to move focus, and Enter, Space, or the
pointer to activate buttons. `ui4` demonstrates nested popovers and tooltips;
press Escape to close the top layer or exit when no layer is open. `ui5` exercises editable text and IME composition. `ui6` demonstrates selection and numeric controls. `ui7` demonstrates menus, dialogs and progress indicators; Escape closes the top layer or exits. `ui8` combines draggable split panels, menus, a dialog, editable fields and value controls with an interactive, animated Realm 3D. Select objects in the viewport, hierarchy or selector; edit their names and scale, and pause the animation. File actions are illustrative.

1. **Host & Interaction (`tutorial`, `interaction`, `trans-realm`)**
2. **User Interface (`ui1` .. `ui8`)**
3. **Physics & Anchors (`anchor1`, `phys3d1` .. `phys3d4`, `phys2d1` .. `phys2d4`)**
4. **Multiverse (`mv1`, `mv2`, `mv3`, `mv4`)**
5. **Realm 3D (`3d1` .. `3d16`)**
6. **Realm 2D & Animation (`2d1` .. `2d4`, `anim1`, `anim2`)**
7. **Planet (`plnt1`, `plnt2`, `plnt3`)**

`3d16` tests the generic editable-mesh foundation: press **1** to dig, **2** to raise, **R** to flatten, **U** to unload or reload the right region, **B** to reset the physics balls, and **O** to toggle camera orbit. Left and right arrows rotate the camera; Escape exits. The demo builds meshes directly and does not implement voxel storage or planet generation.

The three Planet demos use the default liquid mesher. It combines shallow layers and bulk water before triangulation, simplifies the geometry and assigns flat face normals. Their local connections run simulation and meshing in separate workers. The simulation runs every 100 ms, and each realm applies up to five mesh updates per second in its pre-render phase.

`plnt1` uses `@galfus/planet` to generate a 4×4×4-chunk asteroid with two materials, a curved water-filled vein, radial gravity and pore infiltration. The translucent faceted surface displays the materials. Animated flow bands are disabled to make the liquid geometry easier to inspect. Drag with the **right mouse button** to orbit the camera and use the **mouse wheel** to zoom. Press **G** to toggle chunk bounds, **E** to excavate a patch on the near side, **W** to add up to eight cell volumes of water at the vein entrance, and **P** to pause or resume the liquid. The inlet must have enough capacity; wait for water to flow before adding more. Escape exits. This is an in-memory scene without mesh LOD or persistence.

`plnt2` creates an in-memory aquarium spanning 4×4 horizontal chunks and two vertical chunk layers (32 chunks total). It has downward gravity, solid boundaries, layered terrain, a raised shelf, an initial pool and water falling from above. The **Water inlet** and **Drain** switches toggle continuous inflow and drainage independently. Both start on. Drag with the **right mouse button** to orbit and use the **mouse wheel** to zoom. Press **G** to toggle chunk bounds, **E** to excavate the shelf, **W** to inject up to eight cell volumes manually, and **P** to pause or resume the simulation. Escape exits. Manual injections require free capacity at the inlet.

`plnt3` starts with a small voxel lake and a waterfall on its far bank. The pump draws water from the lakebed and releases the same amount at the top of the waterfall. Drag with the **right mouse button** to orbit and use the **mouse wheel** to zoom. Press **W** to add water near the far bank, **P** to pause or resume the simulation, and **G** to show chunk bounds. Escape exits.
