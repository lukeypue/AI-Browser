/*
 * AI Browser Site Brain — content script (perception + action layer).
 *
 * Runs at document_start in the top frame of every page. It has two jobs and nothing else:
 *   1. OBSERVE: turn the live DOM into a raw, structured, redacted description (elements with
 *      attributes, regions, result cards, page signals, settle state). All *semantics* — roles,
 *      facet keys, page types — are assigned by the Kotlin perception layer, so this file stays
 *      site-agnostic and testable.
 *   2. ACT: execute typed commands (click / type / select / set_range / scroll / dismiss /
 *      navigate / back / settle) addressed by element id from the last observation.
 *
 * Privacy: password fields are never reported; on sign-in / challenge pages no input values and
 * no text are reported; emails and phone numbers are stripped before anything leaves the page.
 * The script talks only to the app process over the native port "aibrowser".
 */
(() => {
  if (window.__aiBrowserBrainInstalled) return;
  window.__aiBrowserBrainInstalled = true;
  const documentId = Date.now().toString(36) + '-' + Math.random().toString(36).slice(2);
  let navigationPending = false;

  const MAX_ELEMENTS = 380;
  const MAX_ITEMS = 120;
  const NAME_MAX = 80;
  const NEAR_MAX = 90;
  const DETAIL_TEXT_MAX = 30000;

  // ------------------------------------------------------------------ utilities
  const clean = (v) => (v == null ? "" : String(v)).replace(/\s+/g, " ").trim();
  const emailRe = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
  const phoneRe = /(?<![0-9])(?:\+?1[\s.-]?)?\(?[0-9]{3}\)?[\s.-]?[0-9]{3}[\s.-]?[0-9]{4}(?![0-9])/g;
  const redact = (v, max) => {
    let t = clean(v).replace(emailRe, "[email]").replace(phoneRe, "[phone]");
    return t.length > max ? t.slice(0, max) : t;
  };
  const lower = (v) => clean(v).toLowerCase();

  function visible(el) {
    if (!el || el.nodeType !== 1) return false;
    if (el.getAttribute("aria-hidden") === "true") return false;
    const style = window.getComputedStyle(el);
    if (!style || style.display === "none" || style.visibility === "hidden" || parseFloat(style.opacity || "1") < 0.05) return false;
    const r = el.getBoundingClientRect();
    if (r.width < 1 && r.height < 1) {
      // Input elements can be visually replaced (custom checkboxes); treat labelled ones as visible.
      const tag = el.tagName;
      if (tag === "INPUT" && (el.type === "checkbox" || el.type === "radio") && el.labels && el.labels.length) return true;
      return false;
    }
    return true;
  }

  function inViewport(r) {
    const h = window.innerHeight || document.documentElement.clientHeight;
    const w = window.innerWidth || document.documentElement.clientWidth;
    return r.bottom > 0 && r.top < h && r.right > 0 && r.left < w;
  }

  function bbox(el) {
    const r = el.getBoundingClientRect();
    return [Math.round(r.left), Math.round(r.top + window.scrollY), Math.round(r.width), Math.round(r.height)];
  }

  function textOf(el, max) {
    if (!el) return "";
    let t = el.innerText;
    if (t == null || t === "") t = el.textContent;
    return clean(t).slice(0, max);
  }

  // Text with a space between every text node (innerText glues adjacent inline spans together).
  function spacedText(el, max) {
    if (!el) return "";
    const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT, null);
    const parts = [];
    let total = 0;
    while (walker.nextNode()) {
      const n = walker.currentNode;
      const parent = n.parentElement;
      if (parent && /^(SCRIPT|STYLE|NOSCRIPT|TEMPLATE)$/.test(parent.tagName)) continue;
      const t = clean(n.nodeValue);
      if (!t) continue;
      parts.push(t);
      total += t.length + 1;
      if (total > max * 2) break;
    }
    return clean(parts.join(" ")).slice(0, max);
  }

  // Primary listing evidence excludes recommendation cards and controls. Their prices
  // and descriptions belong to other items and cannot verify this listing's details.
  function primaryText(scope, cards, max) {
    const excluded = new Set(cards);
    const walker = document.createTreeWalker(scope, NodeFilter.SHOW_TEXT, null);
    const parts = [];
    let total = 0, visited = 0;
    while (walker.nextNode() && visited++ < 6000) {
      const node = walker.currentNode, parent = node.parentElement;
      if (!parent || !visible(parent) || parent.closest('script, style, noscript, template, select, button, form, nav, header, footer, [role=navigation]')) continue;
      let inCard = false;
      for (let n = parent; n && scope.contains(n); n = n.parentElement) {
        if (excluded.has(n)) { inCard = true; break; }
        if (n === scope) break;
      }
      if (inCard) continue;
      const text = clean(node.nodeValue);
      if (!text) continue;
      parts.push(text); total += text.length + 1;
      if (total >= max) break;
    }
    return clean(parts.join(" ")).slice(0, max);
  }

  // The selected control occurrence binds one before/after pair. A separate weak
  // identity binds its prose node even if clicking removes the control.
  const textIdentities = new WeakMap();
  let nextTextIdentity = 1, lastTextTargets = new Map(), clickedTextTarget = null;
  let lastProseScope = null, lastProseCards = [];
  const textExcluded = 'button,a,input,select,textarea,summary,[contenteditable=true],[role=button],[role=link],nav,header,footer,aside,form,script,style,noscript,template,figure,svg,[role=navigation],[role=contentinfo],[role=alert],[role=status],[aria-live]';
  function proseTarget(control, scope, cards) {
    if (!scope || !scope.contains(control) || control.parentElement?.closest('nav,header,footer,aside,form') ||
        cards.some(card => card.contains(control))) return null;
    const usable = node => {
      if (!node || node === scope || !scope.contains(node) || node.matches('body,html,main,[role=main]') ||
          node.closest(textExcluded) || cards.some(card => card.contains(node) || node.contains(card)) ||
          node.querySelector('nav,header,footer,aside,form,input,select,textarea')) return false;
      // A bounded prefix is sufficient to identify a prose passage.
      const walker = document.createTreeWalker(node, NodeFilter.SHOW_TEXT);
      let letters = 0;
      for (let i = 0; i < 128 && walker.nextNode(); i++) {
        if (walker.currentNode.parentElement.closest(textExcluded)) continue;
        letters += clean(walker.currentNode.nodeValue.slice(0,256)).length;
        if (letters >= 40) return true;
      }
      return false;
    };
    const ref = clean(control.getAttribute('aria-controls'));
    if (ref) {
      if (ref.length > 128 || /\s/.test(ref)) return null;
      const target = document.getElementById(ref);
      return usable(target) ? target : null;
    }
    if (control.tagName === 'SUMMARY' && control.parentElement?.tagName === 'DETAILS')
      return usable(control.parentElement) ? control.parentElement : null;
    let branch = control;
    for (let depth = 0; branch && branch !== scope && depth < 3; depth++, branch = branch.parentElement) {
      const previous = branch.previousElementSibling;
      if (usable(previous) && !previous.querySelector('button,a,[role=button],[role=link]')) return previous;
      const parent = branch.parentElement;
      if (!parent || parent === scope || parent.matches('article,main,body,html,nav,header,footer,form')) break;
      if (Array.from(parent.childNodes).slice(0,64).some(node => node.nodeType === Node.TEXT_NODE &&
          clean(node.nodeValue.slice(0,256)).length >= 40) && usable(parent)) return parent;
    }
    return null;
  }

  function localScrollPositions(target) {
    const positions = [];
    function remember(el) {
      if (el.scrollLeft || el.scrollTop || el.scrollHeight > el.clientHeight + 1 || el.scrollWidth > el.clientWidth + 1) {
        const style = getComputedStyle(el);
        if (/(auto|scroll|hidden|clip)/.test(style.overflowX + ' ' + style.overflowY))
          positions.push([el, el.scrollLeft, el.scrollTop]);
      }
    }
    const descendants = document.createTreeWalker(target, NodeFilter.SHOW_ELEMENT);
    let child = target, visited = 0;
    do {
      if (++visited > 256) return null;
      if (!child.closest(textExcluded)) remember(child);
    } while ((child = descendants.nextNode()));
    let depth = 0;
    for (let el = target.parentElement; el && el !== document.body && el !== document.documentElement; el = el.parentElement) {
      if (++depth > 32) return null;
      remember(el);
    }
    return positions;
  }

  // Accept or reject entire line fragments together. Split a range only where
  // clipping crosses its rendered text, with a shared geometry-read ceiling.
  function visibleCharacters(node, clip, budget) {
    const range = document.createRange(), text = node.nodeValue;
    const {left,right,top,bottom} = clip;
    function count(start, end) {
      if (!end || start === end) return 0;
      if (--budget.geometry < 0) return null;
      range.setStart(node,start); range.setEnd(node,end);
      const rects = Array.from(range.getClientRects()).filter(r => r.width > 0 && r.height > 0);
      if (!rects.some(r => r.right > left && r.left < right && r.bottom > top && r.top < bottom)) return 0;
      if (rects.every(r => r.left >= left && r.right <= right && r.top >= top && r.bottom <= bottom))
        return text.slice(start,end).replace(/\s/g,'').length;
      if (end-start === 1) return !/\s/.test(text[start]) && rects.some(r =>
        Math.min(r.right,right)-Math.max(r.left,left) >= r.width*0.9 &&
        Math.min(r.bottom,bottom)-Math.max(r.top,top) >= r.height*0.9) ? 1 : 0;
      const middle = Math.floor((start+end)/2), first = count(start,middle);
      if (first === null) return null;
      const second = count(middle,end);
      return second === null ? null : first + second;
    }
    return count(0,text.length);
  }
  function textBudget() { return {remaining:8192, geometry:512, cache:new WeakMap()}; }

  // The bounded passage is transient in this page. Only counts and a closed
  // reason leave the renderer. A different passage cannot verify the old one.
  function textSample(row, binding, sample, phase) {
    const initial = binding.initial;
    if (phase === 'observe') binding.initial = sample;
    else if (!initial || (phase === 'dispatch'
        ? sample.passage !== initial.passage || sample.visibleChars !== initial.visibleChars
        : !sample.passage.startsWith(initial.passage))) return {...row, reason:'UNSUPPORTED'};
    return {...row, visibleChars:sample.visibleChars, totalChars:sample.totalChars, reason:'MEASURED'};
  }

  function measureTextTarget(binding, budget, phase) {
    const row = {control:binding.control, controlToken:binding.controlToken, targetToken:binding.targetToken,
      visibleChars:0, totalChars:0, reason:'UNBOUND'};
    const target = binding.target;
    if (!target) return row;
    if (!target.isConnected) return {...row, reason:'TARGET_GONE'};
    if (binding.scope !== lastProseScope || binding.url !== location.href ||
        target.parentElement !== binding.parent || !lastProseScope.contains(target) ||
        lastProseCards.some(card => card.contains(target) || target.contains(card)) ||
        target.closest(textExcluded) || (binding.width > 0 && binding.width !== target.clientWidth))
      return {...row, reason:'UNSUPPORTED'};
    if (!binding.scrolls || binding.scrolls.some(([el,x,y]) => !el.isConnected || el.scrollLeft !== x || el.scrollTop !== y))
      return {...row, reason:'UNSUPPORTED'};
    if (budget.cache.has(target)) return textSample(row,binding,budget.cache.get(target),phase);
    const walker = document.createTreeWalker(target, NodeFilter.SHOW_TEXT);
    let visited = 0, passage = '';
    while (walker.nextNode()) {
      if (++visited > 256) return {...row, visibleChars:0, totalChars:0, reason:'LIMIT'};
      const node = walker.currentNode, parent = node.parentElement;
      if (!parent || parent.closest(textExcluded)) continue;
      const text = node.nodeValue || '';
      if (row.totalChars + text.length > 8192 || text.length > budget.remaining) return {...row, visibleChars:0, totalChars:0, reason:'LIMIT'};
      budget.remaining -= text.length;
      row.totalChars += text.length;
      passage += text.replace(/\s/g,'');
      let left = -Infinity, right = Infinity, top = -Infinity, bottom = Infinity, hidden = false, depth = 0;
      for (let el = parent; el; el = el.parentElement) {
        if (++depth > 32) return {...row, visibleChars:0, totalChars:0, reason:'LIMIT'};
        const style = getComputedStyle(el);
        if (style.transform !== 'none' || (style.clipPath && style.clipPath !== 'none') || (style.clip && style.clip !== 'auto'))
          return {...row, visibleChars:0, totalChars:0, reason:'UNSUPPORTED'};
        if (style.display === 'none' || style.visibility === 'hidden' || style.visibility === 'collapse' ||
            el.getAttribute('aria-hidden') === 'true' || parseFloat(style.opacity || '1') < 0.05) hidden = true;
        if (style.display === 'contents' || el === document.body || el === document.documentElement) continue;
        const rect = el.getBoundingClientRect();
        // The viewport is deliberately excluded: scrolling a page is not expansion.
        // Local clipping and line clamps determine accessible description text.
        if (/(hidden|clip|auto|scroll)/.test(style.overflowX)) {left = Math.max(left, rect.left + el.clientLeft); right = Math.min(right, rect.left + el.clientLeft + el.clientWidth);}
        if (/(hidden|clip|auto|scroll)/.test(style.overflowY) || Number(style.webkitLineClamp) > 0) {top = Math.max(top, rect.top + el.clientTop); bottom = Math.min(bottom, rect.top + el.clientTop + el.clientHeight);}
      }
      if (hidden) continue;
      const count = visibleCharacters(node,{left,right,top,bottom},budget);
      if (count === null) return {...row, visibleChars:0, totalChars:0, reason:'LIMIT'};
      row.visibleChars += count;
    }
    const sample = {visibleChars:row.visibleChars, totalChars:row.totalChars, passage};
    budget.cache.set(target,sample);
    // Start the serialized row at zero if the passage cannot be compared.
    return textSample({...row, visibleChars:0, totalChars:0},binding,sample,phase);
  }
  function textExpansionObservation(scope, cards, elements) {
    lastProseScope = scope;
    lastProseCards = scope ? cards : [];
    if (!scope) { lastTextTargets = new Map(); clickedTextTarget = null; return null; }
    const targets = [], bindings = new Map(), budget = textBudget();
    // Keep the action being verified ahead of newly appeared disclosures.
    const clicked = clickedTextTarget ? measureTextTarget(clickedTextTarget,budget,'after') : null;
    const candidates = elements.filter(e => /\b(read more|show more|see more|view more|more details|view details|see full|show full|expand|full description|more)\b/i.test(e.name));
    const candidateIds = new Set(candidates.map(e => e.id));
    for (const e of elements) if (!candidateIds.has(e.id) && (e.tag === 'summary' || e.expanded != null)) candidates.push(e);
    for (const e of candidates.slice(0,32)) {
      if (targets.length === 16 || nextTextIdentity >= 9999998) break;
      const el = lastElements.get(e.id);
      if (!el) continue;
      const target = proseTarget(el,scope,cards);
      if (!target && !candidateIds.has(e.id)) continue;
      if (target && !textIdentities.has(target)) textIdentities.set(target, nextTextIdentity++);
      const binding = {control:e.id, controlToken:documentId+':control-'+nextTextIdentity++,
        targetToken:target ? documentId+':text-'+textIdentities.get(target) : '',
        target, parent:target?.parentElement, scope, url:location.href, width:target?.clientWidth,
        scrolls:target ? localScrollPositions(target) : []};
      bindings.set(e.id,binding); targets.push(measureTextTarget(binding,budget,'observe'));
    }
    lastTextTargets = bindings;
    return {document:documentId, targets, clicked};
  }

  // Label text without the text of the control it wraps (a <label> around a <select> would
  // otherwise include every option).
  function labelText(label, control, max) {
    const clone = label.cloneNode(true);
    clone.querySelectorAll("select, input, textarea, button, option").forEach((n) => n.remove());
    return clean(clone.textContent).slice(0, max);
  }

  function accessibleName(el) {
    const aria = el.getAttribute("aria-label");
    if (aria && clean(aria)) return clean(aria);
    const labelledBy = el.getAttribute("aria-labelledby");
    if (labelledBy) {
      const parts = labelledBy.split(/\s+/).map((id) => { const n = document.getElementById(id); return n ? textOf(n, 60) : ""; }).filter(Boolean);
      if (parts.length) return parts.join(" ");
    }
    if (el.labels && el.labels.length) {
      const t = Array.from(el.labels).map((l) => labelText(l, el, 60)).filter(Boolean).join(" ");
      if (t) return t;
    }
    const tag = el.tagName;
    if (tag === "INPUT") {
      const type = (el.type || "").toLowerCase();
      if (type === "submit" || type === "button" || type === "reset") return clean(el.value || el.getAttribute("value") || "");
      const ph = el.getAttribute("placeholder");
      if (ph) return clean(ph);
      const title = el.getAttribute("title");
      if (title) return clean(title);
      const name = el.getAttribute("name");
      if (name) return clean(name.replace(/[_\-\[\]]+/g, " "));
      return "";
    }
    if (tag === "SELECT" || tag === "TEXTAREA") {
      const ph = el.getAttribute("placeholder") || el.getAttribute("title") || el.getAttribute("name") || "";
      const prev = el.closest("label") || (el.previousElementSibling && el.previousElementSibling.tagName === "LABEL" ? el.previousElementSibling : null);
      return clean(prev ? labelText(prev, el, 60) : ph.replace(/[_\-\[\]]+/g, " "));
    }
    let t = textOf(el, NAME_MAX);
    if (!t) {
      const img = el.querySelector("img[alt], svg[aria-label], [aria-label]");
      if (img) t = clean(img.getAttribute("alt") || img.getAttribute("aria-label") || "");
    }
    if (!t) t = clean(el.getAttribute("title") || "");
    return t;
  }

  function nearbyText(el) {
    // Label-like context: a preceding label/legend/heading inside the same small container.
    const label = el.closest("label");
    const isChoice = el.tagName === "INPUT" && /^(checkbox|radio)$/i.test(el.type || "");
    // A checkbox's own label is its name; its *group* label (legend / heading / preceding text) is the context.
    if (label && !isChoice) return labelText(label, el, NEAR_MAX);
    let node = isChoice && label ? label : el;
    const fieldset = el.closest("fieldset");
    if (fieldset) { const legend = fieldset.querySelector(":scope > legend"); if (legend) return textOf(legend, NEAR_MAX); }
    const group = el.closest("[role=group][aria-label], [role=radiogroup][aria-label], [aria-labelledby]");
    if (group) {
      const byId = group.getAttribute("aria-labelledby");
      const labelled = byId ? document.getElementById(byId.split(/\s+/)[0]) : null;
      const t = labelled ? textOf(labelled, NEAR_MAX) : clean(group.getAttribute("aria-label") || "");
      if (t) return t;
    }
    for (let d = 0; d < 3 && node && node.parentElement; d++) {
      node = node.parentElement;
      const legend = node.querySelector(":scope > legend, :scope > label, :scope > h1, :scope > h2, :scope > h3, :scope > h4, :scope > span:first-child, :scope > div:first-child > label");
      if (legend && legend !== el && !legend.contains(el)) {
        const t = textOf(legend, NEAR_MAX);
        if (t) return t;
      }
      const prev = node.previousElementSibling;
      if (prev && /^(LABEL|LEGEND|H[1-6]|SPAN|P|DT|DIV)$/.test(prev.tagName) && prev.children.length <= 2) {
        const t = textOf(prev, NEAR_MAX);
        if (t && t.length <= NEAR_MAX) return t;
      }
    }
    return "";
  }

  function depthOf(el) {
    let d = 0;
    for (let n = el; n && n !== document.body; n = n.parentElement) d++;
    return d;
  }

  function samePath(u) {
    try {
      const url = new URL(u, location.href);
      return url;
    } catch (e) { return null; }
  }

  function baseDomain(host) {
    const parts = (host || "").toLowerCase().split(".");
    if (parts.length <= 2) return parts.join(".");
    const sld = new Set(["co", "com", "net", "org", "gov", "edu", "ac"]);
    if (sld.has(parts[parts.length - 2]) && parts[parts.length - 1].length === 2) return parts.slice(-3).join(".");
    return parts.slice(-2).join(".");
  }

  const ownBase = baseDomain(location.hostname);

  function hash32(s) {
    let h = 2166136261;
    for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); }
    return (h >>> 0).toString(16).padStart(8, "0");
  }

  // ------------------------------------------------------------------ regions
  const REGION_SELECTORS = [
    ["HEADER", "header, [role=banner]"],
    ["NAV", "nav, [role=navigation]"],
    ["FILTERS", "aside, [role=complementary], [class*=filter i], [id*=filter i], [class*=facet i], [id*=facet i], [class*=refine i], [id*=refine i], [data-testid*=filter i]"],
    ["FOOTER", "footer, [role=contentinfo]"],
    ["MAIN", "main, [role=main], article"]
  ];

  function dialogElements() {
    const out = [];
    document.querySelectorAll("[role=dialog], [role=alertdialog], [aria-modal=true], dialog[open]").forEach((d) => { if (visible(d) && inViewport(d.getBoundingClientRect())) out.push(d); });
    // Nonsemantic overlays need visible interactive content. Fixed page chrome and
    // empty decorative layers are not dialogs merely because they have a large box.
    const vh = window.innerHeight || 1, vw = window.innerWidth || 1;
    function exposedPrimaryReachable(panel) {
      const primary = document.querySelector("main, [role=main], article");
      if (!primary || primary.closest('[inert], [aria-hidden=true]')) return false;
      for (const x of [0.2, 0.5, 0.8]) for (const y of [0.2, 0.5, 0.8]) {
        const px = x * vw, py = y * vh;
        if (px >= panel.left && px <= panel.right && py >= panel.top && py <= panel.bottom) continue;
        const hit = document.elementFromPoint(px, py);
        if (!hit || !primary.contains(hit) || hit.closest('[inert], [aria-hidden=true]')) continue;
        // A separately mounted scrim may itself be inside main. Only exposed
        // ordinary primary content proves this landmark is nonmodal chrome.
        let node = hit;
        for (let depth = 0; node && depth < 32; depth++, node = node.parentElement) {
          const style = window.getComputedStyle(node);
          // Absolute leaf images are ordinary listing media, not covering layout
          // layers. All other positioned covering ancestors fail closed.
          const listingImage = node === hit && node.tagName === "IMG" &&
            (style.zIndex === "auto" || style.zIndex === "0");
          if (style.position === "fixed" || style.position === "absolute" && !listingImage) break;
          if (node === primary) return true;
        }
      }
      return false;
    }
    document.querySelectorAll("div, section").forEach((d) => {
      if (out.length > 6) return;
      const st = window.getComputedStyle(d);
      if (st.position !== "fixed") return;
      if (d.closest("header, nav, [role=banner], [role=navigation]")) return;
      const r = d.getBoundingClientRect();
      // A nonmodal landmark docked to an edge is page chrome, even when a
      // keyboard/short viewport makes its fixed height cover much of the page.
      // Explicit modal semantics (including descendants) remain authoritative.
      const dockedLandmark = d.getAttribute("role") === "region" &&
        d.getAttribute("aria-modal") !== "true" &&
        !out.some((dialog) => d.contains(dialog) || dialog.contains(d)) &&
        r.width >= 0.9 * vw && r.height > 0 && r.height <= 0.6 * vh &&
        (Math.abs(r.top) <= 1 || Math.abs(r.bottom - vh) <= 1);
      if (dockedLandmark && exposedPrimaryReachable(r)) return;
      const coverage = Math.max(0, Math.min(r.right, vw) - Math.max(r.left, 0)) *
        Math.max(0, Math.min(r.bottom, vh) - Math.max(r.top, 0));
      const interactive = Array.from(d.querySelectorAll("button, input, select, textarea, a[href], [role=button], [role=checkbox], [role=combobox]"))
        .some((c) => visible(c) && inViewport(c.getBoundingClientRect()));
      if (coverage > 0.35 * vw * vh && interactive && visible(d) && !out.some((o) => o.contains(d) || d.contains(o))) {
        const z = parseInt(st.zIndex || "0", 10);
        if (!(z > 5 || st.backgroundColor !== "rgba(0, 0, 0, 0)")) return;
        // Hit-testing resolves stacking contexts and click-through wrappers. A
        // large bounding box alone says nothing about whether it blocks content.
        let hits = 0;
        const left = Math.max(r.left, 0), top = Math.max(r.top, 0);
        const width = Math.min(r.right, vw) - left, height = Math.min(r.bottom, vh) - top;
        for (const x of [0.2, 0.5, 0.8]) for (const y of [0.2, 0.5, 0.8]) {
          const hit = document.elementFromPoint(left + x * width, top + y * height);
          if (hit && d.contains(hit)) hits++;
        }
        if (hits >= 6) out.push(d);
      }
    });
    return out;
  }

  function buildRegions() {
    const regions = [];
    const map = new Map();
    let i = 0;
    const dialogs = dialogElements();
    dialogs.forEach((d) => { const id = "r" + (i++); regions.push({ id, role: "DIALOG", bbox: bbox(d) }); map.set(d, id); });
    for (const [role, sel] of REGION_SELECTORS) {
      let nodes = [];
      try { nodes = Array.from(document.querySelectorAll(sel)); } catch (e) { nodes = []; }
      nodes.filter(visible).slice(0, 8).forEach((n) => {
        if (map.has(n)) return;
        const r = n.getBoundingClientRect();
        if (role === "FILTERS" && (r.width < 40 || r.height < 40)) return;
        if (role === "MAIN" && n.tagName === "ARTICLE" && r.height < 200) return;
        const id = "r" + (i++);
        regions.push({ id, role, bbox: bbox(n) });
        map.set(n, id);
      });
    }
    return { regions, map, dialogs };
  }

  function regionFor(el, map, dialogs) {
    // A nested main/filter region must not erase ownership by a modal overlay.
    const dialog = dialogs.find((d) => d.contains(el) && !dialogs.some((inner) => inner !== d && d.contains(inner) && inner.contains(el)));
    if (dialog) return { id: map.get(dialog), inDialog: true };
    for (let n = el; n && n !== document.body; n = n.parentElement) {
      if (map.has(n)) return { id: map.get(n), inDialog: dialogs.includes(n) };
    }
    return { id: null, inDialog: false };
  }

  // ------------------------------------------------------------------ result cards
  const sigCache = new WeakMap();
  function classSig(el) {
    const cached = sigCache.get(el);
    if (cached) return cached;
    const cls = Array.from(el.classList || []).filter((c) => !/\d{3,}|active|selected|hover|focus/i.test(c)).slice(0, 3).join(".");
    const sig = el.tagName + "." + cls;
    sigCache.set(el, sig);
    return sig;
  }

  const priceRe = /\$\s?[0-9]{1,3}(?:,[0-9]{3})+(?:\.[0-9]{2})?|\$\s?[0-9]+(?:\.[0-9]{2})?(?:\s?[kK]\b)?/;

  function findCards() {
    const links = Array.from(document.querySelectorAll("a[href]")).slice(0, 600).filter((a) => {
      const u = samePath(a.getAttribute("href"));
      return u && /^https?:$/.test(u.protocol) && baseDomain(u.hostname) === ownBase && visible(a) &&
        !a.closest('nav, header, footer, [role=navigation], [role=banner], [role=contentinfo]');
    });
    const containers = new Map(); // container -> Map(card -> sig)
    for (const a of links) {
      let card = a;
      let found = null;
      for (let d = 0; d < 7 && card && card !== document.body; d++) {
        const parent = card.parentElement;
        if (!parent) break;
        const sig = classSig(card);
        const siblings = Array.from(parent.children).filter((c) => classSig(c) === sig);
        const repeated = siblings.length >= 3 || (siblings.length === 2 && siblings.every((c) => priceRe.test(textOf(c, 400))));
        if (repeated && card.getBoundingClientRect().height >= 40) { found = { card, parent }; break; }
        card = parent;
      }
      if (!found) continue;
      if (!containers.has(found.parent)) containers.set(found.parent, new Map());
      const m = containers.get(found.parent);
      if (!m.has(found.card)) m.set(found.card, a);
    }
    let best = null, bestScore = -1;
    for (const [parent, cards] of containers) {
      if (cards.size < 2) continue;
      let withPrice = 0;
      for (const [card] of cards) if (priceRe.test(textOf(card, 400))) withPrice++;
      if (cards.size < 3 && withPrice < 2) continue;
      const score = cards.size + withPrice * 3;
      if (score > bestScore) { bestScore = score; best = { parent, cards, withPrice }; }
    }
    if (!best) return { cards: [], container: null, withPrice: 0 };
    return { cards: Array.from(best.cards.keys()), container: best.parent, withPrice: best.withPrice };
  }

  function cardInfo(card) {
    const text = spacedText(card, 500);
    // querySelectorAll excludes the root itself; whole-card anchors are common.
    const primary = (card.matches("a[href]") ? [card] : Array.from(card.querySelectorAll("a[href]"))).filter((a) => {
      const u = samePath(a.getAttribute("href"));
      return u && /^https?:$/.test(u.protocol) && baseDomain(u.hostname) === ownBase && visible(a);
    });
    let link = null, linkText = "";
    for (const a of primary) {
      const t = textOf(a, 160);
      if (t.length > linkText.length) { linkText = t; link = a; }
    }
    if (!link && primary.length) link = primary[0];
    const heading = card.querySelector("h1, h2, h3, h4, [role=heading], [class*=title i], [data-testid*=title i]");
    let title = heading ? textOf(heading, 160) : "";
    if (!title || title.length < 4) title = linkText;
    if (!title || title.length < 4) title = text.slice(0, 120);
    const priceMatch = text.match(priceRe);
    const href = link ? (samePath(link.getAttribute("href")) || {}).href || "" : "";
    const path = href ? href.replace(/^https?:\/\/[^/]+/, "").split("#")[0] : "";
    const key = hash32(lower(title) + "|" + (priceMatch ? priceMatch[0] : "") + "|" + path.split("?")[0]);
    const links = primary.filter((a) => (samePath(a.getAttribute("href")) || {}).href === href);
    return { key, title: redact(title, 160), price: priceMatch ? priceMatch[0] : null, href, text: redact(text, 400), link, links };
  }

  // ------------------------------------------------------------------ page signals
  const authPathRe = /(^|\/)(login|log-in|signin|sign-in|signup|sign-up|auth|oauth|checkpoint|sessions?\/new|password|account\/login|accounts\/login|identifier|challenge\/pwd|challenge\/totp|challenge\/az)(\/|$)/i;
  const authPhraseRe = /(log in to continue|login to continue|sign in to continue|sign up \/ log in|continue with google|continue with facebook|continue with apple|enter your password|forgot password|2-step verification|two-factor|verification code|enter the code|use your google account|sign in with)/i;
  const challengePhraseRe = /(verify you are human|verify that you are human|unusual traffic|confirm your identity|are you a robot|complete the captcha|enter the characters you see|checking your browser|just a moment|press and hold|security check|please verify|prove you're not a robot|access denied)/i;
  const challengePathRe = /(captcha|\/challenge|\/checkpoint|security-check|verify-you|are-you-human|cdn-cgi\/challenge|blocked)/i;
  const errorRe = /(page not found|404|not found|something went wrong|access denied|forbidden|503|service unavailable|error occurred|this page isn.t available)/i;
  const resultsTextRe = /\b([0-9][0-9,]*)\s+(results?|listings?|items?|matches|vehicles|cars|ads|found)\b|\bresults\s+for\b|\bshowing\s+[0-9]/i;

  // The element whose text/cards decide "is this a detail page": a large open dialog (marketplaces
  // render item details in a modal over the results) or the main content.
  function detailScope(dialogs) {
    const vh = window.innerHeight || 1, vw = window.innerWidth || 1;
    let best = null, bestCover = 0;
    const explicitDialogs = dialogs.filter((d) => d.matches('[role=dialog], [role=alertdialog], [aria-modal=true], dialog[open]'));
    const candidates = explicitDialogs.length ? explicitDialogs : dialogs;
    for (const d of candidates) {
      if (!explicitDialogs.length && textOf(d, 200).length < 40) continue;                     // scrims / backdrops carry no content
      const r = d.getBoundingClientRect(); const c = (r.width * r.height) / (vw * vh);
      const explicit = d.getAttribute("role") === "dialog" || d.getAttribute("aria-modal") === "true" ? 0.2 : 0;
      if (c + explicit > bestCover) { bestCover = c + explicit; best = d; }
    }
    return best && (explicitDialogs.length || bestCover >= 0.35) ? best : mainContent();
  }

  function computeSignals(elements, cards, dialogs, bodyText) {
    const vh = window.innerHeight || 1, vw = window.innerWidth || 1;
    let dialogCoverage = 0;
    for (const d of dialogs) { const r = d.getBoundingClientRect(); dialogCoverage = Math.max(dialogCoverage, (r.width * r.height) / (vw * vh)); }
    const scope = detailScope(dialogs);
    const scopedCards = scope === mainContent() ? cards : cards.filter((c) => scope.contains(c));
    const passwordFields = Array.from(document.querySelectorAll("input[type=password]")).filter(visible).length;
    const pathAndQuery = location.pathname + location.search;
    const lowerText = bodyText.toLowerCase();
    const challengeWidget = Array.from(document.querySelectorAll('iframe[src*="recaptcha"], iframe[src*="hcaptcha"], iframe[src*="turnstile"], iframe[src*="challenges.cloudflare"], iframe[src*="arkoselabs"], iframe[src*="funcaptcha"], iframe[src*="geo.captcha-delivery"], [class*="g-recaptcha"], [class*="h-captcha"], [class*="cf-turnstile"], [data-sitekey], #px-captcha, [id*="captcha" i]')).some(visible);
    const h1 = Array.from(scope.querySelectorAll("h1, h2, h3, h4, h5, h6, [role=heading]"))
      .find((heading) => visible(heading) && !scopedCards.some((card) => card.contains(heading)));
    const scopeText = textOf(scope, 60000);
    const priceCount = (scopeText.match(/\$\s?[0-9][0-9,]{2,}/g) || []).length;
    const primary = primaryText(scope, scopedCards, DETAIL_TEXT_MAX);
    const detailHint = !!h1 && !scopedCards.some((c) => c.contains(h1)) && priceRe.test(primary) && primary.length > 150 &&
      (/(description|details|about this|condition|seller|posted|listed|mileage|contact|message)/i.test(primary));
    const resultsHint = !detailHint && (cards.length >= 2 || (resultsTextRe.test(bodyText.slice(0, 4000)) && cards.length >= 1));
    const loginLinks = elements.filter((e) => /\b(log ?in|sign ?in|sign ?up)\b/i.test(e.name)).length;
    const sparse = elements.length < 18 && bodyText.length < 3500;
    return {
      passwordFields,
      authPath: authPathRe.test(pathAndQuery),
      authPhrases: authPhraseRe.test(bodyText.slice(0, 6000)),
      challengeWidget,
      challengePhrase: challengePhraseRe.test(bodyText.slice(0, 4000)) || challengePhraseRe.test(document.title || ""),
      challengePath: challengePathRe.test(pathAndQuery),
      dialog: dialogs.length > 0,
      dialogCoverage: Math.round(dialogCoverage * 100) / 100,
      sparse,
      textLength: bodyText.length,
      formCount: document.forms.length,
      resultsHint,
      detailHint,
      loginLinks,
      hasMain: !!document.querySelector("main, [role=main]"),
      errorHint: errorRe.test((document.title || "") + " " + bodyText.slice(0, 600)) && sparse,
      priceCount,
      h1: h1 ? redact(textOf(h1, 120), 120) : ""
    };
  }

  function mainContent() {
    return document.querySelector("main, [role=main]") || document.querySelector("article") || document.body;
  }

  // ------------------------------------------------------------------ observe
  const CANDIDATE_SELECTOR = 'a[href], button, input, select, textarea, [role=button], [role=link], [role=tab], [role=menuitem], [role=combobox], [role=listbox], [role=option], [role=checkbox], [role=radio], [role=switch], [role=searchbox], [role=textbox], [contenteditable=true], [aria-haspopup], [aria-expanded], summary, [tabindex="0"][class]';

  let lastElements = new Map();
  let lastListingLinks = new Map();
  const idOf = new WeakMap();
  const scrollIds = new WeakMap();
  let nextScrollId = 0;
  let lastScrollTarget = null;
  let lastScrollKind = "ROOT";
  let lastResultsScrollEligible = false;

  // The observed canonical results, not an unrelated large sidebar, own scrolling.
  function primaryResultsScroller() {
    const entries = Array.from(lastListingLinks.entries()).filter(([id, href]) => {
      const el = lastElements.get(id);
      return el && el.isConnected && el.tagName === "A" && el.href === href && visible(el) &&
        !el.disabled && el.getAttribute("aria-disabled") !== "true";
    });
    if (new Set(entries.map(([, href]) => href)).size < 2) return null;
    const links = entries.map(([id]) => lastElements.get(id));
    for (let node = links[0].parentElement; node && node !== document.body && node !== document.documentElement; node = node.parentElement) {
      if (!links.every(link => node.contains(link)) || !visible(node)) continue;
      const style = window.getComputedStyle(node), rect = node.getBoundingClientRect();
      if (!/(auto|scroll)/.test(style.overflowY) || node.clientHeight < 200 || node.scrollHeight <= node.clientHeight + 50) continue;
      if (!inViewport(rect)) continue;
      return node; // Innermost common ancestor of the one observed results group.
    }
    return null;
  }

  function scrollObservation(target) {
    if (target && !scrollIds.has(target)) scrollIds.set(target, ++nextScrollId);
    const kind = target ? "RESULTS_CONTAINER" : "ROOT";
    const id = documentId + (target ? ":scroll-" + scrollIds.get(target) : ":root");
    const y = Math.round(target ? target.scrollTop : window.scrollY);
    const height = Math.round(target ? target.clientHeight : window.innerHeight);
    const extent = Math.max(height, Math.round(target ? target.scrollHeight : Math.max(document.documentElement.scrollHeight || 0, document.body ? document.body.scrollHeight : 0)));
    if (![y, height, extent].every(v => Number.isSafeInteger(v) && v >= 0 && v <= 10000000) || height < 1 || y > extent - height + 1)
      return {kind:"UNKNOWN", id:documentId+":unknown", y:0, height:0, extent:0};
    return {kind, id, y:Math.min(y, extent-height), height, extent};
  }

  function observe() {
    const { regions, map, dialogs } = buildRegions();
    const { cards, container, withPrice } = findCards();
    const cardSet = new Set(cards);
    const cardInfos = cards.slice(0, MAX_ITEMS).map(cardInfo);
    const cardByLink = new Map();
    cardInfos.forEach((c) => { c.links.forEach((a) => cardByLink.set(a, c)); });

    let nodes = [];
    try { nodes = Array.from(document.querySelectorAll(CANDIDATE_SELECTOR)); } catch (e) { nodes = []; }
    const seen = new Set();
    const elements = [];
    const authHost = /^(accounts\.|login\.|signin\.|auth\.|id\.|sso\.|oauth\.|identity\.)/.test(location.hostname) || /(^|\.)(appleid\.apple\.com|login\.microsoftonline\.com|login\.live\.com|auth0\.com|okta\.com)$/.test(location.hostname);
    const authy = authHost || authPathRe.test(location.pathname) || document.querySelectorAll("input[type=password]").length > 0;

    const inViewportFirst = nodes.map((el, order) => ({ el, order, r: el.getBoundingClientRect() }));
    // Prefer visible elements; keep document order otherwise.
    inViewportFirst.sort((a, b) => (inViewport(b.r) - inViewport(a.r)) || (a.order - b.order));

    for (const { el } of inViewportFirst) {
      if (elements.length >= MAX_ELEMENTS) break;
      if (seen.has(el)) continue;
      seen.add(el);
      if (!visible(el)) continue;
      const tag = el.tagName.toLowerCase();
      const type = tag === "input" ? (el.type || "text").toLowerCase() : null;
      if (type === "password" || type === "hidden" || type === "file") continue;
      const region = regionFor(el, map, dialogs);
      const form = el.form || el.closest("form");
      const formHasSearch = !!(form && (form.querySelector('input[type=search], [role=searchbox], input[name*=search i], input[name=q], input[name=query], input[placeholder*=search i]') || /search/i.test(form.getAttribute("role") || "") || /search/i.test(form.action || "")));
      let card = null;
      for (let n = el; n && n !== document.body; n = n.parentElement) { if (cardSet.has(n)) { card = n; break; } }
      const cardMeta = card ? (cardByLink.get(el) || null) : null;
      const href = tag === "a" || el.getAttribute("role") === "link" ? el.getAttribute("href") : null;
      const url = href ? samePath(href) : null;
      let value = null, choices = [];
      if (!authy) {
        if (tag === "select") {
          const opts = Array.from(el.options || []);
          choices = opts.map((o) => clean(o.text || o.label || o.value)).filter(Boolean).slice(0, 120);
          const sel = opts[el.selectedIndex];
          value = sel ? clean(sel.text || sel.value) : "";
        } else if (tag === "input" && (type === "checkbox" || type === "radio")) {
          value = el.checked ? "on" : "";
        } else if (tag === "input" || tag === "textarea") {
          value = redact(el.value || "", 80);
        } else if (el.getAttribute("contenteditable") === "true") {
          value = redact(textOf(el, 80), 80);
        } else if (el.getAttribute("role") === "combobox" || el.getAttribute("role") === "listbox") {
          value = redact(el.getAttribute("aria-valuetext") || textOf(el, 60), 60);
          const listId = el.getAttribute("aria-controls") || el.getAttribute("aria-owns");
          const list = listId ? document.getElementById(listId) : null;
          if (list) choices = Array.from(list.querySelectorAll("[role=option], li")).map((o) => clean(o.textContent)).filter(Boolean).slice(0, 80);
        }
      }
      const name = authy ? "" : redact(accessibleName(el), NAME_MAX);
      const expanded = el.hasAttribute("aria-expanded") ? el.getAttribute("aria-expanded") === "true" : null;
      const listSize = card ? cards.length : 0;
      const parent = el.parentElement;
      const siblings = parent ? parent.children.length : 0;
      const idx = parent ? Array.prototype.indexOf.call(parent.children, el) : 0;
      elements.push({
        id: "a" + elements.length,
        tag,
        type,
        role: el.getAttribute("role") || null,
        name,
        placeholder: authy ? null : (el.getAttribute("placeholder") ? redact(el.getAttribute("placeholder"), 60) : null),
        region: region.id,
        bbox: bbox(el),
        visible: true,
        enabled: !(el.disabled || el.getAttribute("aria-disabled") === "true"),
        selected: !!(el.checked || el.selected || el.getAttribute("aria-selected") === "true" || el.getAttribute("aria-pressed") === "true" || el.getAttribute("aria-checked") === "true" || (el.getAttribute("aria-current") && el.getAttribute("aria-current") !== "false")),
        expanded,
        haspopup: !!(el.getAttribute("aria-haspopup") && el.getAttribute("aria-haspopup") !== "false"),
        href: url ? url.href : null,
        sameSite: url ? baseDomain(url.hostname) === ownBase : true,
        value,
        choices,
        near: authy ? "" : redact(nearbyText(el), NEAR_MAX),
        depth: depthOf(el),
        idx,
        siblings,
        inForm: !!form,
        submitType: (tag === "button" && (el.type || "submit").toLowerCase() === "submit" && !!form) || (tag === "input" && type === "submit"),
        min: el.getAttribute("min"),
        max: el.getAttribute("max"),
        cls: Array.from(el.classList || []).slice(0, 3),
        editable: el.getAttribute("contenteditable") === "true",
        rel: el.getAttribute("rel"),
        inCard: !!card,
        cardHasPrice: !!(card && priceRe.test(textOf(card, 400))),
        listSize,
        itemKey: cardMeta ? cardMeta.key : null,
        formHasSearch,
        inDialog: region.inDialog
      });
      idOf.set(el, elements[elements.length - 1].id);
    }
    // Keep a direct id -> element map for actions addressed by the last observation.
    const idMap = new Map();
    for (const el of seen) { const id = idOf.get(el); if (id) idMap.set(id, el); }
    lastElements = idMap;

    const bodyText = textOf(document.body, 12000);
    const signals = computeSignals(elements, cards, dialogs, bodyText);
    const authOrChallenge = signals.challengeWidget || (signals.passwordFields > 0 && (signals.sparse || signals.authPath || signals.authPhrases)) || authy;
    const items = authOrChallenge ? [] : cardInfos.map((c) => ({ key: c.key, title: c.title, price: c.price, href: c.href, text: c.text, aff: c.link && idOf.get(c.link) ? idOf.get(c.link) : null }));
    // Only the actual listing anchors from this observation qualify for same-tab training.
    lastListingLinks = new Map(authOrChallenge ? [] : elements.filter(e => e.itemKey && e.href && e.sameSite).map(e => [e.id, e.href]));
    lastResultsScrollEligible = !authOrChallenge && signals.resultsHint;
    lastScrollTarget = lastResultsScrollEligible ? primaryResultsScroller() : null;
    const scrollContext = scrollObservation(lastScrollTarget);
    lastScrollKind = scrollContext.kind;
    const scripts = Array.from(document.scripts).map((s) => s.src).filter(Boolean).map((s) => s.replace(/^https?:\/\/[^/]+/, "").split("?")[0]).filter((p) => /\.(m?js)$/.test(p)).slice(0, 25);
    const detailText = signals.detailHint && !authOrChallenge ? redact(primaryText(detailScope(dialogs), cards, DETAIL_TEXT_MAX), DETAIL_TEXT_MAX) : "";
    return {
      v: 3,
      documentId,
      scrollContext,
      textExpansion: textExpansionObservation(signals.detailHint && !authOrChallenge ? detailScope(dialogs) : null, cards, elements),
      url: location.href,
      host: location.host.toLowerCase(),
      title: authOrChallenge ? "" : redact(document.title || "", 120),
      readyState: document.readyState,
      ts: Date.now(),
      viewport: { w: window.innerWidth, h: window.innerHeight, scrollY: Math.round(window.scrollY), scrollH: Math.max(document.documentElement.scrollHeight || 0, document.body ? document.body.scrollHeight : 0) },
      settle: settleTracker.state(),
      signals,
      regions,
      elements,
      items,
      detailText,
      scripts,
      cardsWithPrice: withPrice
    };
  }

  // ------------------------------------------------------------------ settle tracker
  const settleTracker = (() => {
    let lastMutationAt = 0;
    let mutationsWindow = [];
    let lastResourceAt = 0;
    let observer = null;
    let perf = null;
    function install() {
      if (observer || !document.documentElement) return;
      observer = new MutationObserver((records) => {
        const now = performance.now();
        let counted = 0;
        for (const r of records) {
          if (r.type === "attributes") {
            const a = r.attributeName || "";
            if (a === "class" || a === "style" || a.startsWith("data-") || a === "aria-selected" || a === "tabindex") continue;
          }
          // Thumbnail src churn does not change listing controls/text. The next
          // semantic observation still verifies any genuine result/detail change.
          if (r.type === "attributes" && r.target && /^(IMG|SOURCE|VIDEO)$/.test(r.target.tagName || "") &&
              /^(src|srcset|sizes|poster|loading|decoding)$/.test(r.attributeName || "")) continue;
          counted++;
        }
        if (counted > 0) { lastMutationAt = now; mutationsWindow.push(now); }
        if (mutationsWindow.length > 200) mutationsWindow = mutationsWindow.slice(-100);
      });
      observer.observe(document.documentElement, { childList: true, subtree: true, attributes: true, characterData: true });
      try {
        perf = new PerformanceObserver((list) => {
          for (const e of list.getEntries()) {
            const name = e.name || "";
            if (/analytics|beacon|pixel|doubleclick|googletagmanager|facebook\.com\/tr|hotjar|segment|sentry|datadog|newrelic|collect\?/i.test(name)) continue;
            if (["beacon", "img", "image", "css", "video", "audio"].includes(e.initiatorType)) continue;
            lastResourceAt = Math.max(lastResourceAt, e.responseEnd || e.startTime + (e.duration || 0));
          }
        });
        perf.observe({ entryTypes: ["resource"] });
      } catch (e) { /* PerformanceObserver unavailable */ }
    }
    function busyCount() {
      try {
        return Array.from(document.querySelectorAll('[aria-busy="true"], [role=progressbar], progress:not([value="100"]), .spinner, .loading, .skeleton, [class*="skeleton" i], [class*="spinner" i], [class*="shimmer" i], [data-loading="true"]')).filter(el => visible(el) && inViewport(el.getBoundingClientRect())).length;
      } catch (e) { return 0; }
    }
    function state() {
      const now = performance.now();
      const mutRate = mutationsWindow.filter((t) => now - t < 500).length;
      const netIdle = now - lastResourceAt > 300;
      const domQuiet = now - lastMutationAt > 400 && mutRate < 3;
      const busy = busyCount();
      const ready = document.readyState === "complete" || document.readyState === "interactive";
      const idle = ready && netIdle && domQuiet && busy === 0;
      return { state: idle ? "IDLE" : (ready ? "BUSY" : "UNKNOWN"), mutRate, netIdleMs: Math.round(now - lastResourceAt), domQuietMs: Math.round(now - lastMutationAt), busy };
    }
    return { install, state };
  })();

  function waitSettle(capMs) {
    return new Promise((resolve) => {
      const started = performance.now();
      let idleSamples = 0;
      let lastSig = "";
      const tick = () => {
        const s = settleTracker.state();
        const sig = quickSignature();
        if (!navigationPending && s.state === "IDLE" && sig === lastSig) idleSamples++; else idleSamples = 0;
        lastSig = sig;
        const elapsed = performance.now() - started;
        if ((idleSamples >= 2 && elapsed >= 350) || elapsed >= capMs) {
          // If the destination never arrives, release the wait without crediting
          // the departing document as settled. Normal failures remain bounded.
          navigationPending = false;
          resolve({ ok: true, state: idleSamples >= 2 ? "IDLE" : "UNKNOWN", waitedMs: Math.round(elapsed), detail: s });
        } else setTimeout(tick, 150);
      };
      setTimeout(tick, 120);
    });
  }

  function quickSignature() {
    const b = document.body;
    if (!b) return "";
    const n = b.querySelectorAll("a,button,input,select,textarea,[role]").length;
    return location.href + "|" + n + "|" + (b.scrollHeight || 0) + "|" + (document.title || "");
  }

  // ------------------------------------------------------------------ actions
  function elementFor(id) {
    if (!id) return null;
    const el = lastElements instanceof Map ? lastElements.get(id) : null;
    if (el && el.isConnected && visible(el)) return el;
    return null;
  }

  function fire(el, type, init) {
    const Ctor = /^mouse|^click|^dblclick|^contextmenu/.test(type) ? MouseEvent : (/^pointer/.test(type) ? PointerEvent : Event);
    try { el.dispatchEvent(new Ctor(type, Object.assign({ bubbles: true, cancelable: true, composed: true, view: window }, init || {}))); } catch (e) { /* ignore */ }
  }

  function realClick(el, binding) {
    // Scrolling to a descendant button can itself scroll a clipped description.
    // Bring the disclosure region into the viewport without changing its contents.
    const anchor = binding?.target?.contains(el) ? binding.target : el;
    try { anchor.scrollIntoView({ block: "center", inline: "nearest", behavior: "instant" }); } catch (e) { try { anchor.scrollIntoView(); } catch (e2) {} }
    const r = el.getBoundingClientRect();
    const init = { clientX: Math.round(r.left + r.width / 2), clientY: Math.round(r.top + r.height / 2), button: 0, buttons: 1 };
    // Re-read after scrolling and immediately before activating the control.
    // Layout or content that changed while the action was queued earns no credit.
    if (binding && binding.url === location.href && binding.target === proseTarget(el,lastProseScope,lastProseCards) &&
        measureTextTarget(binding,textBudget(),'dispatch').reason === 'MEASURED') clickedTextTarget = binding;
    fire(el, "pointerover", init); fire(el, "mouseover", init); fire(el, "pointerdown", init); fire(el, "mousedown", init);
    try { el.focus({ preventScroll: true }); } catch (e) {}
    fire(el, "pointerup", init); fire(el, "mouseup", init);
    if (typeof el.click === "function") el.click(); else fire(el, "click", init);
  }

  function setNativeValue(el, value) {
    const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : (el instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype);
    const desc = Object.getOwnPropertyDescriptor(proto, "value");
    if (desc && desc.set) desc.set.call(el, value); else el.value = value;
  }

  function typeInto(el, text, submit) {
    try { el.scrollIntoView({ block: "center", behavior: "instant" }); } catch (e) {}
    realClick(el);
    try { el.focus({ preventScroll: true }); } catch (e) {}
    if (el.getAttribute("contenteditable") === "true") {
      const sel = window.getSelection();
      const range = document.createRange();
      range.selectNodeContents(el); sel.removeAllRanges(); sel.addRange(range);
      let ok = false;
      try { ok = document.execCommand("insertText", false, text); } catch (e) { ok = false; }
      if (!ok) { el.textContent = text; fire(el, "input", { inputType: "insertText", data: text }); }
    } else {
      setNativeValue(el, "");
      fire(el, "input", { inputType: "deleteContentBackward" });
      setNativeValue(el, text);
      try { el.dispatchEvent(new InputEvent("input", { bubbles: true, cancelable: true, inputType: "insertText", data: text })); } catch (e) { fire(el, "input"); }
      fire(el, "change");
    }
    if (!submit) return { ok: true, detail: "typed" };
    const form = el.form || el.closest("form");
    const keyInit = { key: "Enter", code: "Enter", keyCode: 13, which: 13 };
    const kd = new KeyboardEvent("keydown", Object.assign({ bubbles: true, cancelable: true }, keyInit));
    const notCancelled = el.dispatchEvent(kd);
    el.dispatchEvent(new KeyboardEvent("keypress", Object.assign({ bubbles: true, cancelable: true }, keyInit)));
    el.dispatchEvent(new KeyboardEvent("keyup", Object.assign({ bubbles: true, cancelable: true }, keyInit)));
    if (!notCancelled) return { ok: true, detail: "typed+enter(handled)" };
    if (form) {
      const btn = Array.from(form.querySelectorAll('button[type=submit], input[type=submit], button:not([type]), button[aria-label*="search" i], [role=button][aria-label*="search" i]')).find(b => b !== el && visible(b) && !b.disabled && b.getAttribute("aria-disabled") !== "true");
      if (btn && visible(btn) && !btn.disabled) { realClick(btn); return { ok: true, detail: "typed+submit-button" }; }
      try { if (typeof form.requestSubmit === "function") form.requestSubmit(); else form.submit(); return { ok: true, detail: "typed+form-submit" }; } catch (e) { /* fallthrough */ }
    } else {
      const scope = el.closest('[role=search], [class*="search" i], form, header') || el.parentElement;
      const btn = scope ? scope.querySelector('button[type=submit], input[type=submit], button[aria-label*="search" i], [role=button][aria-label*="search" i], button svg') : null;
      const b = btn && btn.tagName === "svg" ? btn.closest("button") : btn;
      if (b && visible(b) && !b.disabled) { realClick(b); return { ok: true, detail: "typed+nearby-submit" }; }
    }
    return { ok: true, detail: "typed+enter" };
  }

  function selectOption(el, optionText, direction) {
    const wanted = lower(optionText);
    if (el.tagName === "SELECT") {
      const opts = Array.from(el.options || []);
      let pick = opts.find((o) => lower(o.text) === wanted || lower(o.value) === wanted)
        || opts.find((o) => lower(o.text).includes(wanted) && wanted.length > 1)
        || opts.find((o) => wanted.includes(lower(o.text)) && lower(o.text).length > 1);
      if (!pick && direction) pick = numericOption(opts, optionText, direction);
      if (!pick) return { ok: false, detail: "option not found: " + optionText };
      setNativeValue(el, pick.value);
      pick.selected = true;
      fire(el, "input"); fire(el, "change");
      return { ok: true, detail: "selected " + clean(pick.text).slice(0, 40) };
    }
    // Custom dropdown / combobox: open it, then click the matching option.
    realClick(el);
    return new Promise((resolve) => {
      setTimeout(() => {
        const listId = el.getAttribute("aria-controls") || el.getAttribute("aria-owns");
        const scope = (listId && document.getElementById(listId)) || document;
        const options = Array.from(scope.querySelectorAll('[role=option], [role=menuitem], [role=menuitemradio], li, label, button, a')).filter(visible);
        let pick = options.find((o) => lower(o.textContent) === wanted)
          || options.find((o) => lower(o.textContent).includes(wanted) && wanted.length > 1);
        if (!pick && direction) {
          const numeric = options.map((o) => ({ o, n: parseAmount(o.textContent) })).filter((x) => x.n != null);
          const target = parseAmount(optionText);
          if (target != null && numeric.length) {
            const cands = direction === "min" ? numeric.filter((x) => x.n >= target) : numeric.filter((x) => x.n <= target);
            const best = direction === "min" ? cands.sort((a, b) => a.n - b.n)[0] : cands.sort((a, b) => b.n - a.n)[0];
            pick = best ? best.o : null;
          }
        }
        if (!pick) { resolve({ ok: false, detail: "custom option not found: " + optionText }); return; }
        realClick(pick);
        resolve({ ok: true, detail: "clicked option " + clean(pick.textContent).slice(0, 40) });
      }, 450);
    });
  }

  function parseAmount(text) {
    const t = lower(text).replace(/,/g, "").replace(/\$/g, "");
    const k = t.match(/^\s*([0-9]+(?:\.[0-9]+)?)\s*k\b/);
    if (k) return Math.round(parseFloat(k[1]) * 1000);
    const m = t.match(/-?[0-9]+(?:\.[0-9]+)?/);
    return m ? parseFloat(m[0]) : null;
  }

  function numericOption(opts, value, direction) {
    const target = parseAmount(value);
    if (target == null) return null;
    const numeric = opts.map((o) => ({ o, n: parseAmount(o.text) })).filter((x) => x.n != null && x.o.value !== "");
    if (!numeric.length) return null;
    const cands = direction === "min" ? numeric.filter((x) => x.n >= target) : numeric.filter((x) => x.n <= target);
    const best = direction === "min" ? cands.sort((a, b) => a.n - b.n)[0] : cands.sort((a, b) => b.n - a.n)[0];
    return best ? best.o : (direction === "min" ? numeric[numeric.length - 1].o : numeric[0].o);
  }

  function scrollBy(dy) {
    const selected = lastResultsScrollEligible ? primaryResultsScroller() : null;
    if (lastScrollKind === "UNKNOWN") return {ok:false, detail:"SCROLL_CONTEXT_UNAVAILABLE"};
    if (lastScrollKind === "RESULTS_CONTAINER") {
      if (!lastScrollTarget || !lastScrollTarget.isConnected || selected !== lastScrollTarget)
        return {ok:false, detail:"STALE_TARGET"};
      lastScrollTarget.scrollBy({top:dy, behavior:"instant"});
      fire(lastScrollTarget, "scroll");
      return {ok:true, detail:"scrolled results container"};
    }
    if (selected) return {ok:false, detail:"STALE_TARGET"};
    const before = window.scrollY;
    // Prefer scrolling an inner results container when the document itself does not scroll.
    const docScrollable = (document.documentElement.scrollHeight || 0) > window.innerHeight + 10;
    if (!docScrollable) {
      const scrollers = Array.from(document.querySelectorAll("main, [role=main], div")).filter((d) => {
        const st = window.getComputedStyle(d);
        return /(auto|scroll)/.test(st.overflowY) && d.scrollHeight > d.clientHeight + 50 && d.clientHeight > 200;
      });
      const target = scrollers.sort((a, b) => b.clientHeight - a.clientHeight)[0];
      if (target) { target.scrollBy({ top: dy, behavior: "instant" }); fire(target, "scroll"); return { ok: true, detail: "scrolled container" }; }
    }
    window.scrollBy({ top: dy, behavior: "instant" });
    fire(window, "scroll");
    fire(document, "scroll");
    return { ok: true, detail: "scrolled " + (window.scrollY - before) };
  }

  function dismiss(id) {
    const el = elementFor(id);
    if (el) { realClick(el); return { ok: true, detail: "clicked close" }; }
    const esc = { key: "Escape", code: "Escape", keyCode: 27, which: 27, bubbles: true, cancelable: true };
    document.dispatchEvent(new KeyboardEvent("keydown", esc));
    document.dispatchEvent(new KeyboardEvent("keyup", esc));
    return { ok: true, detail: "escape" };
  }

  async function execute(cmd) {
    // The native session carries mode across documents; apply it before any action.
    if (typeof cmd.guardMode === "string") guard.setMode(cmd.guardMode);
    const acts = new Set(['click', 'type', 'select', 'set_range', 'scroll', 'dismiss', 'navigate', 'back']);
    const binding = cmd.cmd === 'click' ? lastTextTargets.get(cmd.id) : null;
    if (acts.has(cmd.cmd) || cmd.cmd === 'wait') { clickedTextTarget = null; lastTextTargets.clear(); }
    if (acts.has(cmd.cmd) && (cmd.expectedDocumentId !== documentId || cmd.expectedUrl !== location.href)) {
      return { ok: false, detail: 'STALE_DOCUMENT' };
    }
    switch (cmd.cmd) {
      case "observe": return { ok: true, observation: observe() };
      case "settle": return await waitSettle(Math.min(Math.max(cmd.capMs || 8000, 300), 20000));
      case "click": {
        const el = elementFor(cmd.id);
        if (!el) return { ok: false, detail: "TARGET_MISSING" };
        if (guard.blocks(el)) return { ok: false, detail: "GUARD_BLOCKED" };
        const listingHref = lastListingLinks.get(cmd.id);
        if (guard.mode === "TRAIN" && listingHref && el.tagName === "A") {
          if (el.href !== listingHref) return { ok: false, detail: "STALE_TARGET" };
          if (el.disabled || el.getAttribute("aria-disabled") === "true") return { ok: false, detail: "TARGET_DISABLED" };
          // Use the current observed listing route in the owned session. Scripts can
          // cancel untrusted clicks or open a popup even with target=_self. This is
          // navigation only; Kotlin still verifies the matching detail afterwards.
          navigationPending = true;
          try { location.assign(listingHref); }
          catch (error) { navigationPending = false; throw error; }
        } else realClick(el,binding);
        return { ok: true, detail: "clicked" };
      }
      case "type": {
        const el = elementFor(cmd.id);
        if (!el) return { ok: false, detail: "TARGET_MISSING" };
        if (guard.blocks(el)) return { ok: false, detail: "GUARD_BLOCKED" };
        return typeInto(el, String(cmd.text || ""), !!cmd.submit);
      }
      case "select": {
        const el = elementFor(cmd.id);
        if (!el) return { ok: false, detail: "TARGET_MISSING" };
        return await selectOption(el, String(cmd.option || ""), null);
      }
      case "set_range": {
        const el = elementFor(cmd.id);
        if (!el) return { ok: false, detail: "TARGET_MISSING" };
        const direction = cmd.direction || "max";
        if (el.tagName === "SELECT" || el.getAttribute("role") === "combobox" || el.tagName === "BUTTON") return await selectOption(el, String(cmd.value || ""), direction);
        const r = typeInto(el, String(cmd.value || ""), false);
        fire(el, "change");
        try { el.blur(); } catch (e) {}
        if (cmd.submit) {
          const keyInit = { key: "Enter", code: "Enter", keyCode: 13, which: 13, bubbles: true, cancelable: true };
          el.dispatchEvent(new KeyboardEvent("keydown", keyInit)); el.dispatchEvent(new KeyboardEvent("keyup", keyInit));
        }
        return r;
      }
      case "scroll": return scrollBy(Number(cmd.dy) || 900);
      case "dismiss": return dismiss(cmd.id);
      case "navigate": {
        const u = samePath(cmd.url);
        if (!u || !/^https?:$/.test(u.protocol)) return { ok: false, detail: "BAD_URL" };
        location.assign(u.href);
        return { ok: true, detail: "navigating" };
      }
      case "back": history.back(); return { ok: true, detail: "back" };
      case "wait": await new Promise((r) => setTimeout(r, Math.min(Number(cmd.ms) || 500, 10000))); return { ok: true, detail: "waited" };
      case "guard": guard.setMode(cmd.mode || "OFF"); return { ok: true, detail: "guard " + guard.mode };
      case "teach": teach.set(!!cmd.on); return { ok: true, detail: "teach " + (cmd.on ? "on" : "off") };
      case "ping": return { ok: true, detail: "pong", url: location.href, ready: document.readyState };
      default: return { ok: false, detail: "UNSUPPORTED" };
    }
  }

  // ------------------------------------------------------------------ input guard (TRAIN mode)
  const guard = (() => {
    let mode = "OFF";
    function composerLike(el) {
      if (!el || el.nodeType !== 1) return false;
      const tag = el.tagName;
      if (tag === "TEXTAREA" || el.getAttribute("contenteditable") === "true") return true;
      if (tag === "INPUT" && /message|chat|reply|comment/i.test((el.getAttribute("name") || "") + " " + (el.getAttribute("placeholder") || "") + " " + (el.getAttribute("aria-label") || ""))) return true;
      return false;
    }
    function blocks(el) {
      if (mode !== "TRAIN") return false;
      if (composerLike(el)) return true;
      const label = lower(accessibleName(el));
      return /^(send|send message|submit offer|buy now|buy|checkout|place order|pay|post|publish|delete|follow|report)$/.test(label);
    }
    function onKey(e) {
      if (mode !== "TRAIN") return;
      if ((e.key === "Enter" || e.keyCode === 13) && composerLike(e.target)) { e.stopImmediatePropagation(); e.preventDefault(); }
    }
    function onSubmit(e) {
      if (mode !== "TRAIN") return;
      const form = e.target;
      if (form && form.querySelector && form.querySelector("textarea, [contenteditable=true]")) { e.stopImmediatePropagation(); e.preventDefault(); }
    }
    function onFocus(e) {
      if (mode !== "TRAIN") return;
      if (composerLike(e.target)) { try { e.target.blur(); } catch (err) {} }
    }
    document.addEventListener("keydown", onKey, true);
    document.addEventListener("keypress", onKey, true);
    document.addEventListener("submit", onSubmit, true);
    document.addEventListener("focusin", onFocus, true);
    return { setMode(m) { mode = m; }, blocks, get mode() { return mode; } };
  })();

  // ------------------------------------------------------------------ teach mode (human demonstration recorder)
  const teach = (() => {
    let on = false;
    let lastTypedEl = null;
    function rawFor(el) {
      // Reuse the observation format so Kotlin classifies the demonstrated element exactly like its own.
      const obs = observe();
      const id = idOf.get(el);
      const raw = obs.elements.find((e) => e.id === id) || null;
      return { raw, obsHash: hash32(JSON.stringify(obs.signals) + obs.elements.length) };
    }
    function target(e) {
      const el = e.target && e.target.closest ? e.target.closest(CANDIDATE_SELECTOR) : null;
      return el && visible(el) ? el : null;
    }
    function onClick(e) {
      if (!on || !e.isTrusted) return;
      const el = target(e); if (!el) return;
      const tag = el.tagName;
      const type = tag === "INPUT" ? (el.type || "text").toLowerCase() : "";
      if (type === "password") return;
      if ((tag === "INPUT" && !/^(checkbox|radio|submit|button)$/.test(type)) || tag === "TEXTAREA" || el.getAttribute("contenteditable") === "true") { lastTypedEl = el; return; }
      const { raw } = rawFor(el);
      post({ type: "TEACH", kind: "click", element: raw, url: location.href, ts: Date.now() });
    }
    function onChange(e) {
      if (!on || !e.isTrusted) return;
      const el = target(e); if (!el) return;
      const tag = el.tagName;
      const type = tag === "INPUT" ? (el.type || "text").toLowerCase() : "";
      if (type === "password") return;
      const { raw } = rawFor(el);
      const kind = tag === "SELECT" ? "select" : ((tag === "INPUT" && /^(checkbox|radio)$/.test(type)) ? "click" : "type");
      const value = kind === "select" ? clean(el.options[el.selectedIndex] ? el.options[el.selectedIndex].text : el.value) : (kind === "type" ? redact(el.value || textOf(el, 80), 80) : (el.checked ? "on" : ""));
      post({ type: "TEACH", kind, element: raw, value, url: location.href, ts: Date.now() });
    }
    function onKey(e) {
      if (!on || !e.isTrusted) return;
      if (e.key === "Enter" && lastTypedEl && (e.target === lastTypedEl || lastTypedEl.contains(e.target))) {
        const { raw } = rawFor(lastTypedEl);
        post({ type: "TEACH", kind: "type", element: raw, value: redact(lastTypedEl.value || textOf(lastTypedEl, 80), 80), submit: true, url: location.href, ts: Date.now() });
      }
    }
    document.addEventListener("click", onClick, true);
    document.addEventListener("change", onChange, true);
    document.addEventListener("keydown", onKey, true);
    return { set(v) { on = v; } };
  })();

  // ------------------------------------------------------------------ native port
  let port = null;
  function post(message) {
    try { if (port) port.postMessage(message); } catch (e) { /* port closed */ }
  }

  function connect() {
    try {
      port = browser.runtime.connectNative("aibrowser");
    } catch (e) {
      window.__aiBrowserBrainPortError = String(e);
      return;
    }
    port.onMessage.addListener(async (message) => {
      if (!message || typeof message !== "object") return;
      const reqId = message.reqId;
      try {
        const result = await execute(message);
        post(Object.assign({ type: "RESULT", reqId }, result));
      } catch (e) {
        post({ type: "RESULT", reqId, ok: false, detail: "EXCEPTION: " + String(e && e.message ? e.message : e) });
      }
    });
    port.onDisconnect.addListener(() => { port = null; });
    post({ type: "BRIDGE_READY", url: location.href, ready: document.readyState, ts: Date.now() });
  }

  const boot = () => { settleTracker.install(); };
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", boot, { once: true }); else boot();
  boot();

  if (typeof browser !== "undefined" && browser.runtime && browser.runtime.connectNative) connect();

  // Test hook for the offline harness (no-op inside Gecko when the port is present).
  window.__brainObserve = observe;
  window.__brainExecute = execute;
})();
