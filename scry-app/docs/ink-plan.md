# Scry Ink: drawing on the presented image

Goal: let the GM mark up the image, then have viewers see the marks live. The GM should be able to circle things, underline, point with arrows and write short labels.
Keep it simple, smooth and good-looking. Nothing beyond what's listed here.

## UX (host)

A floating vertical **ink toolbar** sits at the left edge of the stage, vertically centred. It uses the same glassy style as `.zoombar`: `rgba(20,23,31,.82)`, a `var(--line)` border, `backdrop-filter: blur(12px)`, 12px radius and `var(--shadow)`.
It only shows while an image is presented.

| Group | Contents |
|---|---|
| Tools | Pan/select hand (V), Pen (P), Line (L), Arrow (A), Ellipse (O), Text (T), Eraser (E) |
| Colours | 6 swatches: `#ff4d4f` red, `#ffb547` amber, `#3ddc97` green, `#4da3ff` blue, `#ffffff` white, `#15171c` black. Default is red. |
| Size | 3 dots, S / M / L = 3 / 6 / 12 screen px at draw time. Shortcuts `[` and `]`. Default is M. |
| History | Undo (Ctrl+Z), Redo (Ctrl+Shift+Z / Ctrl+Y), Clear marks on this image (trash icon, no confirm because it's undoable) |

- The active tool gets an accent background tint and the accent colour. The active swatch gets a 2px ring. Size dots are drawn in the current colour.
- **Hand** (default) keeps today's drag-to-pan. With any drawing tool, the left button draws. Hold **Space** or use the **middle mouse** button to pan meanwhile. The wheel always zooms.
- **Cursor:** a crosshair for shapes and the pen, a text cursor for Text, and a round "eraser" cursor for Eraser.
- **Pen:** freehand, smoothed. Use `getCoalescedEvents()` for smoothness and drop points closer than 0.75 screen px. On commit, simplify with RDP (tolerance about 0.6 screen px converted to image px).
- **Line / Arrow:** drag from start to end. **Shift** snaps the angle to 15° steps. This is the "underline" tool.
- **Ellipse:** drag a bounding box. **Shift** makes it a circle; **Alt** draws from the centre. This is the "circle things" tool.
- **Text:** click to place a single-line input at that point, styled with the current colour and size. Enter or a click elsewhere commits, Esc cancels, and empty text is discarded. Font size in screen px is S/M/L = 18/28/44, converted to image px.
- **Eraser:** press and drag. Any mark under the pointer is removed whole. Use `SVGGeometryElement.isPointInStroke` / `isPointInFill`, or a geometric hit test, with a tolerance of at least 8 screen px. One drag counts as one undo step.
- **Stroke widths** are stored in *image* pixels (`screen px / pz.scale`), so marks keep their size relative to the image on every device and at every zoom.
- **Shortcuts:** they must not fire while typing in an input. Existing keys stay: 0 fit, 1 actual size, arrows step images, Delete removes the image, +/- zoom.
- Marks are kept **per image**. Switching images shows that image's marks. Removing an image drops its marks.

## UX (viewer)

The viewer is read-only: it renders the marks for the presented image, including the GM's in-progress stroke live. There's no UI.

## Shared module: `scry/annotate.js` → `window.ScryInk`

```js
ScryInk.COLORS   // ["#ff4d4f","#ffb547","#3ddc97","#4da3ff","#ffffff","#15171c"]
ScryInk.SIZES    // [{id:"s",px:3,text:18},{id:"m",px:6,text:28},{id:"l",px:12,text:44}]
ScryInk.uid()    // short random id string
ScryInk.render(item) -> SVGElement            // one mark (a <g> or a shape) with data-id=item.id
ScryInk.smoothPath(pts) -> string             // flat [x,y,x,y,...] -> SVG path d (quadratic through midpoints)
ScryInk.simplify(pts, tolerance) -> pts       // RDP on flat array
ScryInk.createLayer(stage) -> layer
layer.svg                        // <svg class="ink-layer"> appended to stage; pointer-events:none; position:absolute; left/top 0; transform-origin 0 0
layer.setImageSize(w, h)         // sets width/height attrs + viewBox to natural image size
layer.setItems(items)            // replace all marks
layer.add(item)                  // append one (replaces if same id exists)
layer.remove(ids)                // remove by id array
layer.setLive(item | null)       // transient in-progress mark, drawn on top
layer.elementFor(id) -> SVGElement | null
```

### Item schema (all coordinates in image natural pixels; numbers rounded to 1 decimal)

```js
{ id, kind: "pen",     color, w, pts: [x,y,x,y,...] }
{ id, kind: "line",    color, w, x1, y1, x2, y2 }
{ id, kind: "arrow",   color, w, x1, y1, x2, y2 }       // filled triangular head, length ≈ w*4.5, the shaft stops at the head base
{ id, kind: "ellipse", color, w, cx, cy, rx, ry }        // no fill
{ id, kind: "text",    color, size, x, y, text }         // x,y = top-left of text box; font-size = size
```

Rendering style:
- Round caps and joins, no fill except the arrow head and text.
- All marks get a soft legibility shadow. Put `filter: drop-shadow(0 1px 1.5px rgba(0,0,0,.55))` on the layer's root `<g>` via CSS in `scry.css`.
- Text uses `font-family: "Radio Canada", Roboto, sans-serif`, weight 700, and `dominant-baseline: hanging`. It gets `paint-order: stroke` with a dark (`rgba(0,0,0,.6)`) or, for black text, light (`rgba(255,255,255,.7)`) stroke of width `size*0.14` and round joins.

## PanZoom changes (`scry/panzoom.js`)

- Add an option `layers: Element[]`. They get exactly the same transform as the img on every `_apply`, and the same positioning setup (`position:absolute; left:0; top:0; transform-origin:0 0`). Add `pz.addLayer(el)` too.
- Add an option `canPan(e) -> bool`, called on pointerdown. If it returns false, PanZoom ignores that pointer entirely (no pan, no pinch tracking) and ignores dblclick zoom. The default is always true.
- Panning is allowed with button 0 **or** 1 (middle). For button 1, call `e.preventDefault()` to stop autoscroll.
- Add `pz.toImage(clientX, clientY) -> {x, y}`, converting client coordinates to image natural px.
- Add `pz.toClient(x, y) -> {x, y}`, the inverse, giving client coordinates.
- Add an `onChange` callback, which must also fire on fit and show. It already does via `_apply`.

## Protocol additions (host → viewer)

```
ink:set  { img, items }      // replace all marks for image `img`
ink:add  { img, item }       // committed mark (also used for redo)
ink:del  { img, ids }        // removed marks (undo of add, eraser)
ink:live { img, item|null }  // in-progress pen/shape preview, throttled to ≤ 1 per 40ms; null clears
```

- In the message type these are written as `t: "ink:set"` and so on.
- `greet()` sends `ink:set` for every image that has marks, after the images.
- The viewer keeps `Map<imageId, Map<itemId, item>>`. It renders only the focused image's marks, plus the live mark if `img === focus`. On focus change it calls `layer.setItems(...)` and `layer.setImageSize(w, h)`, using the `w, h` from `list`.

## Work split

- **Agent A:** `scry/annotate.js`, `scry/panzoom.js` changes, `.ink-layer` CSS in `scry/scry.css`, and viewer integration in `scry/client.js` and `scry/index.html`.
- **Agent B:** the host editor. Create `scry-app/src/ink-editor.js`, add the toolbar markup to `scry-app/src/index.html`, toolbar CSS to `scry-app/src/host.css`, and wiring plus protocol in `scry-app/src/host.js`. Agent B codes against the contract above, without waiting for Agent A.
