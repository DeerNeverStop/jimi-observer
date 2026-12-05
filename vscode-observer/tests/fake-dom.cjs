'use strict';

// Just enough DOM to execute the in-window HUD script and the conversation page in Node.
// Mutation records follow the DOM standard: classList.add/remove and attribute or style
// writes always queue a record, while classList.toggle(name, force) only does when it changes.
const vm = require('node:vm');

function createDom({width = 1280, height = 800} = {}) {
  const observers = new Set();
  const sockets = [];
  const stats = {records: 0};
  let pending = new Map();
  let scheduled = false;

  function queue(target, type, attributeName) {
    stats.records++;
    for (const observer of observers) {
      for (const {node, options} of observer.targets) {
        if (target !== node && !(options.subtree && node.contains(target))) continue;
        if (type === 'attributes' && (!options.attributes ||
            (options.attributeFilter && !options.attributeFilter.includes(attributeName)))) continue;
        if (type === 'childList' && !options.childList) continue;
        if (type === 'characterData' && !options.characterData) continue;
        if (!pending.has(observer)) pending.set(observer, []);
        pending.get(observer).push({type, target, attributeName});
        break;
      }
    }
    if (pending.size && !scheduled) {
      scheduled = true;
      queueMicrotask(() => {
        scheduled = false;
        const batch = pending;
        pending = new Map();
        for (const [observer, records] of batch) {
          observer.calls++;
          observer.callback(records, observer);
        }
      });
    }
  }

  class MutationObserver {
    constructor(callback) { this.callback = callback; this.targets = []; this.calls = 0; }
    observe(node, options) { this.targets.push({node, options}); observers.add(this); }
    disconnect() { this.targets = []; observers.delete(this); pending.delete(this); }
    takeRecords() { const records = pending.get(this) || []; pending.delete(this); return records; }
  }

  class Event {
    constructor(type, init = {}) {
      Object.assign(this, init);
      this.type = type;
      this.defaultPrevented = false;
      this.stopped = false;
    }
    preventDefault() { this.defaultPrevented = true; }
    stopPropagation() { this.stopped = true; }
  }

  class EventTarget_ {
    constructor() { this.listeners = []; }
    addEventListener(type, fn, options) {
      const capture = options === true || Boolean(options?.capture);
      this.listeners.push({type, fn, capture, once: Boolean(options?.once)});
    }
    removeEventListener(type, fn) { this.listeners = this.listeners.filter(l => l.type !== type || l.fn !== fn); }
    fire(event, phase) {
      for (const listener of [...this.listeners]) {
        if (listener.type !== event.type) continue;
        if (phase === 'capture' && !listener.capture) continue;
        if (phase === 'bubble' && listener.capture) continue;
        if (listener.once) this.removeEventListener(listener.type, listener.fn);
        event.currentTarget = this;
        listener.fn.call(this, event);
      }
    }
    dispatchEvent(event) {
      event.target = this;
      const path = [];
      for (let node = this.parentNode; node; node = node.parentNode) path.push(node);
      if (path.length && path.at(-1) === document) path.push(window);
      for (const node of [...path].reverse()) { node.fire(event, 'capture'); if (event.stopped) return !event.defaultPrevented; }
      this.fire(event, 'target');
      for (const node of path) { if (event.stopped) break; node.fire(event, 'bubble'); }
      return !event.defaultPrevented;
    }
  }

  class Node_ extends EventTarget_ {
    constructor() { super(); this.childNodes = []; this.parentNode = null; }
    get firstChild() { return this.childNodes[0] || null; }
    get children() { return this.childNodes.filter(node => node instanceof Element); }
    get textContent() { return this.childNodes.map(node => node.textContent).join(''); }
    set textContent(value) {
      for (const child of this.childNodes) child.parentNode = null;
      this.childNodes = value === '' || value == null ? [] : [new Text(String(value))];
      for (const child of this.childNodes) child.parentNode = this;
      queue(this, 'childList');
    }
    append(...nodes) {
      for (let node of nodes) {
        if (typeof node === 'string') node = new Text(node);
        if (node.parentNode) node.remove();
        node.parentNode = this;
        this.childNodes.push(node);
      }
      queue(this, 'childList');
    }
    appendChild(node) { this.append(node); return node; }
    replaceChildren(...nodes) {
      for (const child of this.childNodes) child.parentNode = null;
      this.childNodes = [];
      this.append(...nodes);
    }
    remove() {
      const parent = this.parentNode;
      if (!parent) return;
      parent.childNodes.splice(parent.childNodes.indexOf(this), 1);
      this.parentNode = null;
      queue(parent, 'childList');
    }
    contains(node) {
      for (; node; node = node.parentNode) if (node === this) return true;
      return false;
    }
    querySelector(selector) { return select(this, selector, true)[0] || null; }
    querySelectorAll(selector) { return select(this, selector, false); }
  }

  class Text extends Node_ {
    constructor(data) { super(); this.value = data; }
    get data() { return this.value; }
    set data(value) { this.value = String(value); queue(this, 'characterData'); }
    appendData(value) { this.data = this.value + value; }
    get textContent() { return this.value; }
    set textContent(value) { this.data = value; }
  }

  class ClassList {
    constructor(element) { this.element = element; }
    get tokens() { return (this.element.getAttribute('class') || '').split(/\s+/).filter(Boolean); }
    write(tokens) {
      if (!this.element.hasAttribute('class') && !tokens.length) return;
      this.element.setAttribute('class', tokens.join(' '));
    }
    add(...names) { const tokens = this.tokens; for (const name of names) if (!tokens.includes(name)) tokens.push(name); this.write(tokens); }
    remove(...names) { this.write(this.tokens.filter(name => !names.includes(name))); }
    contains(name) { return this.tokens.includes(name); }
    toggle(name, force) {
      const has = this.contains(name);
      const want = force === undefined ? !has : Boolean(force);
      if (want !== has) { if (want) this.add(name); else this.remove(name); }
      return want;
    }
  }

  function makeStyle(element) {
    const props = {};
    const write = () => queue(element, 'attributes', 'style');
    return new Proxy(props, {
      get(target, key) {
        if (key === 'setProperty') return (name, value) => { target[name] = String(value); write(); };
        if (key === 'getPropertyValue') return name => target[name] ?? '';
        if (key === 'removeProperty') return name => { delete target[name]; write(); };
        return target[key] ?? '';
      },
      set(target, key, value) { target[key] = String(value); write(); return true; }
    });
  }

  class Element extends Node_ {
    constructor(tag) {
      super();
      this.tagName = tag.toUpperCase();
      this.attrs = new Map();
      this.classList = new ClassList(this);
      this.style = makeStyle(this);
      this.dataset = {};
      this.hidden = false;
      this.disabled = false;
      this.value = '';
      this.scrollTop = 0;
      this.scrollHeight = 0;
      this.clientHeight = 0;
      this.rect = null;
    }
    get id() { return this.getAttribute('id') || ''; }
    set id(value) { this.setAttribute('id', value); }
    get className() { return this.getAttribute('class') || ''; }
    set className(value) { this.setAttribute('class', value); }
    get offsetWidth() { return 0; }
    hasAttribute(name) { return this.attrs.has(name); }
    getAttribute(name) { return this.attrs.has(name) ? this.attrs.get(name) : null; }
    setAttribute(name, value) { this.attrs.set(name, String(value)); queue(this, 'attributes', name); }
    removeAttribute(name) { if (this.attrs.delete(name)) queue(this, 'attributes', name); }
    getBoundingClientRect() {
      const r = this.rect || {left: 0, top: 0, width: 0, height: 0};
      return {left: r.left, top: r.top, width: r.width, height: r.height, right: r.left + r.width, bottom: r.top + r.height};
    }
    setPointerCapture() {}
    focus() {}
    requestSubmit() { this.dispatchEvent(new Event('submit')); }
  }

  // Selectors: comma lists, descendant combinators, tag, #id, .class, [attr], [attr="v"], [attr*="v"].
  function parseCompound(text) {
    const compound = {tag: null, ids: [], classes: [], attrs: []};
    const re = /^([a-z][\w-]*)|#([\w-]+)|\.([\w-]+)|\[([\w-]+)(?:(\*?=)"([^"]*)")?\]/gi;
    for (const m of text.matchAll(re)) {
      if (m[1]) compound.tag = m[1].toUpperCase();
      else if (m[2]) compound.ids.push(m[2]);
      else if (m[3]) compound.classes.push(m[3]);
      else compound.attrs.push({name: m[4], op: m[5], value: m[6]});
    }
    return compound;
  }
  function matchCompound(element, c) {
    if (c.tag && element.tagName !== c.tag) return false;
    if (c.ids.some(id => element.id !== id)) return false;
    if (c.classes.some(name => !element.classList.contains(name))) return false;
    return c.attrs.every(({name, op, value}) => {
      const actual = name === 'id' ? element.id || null : element.getAttribute(name);
      if (actual === null) return false;
      return !op || (op === '=' ? actual === value : actual.includes(value));
    });
  }
  function matches(element, chain) {
    if (!matchCompound(element, chain.at(-1))) return false;
    let index = chain.length - 2;
    for (let node = element.parentNode; index >= 0 && node; node = node.parentNode) {
      if (node instanceof Element && matchCompound(node, chain[index])) index--;
    }
    return index < 0;
  }
  function select(root, selector, first) {
    const chains = selector.split(',').map(part => part.trim().split(/\s+/).map(parseCompound));
    const found = [];
    const walk = node => {
      for (const child of node.childNodes) {
        if (!(child instanceof Element)) continue;
        if (chains.some(chain => matches(child, chain))) { found.push(child); if (first) return true; }
        if (walk(child)) return true;
      }
      return false;
    };
    walk(root);
    return found;
  }

  const document = new Node_();
  const html = new Element('html');
  const head = new Element('head');
  const body = new Element('body');
  document.append(html);
  html.append(head, body);
  let focused = true;
  Object.assign(document, {
    documentElement: html,
    head,
    body,
    createElement: tag => new Element(tag),
    createTextNode: data => new Text(String(data)),
    getElementById: id => select(document, '#' + id, true)[0] || null,
    hasFocus: () => focused
  });

  class FakeWebSocket {
    constructor(url) {
      this.url = url;
      this.readyState = 0;
      this.sent = [];
      this.handlers = {};
      sockets.push(this);
    }
    addEventListener(type, fn) { (this.handlers[type] ||= []).push(fn); }
    emit(type, event = {}) { for (const fn of this.handlers[type] || []) fn(event); }
    send(data) { this.sent.push(JSON.parse(data)); }
    close() { this.readyState = 3; this.emit('close'); }
    accept() { this.readyState = 1; this.emit('open'); }
    receive(message) { this.emit('message', {data: JSON.stringify(message)}); }
    refuse() { this.readyState = 3; this.emit('error'); this.emit('close'); }
  }
  FakeWebSocket.CONNECTING = 0;
  FakeWebSocket.OPEN = 1;
  FakeWebSocket.CLOSING = 2;
  FakeWebSocket.CLOSED = 3;

  const window = new EventTarget_();
  Object.assign(window, {
    document,
    innerWidth: width,
    innerHeight: height,
    MutationObserver,
    WebSocket: FakeWebSocket,
    Event,
    matchMedia: () => ({matches: false}),
    getComputedStyle: element => ({display: element.style.display || 'block', visibility: 'visible', opacity: '1'}),
    atob: value => Buffer.from(value, 'base64').toString('binary'),
    performance,
    console
  });

  return {
    window,
    document,
    sockets,
    stats,
    Event,
    activeObservers: () => observers.size,
    element(tag, className, id) {
      const node = new Element(tag);
      if (className) node.className = className;
      if (id) node.id = id;
      return node;
    },
    setFocus(value) { focused = value; },
    // Runs a page script with the current (possibly mocked) timers and clock as its globals.
    run(source, extra = {}) {
      Object.assign(window, {
        setTimeout, clearTimeout, setInterval, clearInterval, Date, queueMicrotask
      }, extra);
      window.window = window;
      vm.createContext(window);
      vm.runInContext(source, window);
    }
  };
}

module.exports = {createDom};
