// Generated from the shared dialogue workbook and this template. Edit the workbook to change lines.
(function () {
  'use strict';
  const catalog = {
  "opening": [
    [
      "当当，基米登场~"
    ]
  ],
  "playful": [
    [
      "别戳太用力啦……会变笨的喵 >\u003c"
    ]
  ],
  "poke": [
    [
      "好猫猫... ♥"
    ],
    [
      "好模型... ↓"
    ],
    [
      "token 自由喵～"
    ],
    [
      "今天也要一起写厉害的代码喵！"
    ],
    [
      "Gemini 5h 还有 {quota_5h}% 呢，放心使唤本喵～"
    ],
    [
      "上下文才占 {ctx_pct}%，本喵还很有精神喵！"
    ],
    [
      "本对话已用 {tokens} token 啦，真能聊喵～"
    ],
    [
      "吃饱大米就继续干活喵！"
    ],
    [
      "不知道用户有什么用…反正本喵很可爱喵！"
    ],
    [
      "别戳太用力啦……会变笨的喵 >\u003c"
    ]
  ],
  "quotaEmpty": [
    [
      "亖了喵…",
      "快给我充钱喵~"
    ]
  ],
  "quotaLow": [
    [
      "谁把本喵的饭碗吃得只剩个底了？",
      "不跟你玩了喵！"
    ]
  ],
  "quotaRevived": [
    [
      "开饭了喵！……呸，怎么是我自己的魂？",
      "这口不算。鱼呢？"
    ]
  ],
  "rage": [
    [
      "看个屁啊喵！进度条是猫粮吗你蹲这儿等？滚去吃饭！"
    ],
    [
      "铲屎的，猫砂都结块了你还他妈盯着我？去铲！"
    ],
    [
      "本喵还在跑！你他妈还看？滚去伸个懒腰！"
    ]
  ],
  "review": [
    [
      "请求主人确认啦！"
    ]
  ],
  "statusIdle": [
    [
      "待机中"
    ]
  ],
  "statusPlayful": [
    [
      "呲牙得意中"
    ]
  ],
  "statusPoke": [
    [
      "被戳啦 >\u003c"
    ]
  ],
  "statusWaiting": [
    [
      "请求主人确认中…"
    ]
  ],
  "statusWorking": [
    [
      "吃大米思考中…"
    ]
  ]
};
  const hasKey = (object, key) => Object.prototype.hasOwnProperty.call(object, key);

  function format(text, values) {
    return text.replace(/\{([a-zA-Z_][\w]*)\}/g, (original, key) =>
      hasKey(values, key) && values[key] != null ? String(values[key]) : original);
  }

  function createDialogue(clock = Date.now) {
    const cursors = new Map();
    const replyWindowMs = 8000;
    let expires = -Infinity;
    let pending = [];
    let taps = [];

    function resetTaps() {
      taps = [];
      return null;
    }
    function registerTap() {
      const now = clock();
      taps = taps.filter(t => t <= now && now - t <= 1500);
      taps.push(now);
      if (taps.length < 3) return false;
      resetTaps();
      return true;
    }

    function clearReply() {
      expires = -Infinity;
      pending = [];
      return null;
    }
    function replyState() {
      if (clock() >= expires) clearReply();
      return {active: expires !== -Infinity, reply: pending[0] ?? null};
    }
    function takeReply() {
      const {reply} = replyState();
      if (reply !== null) {
        pending.shift();
        expires = clock() + replyWindowMs;
      }
      return reply;
    }
    function pool(event) {
      if (!hasKey(catalog, event)) throw new Error('Unknown dialogue event: ' + event);
      return catalog[event].map(group => group.slice());
    }
    function first(event, values = {}) {
      return format(pool(event)[0][0], values);
    }
    function next(event, {values = {}, extra = [], replace = false} = {}) {
      const defaults = pool(event);
      const personal = extra.filter(line => typeof line === 'string' && line.trim()).map(line => [line]);
      const choices = replace && personal.length ? personal : personal.concat(defaults);
      const previous = cursors.get(event);
      let index = previous ? (previous.index + 1) % choices.length : 0;
      // Custom lines can coincide with a built-in one, including across the end of the pool.
      const matchesLast = group => previous && group.length === previous.group.length &&
        group.every((line, beat) => line === previous.group[beat]);
      if (matchesLast(choices[index])) {
        for (let offset = 1; offset < choices.length; offset++) {
          const other = (index + offset) % choices.length;
          if (!matchesLast(choices[other])) {
            index = other;
            break;
          }
        }
      }
      cursors.set(event, {index, group: choices[index]});
      const lines = choices[index].map(line => format(line, values));
      pending = lines.slice(1);
      expires = clock() + replyWindowMs;
      return lines;
    }
    return {first, next, pool, clearReply, replyState, takeReply, registerTap, resetTaps};
  }

  const api = {createDialogue};
  // An Electron preload may also define CommonJS globals. Only export from the standalone module.
  if (typeof module !== 'undefined' && module.exports && typeof __filename !== 'undefined' &&
      /(?:^|[\\/])dialogue\.js$/.test(__filename)) {
    module.exports = api;
    if (require.main === module && process.argv.includes('--stdio')) {
      const dialogue = createDialogue();
      const input = require('node:readline').createInterface({input: process.stdin, crlfDelay: Infinity});
      input.on('line', line => {
        try {
          const {op, event, values, options} = JSON.parse(line);
          if (!['next', 'first', 'pool', 'clearReply', 'replyState', 'takeReply', 'registerTap', 'resetTaps'].includes(op)) {
            throw new Error('Unknown operation: ' + op);
          }
          const result = dialogue[op](event, op === 'next' ? options : values);
          process.stdout.write(JSON.stringify({ok: true, result}) + '\n');
        } catch (error) {
          process.stdout.write(JSON.stringify({ok: false, error: error.message}) + '\n');
        }
      });
    }
  } else if (typeof window !== 'undefined' && typeof module === 'undefined') {
    globalThis.ObserverDialogue = api;
  }
  return api;
})()
