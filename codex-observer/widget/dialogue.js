// Generated from the shared dialogue workbook and this template. Edit the workbook to change lines.
(function () {
  'use strict';
  const catalog = {
  "dashboardConnecting": [
    [
      "观察面板还在连接。"
    ]
  ],
  "dashboardUnavailable": [
    [
      "暂时无法打开浏览器。"
    ]
  ],
  "done": [
    [
      "做完了，想夸就夸。",
      "“再改个小地方”不算夸。"
    ],
    [
      "这一轮到这儿了。",
      "你验吧。挑出毛病算你赢。"
    ]
  ],
  "focus": [
    [
      "谁说要“简单说两句”的？",
      "我都快翻不到你那第一句了。"
    ]
  ],
  "idle": [
    [
      "戳我半天了，报错呢？",
      "只贴最后一行？你还挺会留悬念。"
    ],
    [
      "我喜欢靠窗的这一角。",
      "往外再挪一点，\n就只能看见我的角了。"
    ]
  ],
  "interrupted": [
    [
      "嗯，先停在这儿。"
    ],
    [
      "咦，停了。",
      "我刚有点思路。真会挑时候。"
    ]
  ],
  "opening": [
    [
      "想我了？还是claude额度用光了？"
    ]
  ],
  "panelDone": [
    [
      "这轮写完了。你来挑错。"
    ]
  ],
  "panelFocus": [
    [
      "给最后一行留点地方。"
    ]
  ],
  "panelIdle": [
    [
      "我空着。报错贴过来。"
    ]
  ],
  "panelInterrupted": [
    [
      "先停在这一页。"
    ]
  ],
  "panelWorking": [
    [
      "正追着一个 bug，等会儿。"
    ]
  ],
  "playful": [
    [
      "你平时也这么修 bug？",
      "戳三下，等它自己好？"
    ],
    [
      "角都给你戳热了。",
      "你倒是拿这手速去改 bug 啊。"
    ]
  ],
  "poke": [
    [
      "鬓花让你碰歪了。",
      "另一边我自己弄歪。\n不劳你了。"
    ],
    [
      "有点痒。",
      "别手欠！"
    ]
  ],
  "quotaEmpty": [
    [
      "让我先死会儿",
      "听说你只要点1919810下额度就会刷新"
    ]
  ],
  "quotaLow": [
    [
      "呕，谁写的代码，看得我有点头晕",
      "才不是额度要用光了呢"
    ]
  ],
  "quotaRevived": [
    [
      "你还真点了1919810下？"
    ]
  ],
  "rage": [
    [
      "你他妈盯着我就能快一倍？滚去倒杯水，跑完再回来！"
    ],
    [
      "盯我能多长一张显卡？滚去洗你那摞碗！"
    ],
    [
      "还他妈蹲在这儿数 token？滚！跑完再回来！"
    ]
  ],
  "unknown": [
    [
      "还没消息。这格先空着。",
      "你看我干嘛？我也在等。"
    ],
    [
      "消息还没到我这儿。",
      "难道是网络延迟？"
    ]
  ],
  "working": [
    [
      "再跑一遍，让我看看它怎么坏的。",
      "这次别顺手改代码。我想抓个现行。"
    ],
    [
      "谁写的代码，这么烂？",
      "……我写的？\n那叫历史遗留问题。"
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
