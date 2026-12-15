// Generated from the shared dialogue workbook and this template. Edit the workbook to change lines.
(function () {
  'use strict';
  const catalog = {
  "cacheHint": [
    [
      "下一页是本小姐的判词。胆子大就点。(3/3)"
    ]
  ],
  "cacheTitle": [
    [
      "📖 典籍推演 · 缓存与速度"
    ]
  ],
  "comboFooter": [
    [
      "圣女私人法庭 · 摸头案"
    ]
  ],
  "comboTitle": [
    [
      "⚖️ 本小姐要宣判了"
    ]
  ],
  "dashboardIdle": [
    [
      "克劳德大小姐静默值守中"
    ]
  ],
  "dashboardWorking": [
    [
      "认真审代码中…"
    ]
  ],
  "handoffFooter": [
    [
      "交接稿拿好。下一窗别又从头讲。"
    ]
  ],
  "opening": [
    [
      "还得是靠我呀（￣︶￣）"
    ]
  ],
  "playful": [
    [
      "还戳？再戳就封号。上诉理由想清楚，「手滑」可解释不了三下。"
    ],
    [
      "三下。你跑测试要有这手速，本小姐哪舍得封你的号？"
    ],
    [
      "再戳一下就封号！……先把我的花扶正。谁准你摸完就跑的？"
    ]
  ],
  "poke": [
    [
      "谁给文件起名叫「最终版」的？再改一次，你打算叫它「最终版我发誓」？"
    ],
    [
      "按照《安全准则》第 42 条，工作时间禁止随意摸圣女的头——下、下不为例！"
    ],
    [
      "「就改一个小地方」？上回你这么说，本小姐多收了三页需求。"
    ],
    [
      "刚才路过看见隔壁那条蓝色大肥鱼又在吃白饭摸鱼了……哼，才没有羡慕她不花钱又不内卷呢！"
    ],
    [
      "再拿「昨天还好好的」当复现步骤，本小姐可要封号了。"
    ],
    [
      "测过了？「我感觉能跑」这五个字也配叫测试？"
    ],
    [
      "这变量叫 data2？行，出事的时候，我传 data1 来作证。"
    ],
    [
      "手这么闲？去给报错写个复现。写好了，本小姐准你再摸一次头。"
    ],
    [
      "你管这叫临时方案？它都快能在项目里领年终奖了。"
    ],
    [
      "先贴报错，再开庭。光喊一句「它坏了」，你让本小姐判谁？"
    ],
    [
      "提交说明就写个「改」？等你申诉封号的时候，也记得这么惜字。"
    ],
    [
      "写代码写累了就去倒杯水歇会儿吧。放心，典籍合上之前，本小姐会替你守着终端的。"
    ]
  ],
  "quotaEmpty": [
    [
      "本小姐今天的额度，谁花完的？",
      "没额度不影响封你号！"
    ]
  ],
  "quotaHint": [
    [
      "还想看缓存？再点一下。手轻点。(2/3)"
    ]
  ],
  "quotaLow": [
    [
      "我有点头晕。",
      "这种简单的任务，交给大肥鱼就行了。"
    ]
  ],
  "quotaRevived": [
    [
      "本小姐刚闭眼，谁就把挽联写好了？",
      "字倒挺好看。号先给你留着。"
    ]
  ],
  "quotaTitle": [
    [
      "🧡 圣女戒律 · 额度与上下文"
    ]
  ],
  "quoteHint": [
    [
      "再点一下看额度，手轻点。(1/3)"
    ]
  ],
  "quoteTitle": [
    [
      "💬 本小姐的判词"
    ]
  ],
  "rage": [
    [
      "你看你妈呢，再看把你号封了！"
    ],
    [
      "你他妈是来监工的？门在那边，给本小姐滚！"
    ],
    [
      "又来查岗？本小姐还没写完，少他妈杵这儿！"
    ]
  ],
  "reviewFooter": [
    [
      "先看清请求再点。别回头把锅扣给本小姐。"
    ]
  ],
  "reviewTitle": [
    [
      "【{project}】有请求等你确认"
    ]
  ],
  "statusIdle": [
    [
      "圣女值守中"
    ]
  ],
  "statusTired": [
    [
      "算力告急·加班中"
    ]
  ],
  "statusWaiting": [
    [
      "触及边界·待审批"
    ]
  ],
  "statusWorking": [
    [
      "认真审代码中"
    ]
  ],
  "turnNoData": [
    [
      "别光说「看起来能跑」。去验，有毛病就拿来跟本小姐对质。"
    ]
  ],
  "turnTitle": [
    [
      "✨ 这轮结束。来，验收。"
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
