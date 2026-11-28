/*
 * InkEditor — the host's drawing tools for Scry Ink.
 * Draws into a ScryInk layer (see scry/annotate.js) and reports every change as an ink:* message.
 * Marks and undo history are kept per image; all coordinates are image natural pixels.
 */
(function (global) {
    "use strict";

    const { COLORS, SIZES } = global.ScryInk;
    const KEYS = { v: "hand", p: "pen", l: "line", a: "arrow", o: "ellipse", t: "text", e: "eraser" };
    const SHAPES = ["line", "arrow", "ellipse"];
    const UI = ".inkbar, .ink-text, .zoombar";
    const FONT = "\"Radio Canada\", Roboto, sans-serif";
    const LIVE_MS = 40;          // ink:live at most once per this many ms
    const PEN_MIN_PX = 0.75;     // drop pen points closer than this (screen px)
    const PEN_RDP_PX = 0.6;      // simplification tolerance (screen px)
    const ERASE_PX = 10;         // eraser reach (screen px)
    const SNAP = Math.PI / 12;   // 15°

    const r1 = (n) => Math.round(n * 10) / 10;
    const round = (pts) => pts.map(r1);
    const isTyping = (t) => !!(t && t.closest && t.closest("input, textarea, select, [contenteditable]"));

    // ---------- hit testing (image px) ----------
    function segDist(px, py, ax, ay, bx, by) {
        const dx = bx - ax, dy = by - ay;
        const l2 = dx * dx + dy * dy;
        const t = l2 ? Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / l2)) : 0;
        return Math.hypot(px - ax - t * dx, py - ay - t * dy);
    }

    function polyDist(px, py, pts) {
        if (pts.length < 4) return pts.length ? Math.hypot(px - pts[0], py - pts[1]) : Infinity;
        let d = Infinity;
        for (let i = 2; i < pts.length; i += 2) {
            d = Math.min(d, segDist(px, py, pts[i - 2], pts[i - 1], pts[i], pts[i + 1]));
        }
        return d;
    }

    function ellipsePts(it) {
        const out = [];
        for (let i = 0; i <= 72; i++) {
            const a = (i / 72) * Math.PI * 2;
            out.push(it.cx + Math.cos(a) * it.rx, it.cy + Math.sin(a) * it.ry);
        }
        return out;
    }

    let measureCtx = null;
    function textWidth(text, px) {
        measureCtx = measureCtx || document.createElement("canvas").getContext("2d");
        measureCtx.font = `700 ${px}px ${FONT}`;
        return measureCtx.measureText(text).width;
    }

    class InkEditor {
        /**
         * @param {{stage:HTMLElement, pz:PanZoom, layer:object, toolbar:HTMLElement, send:(msg:object)=>void}} opts
         */
        constructor({ stage, pz, layer, toolbar, send }) {
            this.stage = stage;
            this.pz = pz;
            this.layer = layer;
            this.bar = toolbar;
            this.send = send || (() => {});

            this.tool = "hand";
            this.color = COLORS[0];
            this.sizeIdx = 1;

            /** @type {Map<string, {items:Map<string,object>, seq:Map<string,number>, undo:object[], redo:object[]}>} */
            this.books = new Map();
            this.imgId = null;
            this.draw = null;    // the in-progress gesture
            this.text = null;    // the open text input
            this.space = false;  // Space held = temporary pan
            this._seq = 0;
            this._live = { t: 0, at: 0, item: null, sent: false };
            this._reveal = false;

            this._bindStage();
            this._bindToolbar();
            this._bindKeys();
            this.setTool("hand");
            this.setColor(this.color);
            this.setSize(this.sizeIdx);
            this._setVisible(false);
        }

        // ---------- public API ----------

        /** PanZoom asks this on pointerdown / dblclick. */
        canPan(e) {
            if (e.target && e.target.closest && e.target.closest(UI)) return false;
            if (e.button === 1) return true;
            if (this.draw) return false;
            return this.tool === "hand" || this.space;
        }

        /** Switch the layer to image `id` (natural size w×h); null when nothing is presented. */
        showImage(id, w, h) {
            id = id || null;
            if (id === this.imgId) {
                if (id) this.layer.setImageSize(w, h);
                return;
            }
            this._commitText();
            this._cancelGesture();
            this.imgId = id;
            this._setVisible(!!id);
            this.layer.setLive(null);
            if (id) {
                this.layer.setImageSize(w, h);
                this.layer.setItems([...this._book(id).items.values()]);
                // The image fades in once decoded; keep its marks hidden until it's fitted.
                this.layer.svg.style.opacity = "0";
                this._reveal = true;
            } else {
                this.layer.setItems([]);
            }
            this._sync();
        }

        /** Forget an image's marks (the image was removed). */
        removeImage(id) {
            if (id === this.imgId) {
                this._discardText();
                this._cancelGesture();
                this.imgId = null;
                this.layer.setItems([]);
                this.layer.setLive(null);
                this._setVisible(false);
            }
            this.books.delete(id);
            this._sync();
        }

        /** Forget everything (all images were removed). */
        clearAll() {
            this._discardText();
            this._cancelGesture();
            this.books.clear();
            this.imgId = null;
            this.layer.setItems([]);
            this.layer.setLive(null);
            this._setVisible(false);
            this._sync();
        }

        /** ink:set messages for every image with marks, for a newly joined viewer. */
        greetMessages() {
            const out = [];
            for (const [img, b] of this.books) {
                if (b.items.size) out.push({ t: "ink:set", img, items: [...b.items.values()] });
            }
            return out;
        }

        /** Call from PanZoom's onChange: keeps the text input glued to the image. */
        onViewChange() {
            if (this._reveal && this.pz.img.naturalWidth && this.pz.img.complete) {
                this._reveal = false;
                const svg = this.layer.svg;
                svg.style.opacity = "";
                if (svg.animate) svg.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 200, easing: "ease" });
            }
            if (this.text) this._placeText();
        }

        setTool(tool) {
            if (!Object.values(KEYS).includes(tool)) return;
            if (tool !== "text") this._commitText();
            this._cancelGesture();
            this.tool = tool;
            this.stage.dataset.inkTool = tool;
            for (const b of this.bar.querySelectorAll("[data-tool]")) {
                const on = b.dataset.tool === tool;
                b.classList.toggle("is-active", on);
                b.setAttribute("aria-pressed", String(on));
            }
        }

        setColor(c) {
            if (!COLORS.includes(c)) return;
            this.color = c;
            this.bar.style.setProperty("--ink-color", c);
            for (const b of this.bar.querySelectorAll("[data-color]")) {
                const on = b.dataset.color === c;
                b.classList.toggle("is-active", on);
                b.setAttribute("aria-pressed", String(on));
            }
            if (this.text) { this.text.color = c; this._placeText(); this.text.el.focus(); }
        }

        setSize(i) {
            this.sizeIdx = Math.max(0, Math.min(SIZES.length - 1, i));
            for (const b of this.bar.querySelectorAll("[data-size]")) {
                const on = b.dataset.size === SIZES[this.sizeIdx].id;
                b.classList.toggle("is-active", on);
                b.setAttribute("aria-pressed", String(on));
            }
            if (this.text) {
                this.text.size = r1(SIZES[this.sizeIdx].text / this.pz.scale);
                this._placeText();
                this.text.el.focus();
            }
        }

        undo() {
            const b = this._cur();
            if (!b || this.draw) return;
            this._commitText();
            const op = b.undo.pop();
            if (!op) return;
            if (op.type === "add") this._remove(b, op.items.map((x) => x.id));
            else this._restore(b, op.items);
            b.redo.push(op);
            this._sync();
        }

        redo() {
            const b = this._cur();
            if (!b || this.draw) return;
            this._commitText();
            const op = b.redo.pop();
            if (!op) return;
            if (op.type === "add") this._restore(b, op.items);
            else this._remove(b, op.items.map((x) => x.id));
            b.undo.push(op);
            this._sync();
        }

        /** Remove every mark on the current image (one undo step). */
        clearMarks() {
            const b = this._cur();
            this._commitText();
            if (!b || !b.items.size) return;
            this._cancelGesture();
            const items = [...b.items.values()];
            this._remove(b, items.map((x) => x.id));
            this._push(b, { type: "del", items });
        }

        // ---------- model ----------
        _book(id) {
            let b = this.books.get(id);
            if (!b) { b = { items: new Map(), seq: new Map(), undo: [], redo: [] }; this.books.set(id, b); }
            return b;
        }

        _setVisible(on) {
            this.bar.hidden = !on;
            this.stage.classList.toggle("has-ink", on);
        }

        _cur() { return this.imgId ? this._book(this.imgId) : null; }

        _push(b, op) {
            b.undo.push(op);
            b.redo.length = 0;
            this._sync();
        }

        _imgOf(b) {
            for (const [id, x] of this.books) if (x === b) return id;
            return null;
        }

        _add(b, item) {
            b.items.set(item.id, item);
            if (!b.seq.has(item.id)) b.seq.set(item.id, ++this._seq);
            if (b === this._cur()) this.layer.add(item);
            this.send({ t: "ink:add", img: this._imgOf(b), item });
        }

        _remove(b, ids) {
            ids = ids.filter((id) => b.items.delete(id));
            if (!ids.length) return;
            if (b === this._cur()) this.layer.remove(ids);
            this.send({ t: "ink:del", img: this._imgOf(b), ids });
        }

        /** Put items back where they were in the stacking order. */
        _restore(b, items) {
            let top = 0;
            for (const id of b.items.keys()) top = Math.max(top, b.seq.get(id) || 0);
            if (items.every((it) => (b.seq.get(it.id) || Infinity) > top)) {
                // They belong on top of everything else: plain appends.
                for (const it of [...items].sort((x, y) => b.seq.get(x.id) - b.seq.get(y.id))) this._add(b, it);
                return;
            }
            for (const it of items) b.items.set(it.id, it);
            b.items = new Map([...b.items].sort((x, y) => b.seq.get(x[0]) - b.seq.get(y[0])));
            const all = [...b.items.values()];
            if (b === this._cur()) this.layer.setItems(all);
            this.send({ t: "ink:set", img: this._imgOf(b), items: all });
        }

        _commit(item) {
            const b = this._cur();
            if (!b) return;
            this._add(b, item);
            this._push(b, { type: "add", items: [item] });
        }

        /** Refresh history buttons. */
        _sync() {
            const b = this.imgId ? this.books.get(this.imgId) : null;
            const set = (act, ok) => { const el = this.bar.querySelector(`[data-ink="${act}"]`); if (el) el.disabled = !ok; };
            set("undo", b && b.undo.length);
            set("redo", b && b.redo.length);
            set("clear", b && b.items.size);
        }

        // ---------- live preview ----------
        _sendLive(item) {
            const L = this._live;
            L.item = item;
            const wait = LIVE_MS - (performance.now() - L.at);
            if (wait <= 0) this._flushLive();
            else if (!L.t) L.t = setTimeout(() => this._flushLive(), wait);
        }

        _flushLive() {
            const L = this._live;
            clearTimeout(L.t);
            L.t = 0;
            L.at = performance.now();
            L.sent = true;
            let item = L.item;
            if (item && item.kind === "pen") item = Object.assign({}, item, { pts: round(global.ScryInk.simplify(item.pts, PEN_RDP_PX / this.pz.scale)) });
            this.send({ t: "ink:live", img: this.imgId, item });
        }

        _endLive() {
            const L = this._live;
            clearTimeout(L.t);
            L.t = 0;
            L.item = null;
            this.layer.setLive(null);
            if (L.sent && this.imgId) this.send({ t: "ink:live", img: this.imgId, item: null });
            L.sent = false;
        }

        // ---------- pointer ----------
        _bindStage() {
            const s = this.stage;
            s.addEventListener("pointerdown", (e) => this._down(e));
            s.addEventListener("pointermove", (e) => this._move(e));
            s.addEventListener("pointerup", (e) => this._up(e, false));
            s.addEventListener("pointercancel", (e) => this._up(e, true));
            s.addEventListener("lostpointercapture", (e) => this._up(e, false));
        }

        _down(e) {
            const onUi = !!(e.target.closest && e.target.closest(UI));
            if (this.text && !this.text.el.contains(e.target) && !(e.target.closest && e.target.closest(".inkbar"))) {
                // A click elsewhere commits the text; it doesn't also place a new one.
                this._commitText();
                if (!this.canPan(e)) { e.preventDefault(); return; }
            }
            if (onUi || this.canPan(e) || !this.imgId || e.button !== 0 || this.draw) return;
            if (!this.pz.img.naturalWidth || this.pz.img.hidden) return;
            e.preventDefault();
            const p = this.pz.toImage(e.clientX, e.clientY);
            if (this.tool === "text") { this._openText(p); return; }

            this.stage.setPointerCapture(e.pointerId);
            const size = SIZES[this.sizeIdx];
            const d = this.draw = {
                pointer: e.pointerId,
                tool: this.tool,
                id: global.ScryInk.uid(),
                color: this.color,
                w: r1(size.px / this.pz.scale),
                start: p,
                cur: p,
                shift: e.shiftKey,
                alt: e.altKey,
                pts: [p.x, p.y],
                erased: [],
                last: p,
            };
            this.stage.classList.add("is-inking");
            if (d.tool === "eraser") this._eraseAlong(p, p);
            else this._preview();
        }

        _move(e) {
            const d = this.draw;
            if (!d || e.pointerId !== d.pointer) return;
            const evs = (e.getCoalescedEvents && e.getCoalescedEvents()) || [];
            if (!evs.length) evs.push(e);
            d.shift = e.shiftKey;
            d.alt = e.altKey;
            const minD = PEN_MIN_PX / this.pz.scale;
            for (const ev of evs) {
                const q = this.pz.toImage(ev.clientX, ev.clientY);
                if (d.tool === "pen") {
                    const n = d.pts.length;
                    if (Math.hypot(q.x - d.pts[n - 2], q.y - d.pts[n - 1]) >= minD) d.pts.push(q.x, q.y);
                } else if (d.tool === "eraser") {
                    this._eraseAlong(d.last, q);
                }
                d.last = q;
                d.cur = q;
            }
            if (d.tool !== "eraser") this._preview();
        }

        _up(e, cancel) {
            const d = this.draw;
            if (!d || e.pointerId !== d.pointer) return;
            this.draw = null;
            this.stage.classList.remove("is-inking");
            if (this.stage.hasPointerCapture && this.stage.hasPointerCapture(e.pointerId)) {
                this.stage.releasePointerCapture(e.pointerId);
            }
            if (d.tool === "eraser") {
                const b = this._cur();
                if (b && d.erased.length) this._push(b, { type: "del", items: d.erased });
                return;
            }
            const item = cancel ? null : this._build(d, true);
            if (item) this._commit(item);   // add first, then clear the preview: no flicker on viewers
            this._endLive();
        }

        /** Abort whatever is being drawn (no commit). */
        _cancelGesture() {
            const d = this.draw;
            if (!d) return;
            this.draw = null;
            this.stage.classList.remove("is-inking");
            try { this.stage.releasePointerCapture(d.pointer); } catch (_) { /* already released */ }
            if (d.tool === "eraser") {
                // Erasing already happened; keep it undoable.
                const b = this._cur();
                if (b && d.erased.length) this._push(b, { type: "del", items: d.erased });
            } else {
                this._endLive();
            }
        }

        _preview() {
            const item = this._build(this.draw, false);
            this.layer.setLive(item);
            this._sendLive(item);
        }

        /** Turn the gesture into an item; on the final build, null if it's too small to keep. */
        _build(d, final) {
            const base = { id: d.id, kind: d.tool, color: d.color, w: d.w };
            const k = this.pz.scale;
            if (d.tool === "pen") {
                const pts = final ? global.ScryInk.simplify(d.pts, PEN_RDP_PX / k) : d.pts;
                return Object.assign(base, { pts: round(pts) });
            }
            const s = d.start;
            let dx = d.cur.x - s.x, dy = d.cur.y - s.y;
            if (d.tool === "line" || d.tool === "arrow") {
                if (d.shift) {
                    const len = Math.hypot(dx, dy);
                    const a = Math.round(Math.atan2(dy, dx) / SNAP) * SNAP;
                    dx = Math.cos(a) * len;
                    dy = Math.sin(a) * len;
                }
                if (final && Math.hypot(dx, dy) * k < 3) return null;
                return Object.assign(base, { x1: r1(s.x), y1: r1(s.y), x2: r1(s.x + dx), y2: r1(s.y + dy) });
            }
            // ellipse
            if (d.shift) {
                const m = Math.max(Math.abs(dx), Math.abs(dy));
                dx = (dx < 0 ? -1 : 1) * m;
                dy = (dy < 0 ? -1 : 1) * m;
            }
            const c = d.alt
                ? { cx: s.x, cy: s.y, rx: Math.abs(dx), ry: Math.abs(dy) }
                : { cx: s.x + dx / 2, cy: s.y + dy / 2, rx: Math.abs(dx) / 2, ry: Math.abs(dy) / 2 };
            if (final && Math.max(c.rx, c.ry) * k < 2) return null;
            return Object.assign(base, { cx: r1(c.cx), cy: r1(c.cy), rx: r1(c.rx), ry: r1(c.ry) });
        }

        // ---------- eraser ----------
        _eraseAlong(a, b) {
            const book = this._cur();
            if (!book || !book.items.size) return;
            const tol = ERASE_PX / this.pz.scale;
            const steps = Math.max(1, Math.ceil(Math.hypot(b.x - a.x, b.y - a.y) / (tol / 2)));
            const hit = [];
            for (const it of book.items.values()) {
                for (let i = 0; i <= steps; i++) {
                    const t = i / steps;
                    if (this._hits(it, a.x + (b.x - a.x) * t, a.y + (b.y - a.y) * t, tol)) { hit.push(it); break; }
                }
            }
            if (!hit.length) return;
            this.draw.erased.push(...hit);
            this._remove(book, hit.map((x) => x.id));
        }

        _hits(it, x, y, tol) {
            const w = (it.w || 0) / 2;
            switch (it.kind) {
                case "pen": return polyDist(x, y, it.pts || []) <= w + tol;
                case "line": return segDist(x, y, it.x1, it.y1, it.x2, it.y2) <= w + tol;
                case "arrow": return segDist(x, y, it.x1, it.y1, it.x2, it.y2) <= w * 3 + tol;
                case "ellipse": return polyDist(x, y, ellipsePts(it)) <= w + tol;
                case "text": {
                    let r = null;
                    const el = this.layer.elementFor(it.id);
                    try { const bb = el && el.getBBox(); if (bb && bb.width > 0) r = bb; } catch (_) { /* not rendered */ }
                    if (!r) r = { x: it.x, y: it.y, width: textWidth(it.text, it.size), height: it.size * 1.2 };
                    return x >= r.x - tol && x <= r.x + r.width + tol && y >= r.y - tol && y <= r.y + r.height + tol;
                }
                default: return false;
            }
        }

        // ---------- text ----------
        _openText(p) {
            const el = document.createElement("input");
            el.type = "text";
            el.className = "ink-text";
            el.spellcheck = false;
            el.autocomplete = "off";
            el.maxLength = 200;
            el.setAttribute("aria-label", "Label text");
            this.text = { el, x: p.x, y: p.y, color: this.color, size: r1(SIZES[this.sizeIdx].text / this.pz.scale) };
            el.addEventListener("input", () => this._placeText());
            el.addEventListener("keydown", (e) => {
                e.stopPropagation();
                if (e.key === "Enter") { e.preventDefault(); this._commitText(); }
                else if (e.key === "Escape") { e.preventDefault(); this._discardText(); }
            });
            el.addEventListener("blur", () => {
                // Switching windows shouldn't end the label; clicking elsewhere in the app does.
                if (document.hasFocus()) this._commitText();
            });
            this.stage.appendChild(el);
            this._placeText();
            requestAnimationFrame(() => { if (this.text && this.text.el === el) el.focus(); });
        }

        _placeText() {
            const t = this.text;
            if (!t) return;
            const k = this.pz.scale;
            const px = t.size * k;
            const c = this.pz.toClient(t.x, t.y);
            const r = this.stage.getBoundingClientRect();
            const s = t.el.style;
            s.left = (c.x - r.left) + "px";
            s.top = (c.y - r.top) + "px";
            s.fontSize = px + "px";
            s.color = t.color;
            s.setProperty("--ink-stroke", t.color === "#15171c" ? "rgba(255,255,255,.7)" : "rgba(0,0,0,.6)");
            s.width = Math.ceil(textWidth(t.el.value || "M", px) + px * 0.6) + "px";
        }

        _commitText() {
            const t = this.text;
            if (!t) return;
            this.text = null;
            const text = t.el.value.replace(/\s+$/, "");
            t.el.remove();
            if (!text.trim() || !this.imgId) return;
            this._commit({ id: global.ScryInk.uid(), kind: "text", color: t.color, size: t.size, x: r1(t.x), y: r1(t.y), text });
        }

        _discardText() {
            const t = this.text;
            if (!t) return;
            this.text = null;
            t.el.remove();
        }

        // ---------- toolbar ----------
        _bindToolbar() {
            const bar = this.bar;
            // Keep focus where it is (e.g. in the text input) and stop Space from "pressing" a toolbar button.
            bar.addEventListener("mousedown", (e) => { if (e.target.closest("button")) e.preventDefault(); });
            bar.addEventListener("click", (e) => {
                const b = e.target.closest("button");
                if (!b || b.disabled) return;
                if (b.dataset.tool) this.setTool(b.dataset.tool);
                else if (b.dataset.color) this.setColor(b.dataset.color);
                else if (b.dataset.size) this.setSize(SIZES.findIndex((s) => s.id === b.dataset.size));
                else if (b.dataset.ink === "undo") this.undo();
                else if (b.dataset.ink === "redo") this.redo();
                else if (b.dataset.ink === "clear") this.clearMarks();
            });
        }

        // ---------- keys ----------
        _bindKeys() {
            document.addEventListener("keydown", (e) => this._keydown(e));
            document.addEventListener("keyup", (e) => this._keyup(e));
            window.addEventListener("blur", () => this._setSpace(false));
        }

        _setSpace(on) {
            this.space = on;
            this.stage.classList.toggle("ink-space", on);
        }

        _keydown(e) {
            if (isTyping(e.target)) return;
            if (e.defaultPrevented) return;
            const d = this.draw;
            if (e.key === " " || e.code === "Space") {
                // Only when nothing else wants Space (e.g. a focused sidebar button).
                if (!this.imgId || (e.target !== document.body && !this.stage.contains(e.target))) return;
                e.preventDefault();
                if (!e.repeat) this._setSpace(true);
                return;
            }
            if (d && (e.key === "Shift" || e.key === "Alt")) {
                e.preventDefault();
                d.shift = e.shiftKey;
                d.alt = e.altKey;
                if (SHAPES.includes(d.tool)) this._preview();
                return;
            }
            if (e.key === "Escape" && d) { e.preventDefault(); this._cancelGesture(); return; }
            const key = e.key.toLowerCase();
            if ((e.ctrlKey || e.metaKey) && !e.altKey) {
                if (!this.imgId) return;
                if (key === "z") e.shiftKey ? this.redo() : this.undo();
                else if (key === "y") this.redo();
                else return;
                e.preventDefault();
                return;
            }
            if (e.ctrlKey || e.metaKey || e.altKey || !this.imgId) return;
            if (KEYS[key]) this.setTool(KEYS[key]);
            else if (e.key === "[") this.setSize(this.sizeIdx - 1);
            else if (e.key === "]") this.setSize(this.sizeIdx + 1);
            else return;
            e.preventDefault();
        }

        _keyup(e) {
            if (e.key === " " || e.code === "Space") {
                if (this.space) e.preventDefault();
                this._setSpace(false);
                return;
            }
            const d = this.draw;
            if (d && (e.key === "Shift" || e.key === "Alt")) {
                e.preventDefault();
                d.shift = e.shiftKey;
                d.alt = e.altKey;
                if (SHAPES.includes(d.tool)) this._preview();
            }
        }
    }

    global.InkEditor = InkEditor;
})(window);
