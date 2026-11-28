/*
 * ScryInk — shared rendering for Scry annotations (pen, line, arrow, ellipse, text).
 * Marks live in an <svg class="ink-layer"> sized to the image's natural pixels; PanZoom
 * gives the layer the same transform as the image, so all coordinates are image pixels.
 * Used read-only by the web viewer and as the drawing surface by the host's ink editor.
 */
(function (global) {
    "use strict";

    const NS = "http://www.w3.org/2000/svg";
    const COLORS = ["#ff4d4f", "#ffb547", "#3ddc97", "#4da3ff", "#ffffff", "#15171c"];
    const SIZES = [
        { id: "s", px: 3, text: 18 },
        { id: "m", px: 6, text: 28 },
        { id: "l", px: 12, text: 44 },
    ];
    const EPS = 0.01;

    // ---------- helpers ----------
    const num = (v, d = 0) => (Number.isFinite(+v) ? +v : d);
    const fmt = (v) => String(Math.round(v * 100) / 100);
    const pos = (v, d) => { v = num(v, d); return v > 0 ? v : d; };
    const color = (c) => (typeof c === "string" && c.length < 40 ? c : COLORS[0]);

    function el(tag, attrs) {
        const e = document.createElementNS(NS, tag);
        if (attrs) for (const k in attrs) e.setAttribute(k, attrs[k]);
        return e;
    }

    function strokeAttrs(item) {
        return {
            fill: "none",
            stroke: color(item.color),
            "stroke-width": fmt(pos(item.w, 4)),
            "stroke-linecap": "round",
            "stroke-linejoin": "round",
        };
    }

    function uid() {
        const a = new Uint8Array(10);
        if (global.crypto && global.crypto.getRandomValues) global.crypto.getRandomValues(a);
        else for (let i = 0; i < a.length; i++) a[i] = Math.random() * 256;
        let s = "";
        for (const b of a) s += (b % 36).toString(36);
        return s;
    }

    // ---------- geometry ----------
    /** Flat [x,y,...] -> SVG path: quadratic curves through midpoints, passing through both ends. */
    function smoothPath(pts) {
        const n = Math.floor((pts ? pts.length : 0) / 2);
        if (n === 0) return "";
        const X = (i) => num(pts[i * 2]);
        const Y = (i) => num(pts[i * 2 + 1]);
        let d = "M" + fmt(X(0)) + " " + fmt(Y(0));
        if (n === 1) return d + "L" + fmt(X(0)) + " " + fmt(Y(0)); // zero-length: round cap draws a dot
        if (n === 2) return d + "L" + fmt(X(1)) + " " + fmt(Y(1));
        for (let i = 1; i < n - 1; i++) {
            const mx = (X(i) + X(i + 1)) / 2;
            const my = (Y(i) + Y(i + 1)) / 2;
            d += "Q" + fmt(X(i)) + " " + fmt(Y(i)) + " " + fmt(mx) + " " + fmt(my);
        }
        return d + "L" + fmt(X(n - 1)) + " " + fmt(Y(n - 1));
    }

    /** Ramer–Douglas–Peucker on a flat [x,y,...] array. Endpoints are always kept. */
    function simplify(pts, tolerance) {
        const n = Math.floor((pts ? pts.length : 0) / 2);
        if (n <= 2) return pts ? pts.slice(0, n * 2) : [];
        const tol2 = Math.max(0, num(tolerance)) ** 2;
        const keep = new Uint8Array(n);
        keep[0] = keep[n - 1] = 1;
        const stack = [[0, n - 1]];
        while (stack.length) {
            const [a, b] = stack.pop();
            const ax = pts[a * 2], ay = pts[a * 2 + 1];
            const dx = pts[b * 2] - ax, dy = pts[b * 2 + 1] - ay;
            const len2 = dx * dx + dy * dy;
            let best = -1, bestD = tol2;
            for (let i = a + 1; i < b; i++) {
                const px = pts[i * 2] - ax, py = pts[i * 2 + 1] - ay;
                let d2;
                if (len2 < 1e-12) d2 = px * px + py * py;
                else {
                    const t = Math.max(0, Math.min(1, (px * dx + py * dy) / len2));
                    const ex = px - t * dx, ey = py - t * dy;
                    d2 = ex * ex + ey * ey;
                }
                if (d2 > bestD) { bestD = d2; best = i; }
            }
            if (best > 0) {
                keep[best] = 1;
                stack.push([a, best], [best, b]);
            }
        }
        const out = [];
        for (let i = 0; i < n; i++) if (keep[i]) out.push(pts[i * 2], pts[i * 2 + 1]);
        return out;
    }

    // ---------- rendering ----------
    function renderPen(item) {
        const pts = Array.isArray(item.pts) ? item.pts : [];
        let single = pts.length <= 2;
        if (!single) {
            single = true;
            for (let i = 2; i < pts.length; i += 2) {
                if (Math.abs(pts[i] - pts[0]) > EPS || Math.abs(pts[i + 1] - pts[1]) > EPS) { single = false; break; }
            }
        }
        // A tap: a zero-length segment with round caps renders as a crisp dot and still hit-tests as stroke.
        return el("path", Object.assign(strokeAttrs(item), { d: smoothPath(single ? pts.slice(0, 2) : pts) }));
    }

    function renderLine(item) {
        const d = "M" + fmt(num(item.x1)) + " " + fmt(num(item.y1)) + "L" + fmt(num(item.x2)) + " " + fmt(num(item.y2));
        return el("path", Object.assign(strokeAttrs(item), { d }));
    }

    function renderArrow(item) {
        const w = pos(item.w, 4);
        const x1 = num(item.x1), y1 = num(item.y1), x2 = num(item.x2), y2 = num(item.y2);
        const len = Math.hypot(x2 - x1, y2 - y1);
        if (len < EPS) return renderLine(item);

        const ux = (x2 - x1) / len, uy = (y2 - y1) / len; // along the shaft
        const nx = -uy, ny = ux;                           // normal
        const head = Math.min(w * 4.5, len);               // short arrows: the head is the whole arrow
        const half = head * 0.52;
        const bx = x2 - ux * head, by = y2 - uy * head;   // head base centre

        const g = el("g");
        // The shaft stops at the head base, tucked slightly inside so there is no seam under the shadow.
        const tuck = Math.min(head * 0.35, len);
        const sx = x2 - ux * (head - tuck), sy = y2 - uy * (head - tuck);
        if (len > head * 0.75) {
            g.appendChild(el("path", Object.assign(strokeAttrs(item), {
                d: "M" + fmt(x1) + " " + fmt(y1) + "L" + fmt(sx) + " " + fmt(sy),
            })));
        }
        const c = color(item.color);
        g.appendChild(el("path", {
            d: "M" + fmt(x2) + " " + fmt(y2) +
                "L" + fmt(bx + nx * half) + " " + fmt(by + ny * half) +
                "L" + fmt(bx - nx * half) + " " + fmt(by - ny * half) + "Z",
            fill: c,
            stroke: c,
            "stroke-width": fmt(Math.max(w * 0.3, 0.5)),
            "stroke-linejoin": "round",
        }));
        return g;
    }

    function renderEllipse(item) {
        const cx = num(item.cx), cy = num(item.cy);
        const rx = Math.abs(num(item.rx)), ry = Math.abs(num(item.ry));
        if (rx < EPS || ry < EPS) {
            // SVG doesn't draw an ellipse with a zero radius; draw the degenerate line (or dot) instead.
            return renderLine({ color: item.color, w: item.w, x1: cx - rx, y1: cy - ry, x2: cx + rx, y2: cy + ry });
        }
        return el("ellipse", Object.assign(strokeAttrs(item), { cx: fmt(cx), cy: fmt(cy), rx: fmt(rx), ry: fmt(ry) }));
    }

    function renderText(item) {
        const size = pos(item.size, 28);
        const c = color(item.color);
        const dark = /^#(15171c|000|000000)$/i.test(c);
        const t = el("text", {
            x: fmt(num(item.x)),
            y: fmt(num(item.y)),
            fill: c,
            stroke: dark ? "rgba(255,255,255,.7)" : "rgba(0,0,0,.6)",
            "stroke-width": fmt(size * 0.14),
            "stroke-linejoin": "round",
            "paint-order": "stroke",
            "font-size": fmt(size),
            "font-weight": "700",
            "font-family": "\"Radio Canada\", Roboto, sans-serif",
            "dominant-baseline": "hanging",
        });
        t.style.whiteSpace = "pre";
        t.textContent = String(item.text == null ? "" : item.text);
        return t;
    }

    const RENDERERS = { pen: renderPen, line: renderLine, arrow: renderArrow, ellipse: renderEllipse, text: renderText };

    /** Render one mark. Unknown kinds give an empty <g> so ids still resolve. */
    function render(item) {
        const fn = item && RENDERERS[item.kind];
        const node = fn ? fn(item) : el("g");
        if (item && item.id != null) node.setAttribute("data-id", String(item.id));
        node.setAttribute("data-kind", item && item.kind ? String(item.kind) : "");
        return node;
    }

    // ---------- layer ----------
    function createLayer(stage) {
        const svg = el("svg", { class: "ink-layer", width: "1", height: "1", viewBox: "0 0 1 1", "aria-hidden": "true" });
        svg.style.position = "absolute";
        svg.style.left = "0";
        svg.style.top = "0";
        svg.style.transformOrigin = "0 0";
        svg.style.pointerEvents = "none";
        svg.style.overflow = "visible";
        const root = el("g", { class: "ink-root" });
        const marks = el("g", { class: "ink-marks" });
        const liveG = el("g", { class: "ink-live" });
        root.append(marks, liveG);
        svg.appendChild(root);
        stage.appendChild(svg);

        const byId = new Map();

        const layer = {
            svg,
            setImageSize(w, h) {
                w = pos(w, 1); h = pos(h, 1);
                svg.setAttribute("width", String(w));
                svg.setAttribute("height", String(h));
                svg.setAttribute("viewBox", "0 0 " + w + " " + h);
            },
            setItems(items) {
                byId.clear();
                const frag = document.createDocumentFragment();
                for (const it of items || []) {
                    if (!it) continue;
                    const node = render(it);
                    const old = byId.get(it.id);
                    if (old) old.remove();
                    byId.set(it.id, node);
                    frag.appendChild(node);
                }
                marks.replaceChildren(frag);
            },
            add(item) {
                if (!item) return null;
                const node = render(item);
                const old = byId.get(item.id);
                if (old && old.parentNode === marks) marks.replaceChild(node, old); // keep stacking order
                else marks.appendChild(node);
                byId.set(item.id, node);
                return node;
            },
            remove(ids) {
                for (const id of ids || []) {
                    const node = byId.get(id);
                    if (node) { node.remove(); byId.delete(id); }
                }
            },
            setLive(item) {
                liveG.replaceChildren();
                if (item) liveG.appendChild(render(item));
            },
            elementFor(id) {
                return byId.get(id) || null;
            },
        };
        return layer;
    }

    global.ScryInk = { COLORS, SIZES, uid, render, smoothPath, simplify, createLayer };
})(window);
