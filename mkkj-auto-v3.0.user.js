// ==UserScript==
// @name         某某科技自动刷课
// @namespace    sensant
// @version      3.0
// @description  自动播放、自动下一集；支持「手动验证码」与「AI 自动识别验证码」两种模式，仅个人使用，禁止传播
// @author       闲秋
// @match        *://example.invalid/user/node*
// @icon         https://tse2-mm.cn.bing.net/th/id/OIP-C.ERADs6s118s3g3VQfh2ivgAAAA?w=152&h=152&c=7&r=0&o=7&dpr=3.5&pid=1.7&rm=3
// @grant        GM_xmlhttpRequest
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_addStyle
// @connect      *
// @run-at       document-idle
// @license      MIT
// ==/UserScript==

(function () {
  'use strict';

  if (document.getElementById('mkkj-panel')) return;

  const STORE_KEY = 'mkkj_course_helper_v3';
  const TICK_MS = 1000;
  const NEXT_DELAY_S = 3;
  const CONFIRM_WAIT_MIN = 5;
  const CONFIRM_WAIT_MAX = 15;
  const MAX_AUTO_ATTEMPTS = 3;
  const POPUP_CLOSE_WAIT_MS = 5000;
  const VERIFY_RESULT_GRACE_MS = 2600;
  const SWITCH_COOLDOWN_MS = 3000;
  const MANUAL_HINT = '请手动输入验证码并点击弹窗按钮（如「开始播放」/「确定」），完成后会自动继续';

  const PRESETS = {
    doubao: {
      label: '豆包 · 火山方舟',
      endpoint: 'https://ark.cn-beijing.volces.com/api/v3/chat/completions',
      model: '',
      hint: '模型填方舟控制台已开通的视觉模型 ID（如 doubao-seed-1-6-vision-…）'
    },
    qwen: {
      label: '通义千问 · 百炼',
      endpoint: 'https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions',
      model: 'qwen-vl-max',
      hint: '兼容模式接口，模型可用 qwen-vl-max / qwen-vl-plus'
    },
    silicon: {
      label: '硅基流动',
      endpoint: 'https://api.siliconflow.cn/v1/chat/completions',
      model: 'Qwen/Qwen2.5-VL-32B-Instruct',
      hint: '模型可用 Qwen/Qwen2.5-VL-32B-Instruct 等视觉模型'
    },
    custom: {
      label: '自定义 · OpenAI 兼容',
      endpoint: '',
      model: '',
      hint: '任意兼容 /chat/completions 且支持 image_url 的视觉模型接口'
    }
  };

  /* ---------------- storage ---------------- */

  const store = {
    get(key, fallback) {
      try {
        if (typeof GM_getValue === 'function') {
          const v = GM_getValue(key, undefined);
          return v === undefined ? fallback : v;
        }
        const raw = localStorage.getItem(key);
        return raw == null ? fallback : JSON.parse(raw);
      } catch (e) {
        return fallback;
      }
    },
    set(key, value) {
      try {
        if (typeof GM_setValue === 'function') GM_setValue(key, value);
        else localStorage.setItem(key, JSON.stringify(value));
      } catch (e) { /* storage unavailable */ }
    }
  };

  const defaultSettings = () => ({
    mode: 'manual',
    preset: 'doubao',
    endpoint: PRESETS.doubao.endpoint,
    model: '',
    apiKey: '',
    pos: null,
    collapsed: false
  });

  let settings = Object.assign(defaultSettings(), store.get(STORE_KEY, {}));
  if (!PRESETS[settings.preset]) settings.preset = 'custom';

  /* ---------------- runtime state ---------------- */

  const rt = {
    running: true,
    done: false,
    busyNext: false,
    nav: [],
    current: 0,
    video: null,
    noVideoLogged: false,
    playLogged: false,
    playErrLogged: false,
    switchCooldownUntil: 0,
    timer: null,
    captcha: {
      layer: null,
      kind: null, // null | 'input' | 'click'
      handling: null, // null | 'manual' | 'auto'
      autoToken: 0,
      stopCountdown: null,
      verifyingUntil: 0,
      failCount: 0
    }
  };

  const els = {};

  /* ---------------- helpers ---------------- */

  const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

  function isVisible(el) {
    if (!el || !el.isConnected) return false;
    if (el.getClientRects && el.getClientRects().length === 0) return false;
    const style = getComputedStyle(el);
    if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') return false;
    const rect = el.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  }

  function randomWaitSeconds() {
    return CONFIRM_WAIT_MIN + Math.floor(Math.random() * (CONFIRM_WAIT_MAX - CONFIRM_WAIT_MIN + 1));
  }

  function getMissingConfig() {
    const miss = [];
    if (!String(settings.endpoint || '').trim()) miss.push('接口地址');
    if (!String(settings.model || '').trim()) miss.push('模型');
    if (!String(settings.apiKey || '').trim()) miss.push('API Key');
    return miss.join('、');
  }

  /* ---------------- panel UI ---------------- */

  const CSS = `
#mkkj-panel {
  --cqs-paper: #fafaf8;
  --cqs-paper-2: #f0f0ee;
  --cqs-ink: #0a0a0a;
  --cqs-body: #252524;
  --cqs-muted: #737373;
  --cqs-line: #d4d4d2;
  --cqs-accent: #002FA7;
  --cqs-accent-soft: #d5deef;
  --cqs-orange: #c2410c;
  --cqs-gold: #7a5f00;
  --cqs-mono: 'JetBrains Mono', 'IBM Plex Mono', 'Noto Sans SC', ui-monospace, 'SF Mono', Menlo, Consolas, monospace;
  position: fixed;
  top: 72px;
  right: 24px;
  width: 348px;
  max-width: calc(100vw - 16px);
  max-height: calc(100vh - 96px);
  display: flex;
  flex-direction: column;
  z-index: 2147483600;
  background: var(--cqs-paper);
  color: var(--cqs-ink);
  border: 1px solid var(--cqs-ink);
  border-radius: 0;
  box-shadow: none;
  font-family: Inter, -apple-system, BlinkMacSystemFont, 'Segoe UI', 'PingFang SC', 'Hiragino Sans GB', 'Microsoft YaHei', sans-serif;
  font-size: 12px;
  font-weight: 400;
  line-height: 1.5;
  text-align: left;
  text-transform: none;
  letter-spacing: 0;
  color-scheme: light;
  -webkit-font-smoothing: antialiased;
  user-select: none;
  overflow: hidden;
}
#mkkj-panel * { box-sizing: border-box; }
#mkkj-panel [hidden] { display: none !important; }

#mkkj-panel .cqs-head {
  flex: none;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 10px 12px;
  background: var(--cqs-ink);
  color: #fff;
  cursor: move;
  touch-action: none;
}
#mkkj-panel.cqs-collapsed .cqs-head { border-bottom: 3px solid var(--cqs-accent); }
#mkkj-panel.cqs-collapsed[data-state="captcha"] .cqs-head { border-bottom-color: var(--cqs-orange); }
#mkkj-panel.cqs-collapsed[data-state="paused"] .cqs-head,
#mkkj-panel.cqs-collapsed[data-state="done"] .cqs-head { border-bottom-color: var(--cqs-muted); }
#mkkj-panel .cqs-head-title { display: flex; flex-direction: column; gap: 2px; min-width: 0; }
#mkkj-panel .cqs-title { font-size: 14px; font-weight: 600; line-height: 1.2; letter-spacing: .02em; }
#mkkj-panel .cqs-ver {
  font-family: var(--cqs-mono);
  font-size: 9px;
  font-weight: 500;
  line-height: 1.2;
  letter-spacing: .14em;
  color: #a3a3a3;
  text-transform: uppercase;
}
#mkkj-panel .cqs-icon-btn {
  flex: none;
  width: 24px;
  height: 24px;
  margin: 0;
  padding: 0;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  background: transparent;
  color: #fff;
  border: 1px solid #525252;
  border-radius: 0;
  box-shadow: none;
  font-size: 14px;
  line-height: 1;
  cursor: pointer;
  -webkit-appearance: none;
  appearance: none;
}
#mkkj-panel .cqs-icon-btn:hover { background: var(--cqs-accent); border-color: var(--cqs-accent); }

#mkkj-panel .cqs-body { flex: 1 1 auto; min-height: 0; overflow-y: auto; overflow-x: hidden; }
#mkkj-panel.cqs-collapsed .cqs-body { display: none; }

#mkkj-panel .cqs-status {
  padding: 12px;
  background: var(--cqs-paper-2);
  border-bottom: 2px solid var(--cqs-ink);
  color: var(--cqs-ink);
}
#mkkj-panel .cqs-status[data-state="captcha"] { background: var(--cqs-accent); border-bottom-color: var(--cqs-accent); color: #fff; }
#mkkj-panel .cqs-status-label {
  display: block;
  font-family: var(--cqs-mono);
  font-size: 9px;
  font-weight: 600;
  letter-spacing: .14em;
  line-height: 1.4;
  color: var(--cqs-muted);
  text-transform: uppercase;
}
#mkkj-panel .cqs-status[data-state="captcha"] .cqs-status-label { color: rgba(255, 255, 255, .72); }
#mkkj-panel .cqs-status-text {
  display: block;
  margin-top: 2px;
  font-size: 19px;
  font-weight: 300;
  line-height: 1.3;
  letter-spacing: .01em;
}
#mkkj-panel .cqs-status-meta {
  margin-top: 4px;
  font-size: 11px;
  line-height: 1.5;
  color: var(--cqs-muted);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
#mkkj-panel .cqs-status[data-state="captcha"] .cqs-status-meta { color: rgba(255, 255, 255, .78); }
#mkkj-panel .cqs-countdown {
  margin-top: 8px;
  padding: 5px 8px;
  background: rgba(255, 255, 255, .14);
  font-family: var(--cqs-mono);
  font-size: 10px;
  line-height: 1.6;
  color: #fff;
}
#mkkj-panel .cqs-countdown b { font-size: 14px; font-weight: 700; }

#mkkj-panel .cqs-section { padding: 12px; border-bottom: 1px solid var(--cqs-line); }
#mkkj-panel .cqs-kicker {
  margin-bottom: 8px;
  font-family: var(--cqs-mono);
  font-size: 9px;
  font-weight: 600;
  line-height: 1.4;
  letter-spacing: .14em;
  color: var(--cqs-muted);
  text-transform: uppercase;
}
#mkkj-panel .cqs-hint { margin-top: 8px; font-size: 11px; line-height: 1.65; color: var(--cqs-muted); }
#mkkj-panel .cqs-kicker-row { display: flex; align-items: center; justify-content: space-between; gap: 8px; margin-bottom: 8px; }
#mkkj-panel .cqs-kicker-row .cqs-kicker { margin-bottom: 0; }
#mkkj-panel .cqs-link-btn {
  margin: 0;
  padding: 0;
  background: transparent;
  color: var(--cqs-accent);
  border: 0;
  border-radius: 0;
  box-shadow: none;
  font-family: var(--cqs-mono);
  font-size: 9px;
  font-weight: 600;
  line-height: 1.4;
  letter-spacing: .08em;
  cursor: pointer;
  text-decoration: underline;
  -webkit-appearance: none;
  appearance: none;
}
#mkkj-panel .cqs-link-btn:hover { color: var(--cqs-ink); }

#mkkj-panel .cqs-seg { display: grid; grid-template-columns: 1fr 1fr; border: 1px solid var(--cqs-ink); border-radius: 0; }
#mkkj-panel .cqs-seg-btn {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: 1px;
  margin: 0;
  padding: 8px 10px;
  background: var(--cqs-paper);
  color: var(--cqs-ink);
  border: 0;
  border-radius: 0;
  box-shadow: none;
  text-align: left;
  cursor: pointer;
  -webkit-appearance: none;
  appearance: none;
}
#mkkj-panel .cqs-seg-btn + .cqs-seg-btn { border-left: 1px solid var(--cqs-ink); }
#mkkj-panel .cqs-seg-cn { font-size: 12px; font-weight: 600; line-height: 1.4; }
#mkkj-panel .cqs-seg-en {
  font-family: var(--cqs-mono);
  font-size: 9px;
  font-weight: 500;
  line-height: 1.4;
  letter-spacing: .1em;
  color: var(--cqs-muted);
}
#mkkj-panel .cqs-seg-btn.is-active { background: var(--cqs-accent); color: #fff; }
#mkkj-panel .cqs-seg-btn.is-active .cqs-seg-en { color: rgba(255, 255, 255, .72); }

#mkkj-panel .cqs-field { display: block; margin: 0 0 8px; }
#mkkj-panel .cqs-field-label {
  display: block;
  margin-bottom: 3px;
  font-family: var(--cqs-mono);
  font-size: 9px;
  font-weight: 500;
  line-height: 1.4;
  letter-spacing: .08em;
  color: var(--cqs-muted);
}
#mkkj-panel .cqs-input {
  display: block;
  width: 100%;
  height: 28px;
  margin: 0;
  padding: 4px 8px;
  background: #fff;
  color: var(--cqs-ink);
  border: 1px solid var(--cqs-line);
  border-radius: 0;
  box-shadow: none;
  outline: none;
  font-family: inherit;
  font-size: 11px;
  line-height: 1.4;
  -webkit-appearance: none;
  appearance: none;
}
#mkkj-panel select.cqs-input {
  padding-right: 4px;
  -webkit-appearance: auto;
  appearance: auto;
}
#mkkj-panel .cqs-input:focus { border-color: var(--cqs-accent); box-shadow: inset 0 0 0 1px var(--cqs-accent); }
#mkkj-panel .cqs-input::placeholder { color: #a3a3a3; }

#mkkj-panel .cqs-api-row { display: flex; align-items: center; justify-content: space-between; gap: 8px; margin-top: 2px; }
#mkkj-panel .cqs-api-hint { flex: 1 1 auto; min-width: 0; font-size: 10px; line-height: 1.5; color: var(--cqs-muted); }

#mkkj-panel .cqs-controls { display: grid; grid-template-columns: 1fr 1fr; gap: 8px; padding: 12px; border-bottom: 1px solid var(--cqs-line); }
#mkkj-panel .cqs-btn {
  height: 30px;
  margin: 0;
  padding: 0 10px;
  background: var(--cqs-paper);
  color: var(--cqs-ink);
  border: 1px solid var(--cqs-ink);
  border-radius: 0;
  box-shadow: none;
  font-family: inherit;
  font-size: 12px;
  font-weight: 500;
  line-height: 1;
  white-space: nowrap;
  cursor: pointer;
  -webkit-appearance: none;
  appearance: none;
}
#mkkj-panel .cqs-btn:hover { background: var(--cqs-paper-2); }
#mkkj-panel .cqs-btn-primary { background: var(--cqs-ink); color: #fff; }
#mkkj-panel .cqs-btn-primary:hover { background: var(--cqs-accent); border-color: var(--cqs-accent); }
#mkkj-panel .cqs-btn-sm { flex: none; height: 26px; padding: 0 12px; font-size: 11px; }

#mkkj-panel .cqs-logbox { padding: 12px; border-bottom: 0; }
#mkkj-panel .cqs-log {
  height: 136px;
  overflow-y: auto;
  padding: 8px;
  background: var(--cqs-paper-2);
  font-family: var(--cqs-mono);
  font-size: 10px;
  line-height: 1.75;
  color: var(--cqs-body);
  user-select: text;
  scrollbar-width: thin;
}
#mkkj-panel .cqs-log-line { display: flex; gap: 6px; word-break: break-word; }
#mkkj-panel .cqs-log-time { flex: none; color: var(--cqs-muted); }
#mkkj-panel .cqs-log-ok { color: var(--cqs-accent); }
#mkkj-panel .cqs-log-warn { color: var(--cqs-gold); }
#mkkj-panel .cqs-log-err { color: var(--cqs-orange); }

#mkkj-panel .cqs-foot {
  flex: none;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 8px 12px;
  background: var(--cqs-paper);
  border-top: 1px solid var(--cqs-line);
  font-family: var(--cqs-mono);
  font-size: 9px;
  line-height: 1.4;
  letter-spacing: .04em;
  color: var(--cqs-muted);
}
`;

  function injectStyle() {
    if (typeof GM_addStyle === 'function') {
      GM_addStyle(CSS);
      return;
    }
    const style = document.createElement('style');
    style.textContent = CSS;
    (document.head || document.documentElement).appendChild(style);
  }

  function buildPanel() {
    const panel = document.createElement('div');
    panel.id = 'mkkj-panel';
    if (settings.collapsed) panel.classList.add('cqs-collapsed');
    panel.innerHTML = `
      <header class="cqs-head" data-drag>
        <div class="cqs-head-title">
          <span class="cqs-title">某某科技自动刷课</span>
          <span class="cqs-ver">V3.0 / 闲秋</span>
        </div>
        <button type="button" class="cqs-icon-btn" data-act="collapse" title="收起 / 展开">–</button>
      </header>
      <div class="cqs-body">
        <div class="cqs-status" data-status-box data-state="running">
          <span class="cqs-status-label">STATUS / 状态</span>
          <span class="cqs-status-text" data-status>运行中</span>
          <div class="cqs-status-meta" data-progress>—</div>
          <div class="cqs-countdown" data-countdown hidden>随机等待中 · <b data-countdown-num>—</b> 秒后点击确认按钮</div>
        </div>
        <div class="cqs-section">
          <div class="cqs-kicker">验证码模式 / MODE</div>
          <div class="cqs-seg" role="group" aria-label="验证码处理模式">
            <button type="button" class="cqs-seg-btn" data-mode="manual" aria-pressed="false">
              <span class="cqs-seg-cn">手动验证码</span>
              <span class="cqs-seg-en">MANUAL</span>
            </button>
            <button type="button" class="cqs-seg-btn" data-mode="auto" aria-pressed="false">
              <span class="cqs-seg-cn">AI 识别验证码</span>
              <span class="cqs-seg-en">AUTO · VISION</span>
            </button>
          </div>
          <div class="cqs-hint" data-mode-hint></div>
        </div>
        <div class="cqs-section" data-api-box hidden>
          <div class="cqs-kicker-row">
            <span class="cqs-kicker">识别接口 / API</span>
            <button type="button" class="cqs-link-btn" data-act="toggle-api">展开</button>
          </div>
          <div data-api-body hidden>
            <label class="cqs-field">
              <span class="cqs-field-label">接口预设 PRESET</span>
              <select class="cqs-input" data-field="preset">
                ${Object.keys(PRESETS).map(k => `<option value="${k}">${PRESETS[k].label}</option>`).join('')}
              </select>
            </label>
            <label class="cqs-field">
              <span class="cqs-field-label">接口地址 ENDPOINT</span>
              <input class="cqs-input" data-field="endpoint" type="text" spellcheck="false" autocomplete="off" placeholder="https://.../chat/completions">
            </label>
            <label class="cqs-field">
              <span class="cqs-field-label">模型 MODEL</span>
              <input class="cqs-input" data-field="model" type="text" spellcheck="false" autocomplete="off" placeholder="视觉模型 ID / 名称">
            </label>
            <label class="cqs-field">
              <span class="cqs-field-label">API KEY（仅保存在本机）</span>
              <input class="cqs-input" data-field="apiKey" type="password" spellcheck="false" autocomplete="off" placeholder="sk-...">
            </label>
            <div class="cqs-api-row">
              <span class="cqs-api-hint" data-api-hint></span>
              <button type="button" class="cqs-btn cqs-btn-sm" data-act="save-api">保存</button>
            </div>
          </div>
        </div>
        <div class="cqs-controls">
          <button type="button" class="cqs-btn cqs-btn-primary" data-act="toggle-run">暂停</button>
          <button type="button" class="cqs-btn" data-act="next">下一集</button>
        </div>
        <div class="cqs-logbox">
          <div class="cqs-kicker">运行日志 / LOG</div>
          <div class="cqs-log" data-log></div>
        </div>
      </div>
      <footer class="cqs-foot">
        <span>确认前随机等待 5–15 秒</span>
        <span>SENSANT</span>
      </footer>
    `;
    (document.body || document.documentElement).appendChild(panel);

    els.panel = panel;
    els.head = panel.querySelector('[data-drag]');
    els.collapseBtn = panel.querySelector('[data-act="collapse"]');
    els.statusBox = panel.querySelector('[data-status-box]');
    els.status = panel.querySelector('[data-status]');
    els.progress = panel.querySelector('[data-progress]');
    els.countdown = panel.querySelector('[data-countdown]');
    els.countdownNum = panel.querySelector('[data-countdown-num]');
    els.modeBtns = Array.from(panel.querySelectorAll('[data-mode]'));
    els.modeHint = panel.querySelector('[data-mode-hint]');
    els.apiBox = panel.querySelector('[data-api-box]');
    els.apiBody = panel.querySelector('[data-api-body]');
    els.toggleApiBtn = panel.querySelector('[data-act="toggle-api"]');
    els.apiHint = panel.querySelector('[data-api-hint]');
    els.preset = panel.querySelector('[data-field="preset"]');
    els.endpoint = panel.querySelector('[data-field="endpoint"]');
    els.model = panel.querySelector('[data-field="model"]');
    els.apiKey = panel.querySelector('[data-field="apiKey"]');
    els.saveApiBtn = panel.querySelector('[data-act="save-api"]');
    els.toggleBtn = panel.querySelector('[data-act="toggle-run"]');
    els.nextBtn = panel.querySelector('[data-act="next"]');
    els.log = panel.querySelector('[data-log]');

    applyPosition(panel);
  }

  function applyPosition(panel) {
    const pos = settings.pos;
    if (pos && Number.isFinite(pos.left) && Number.isFinite(pos.top)) {
      const maxX = Math.max(0, window.innerWidth - 80);
      const maxY = Math.max(0, window.innerHeight - 40);
      panel.style.left = Math.min(Math.max(0, pos.left), maxX) + 'px';
      panel.style.top = Math.min(Math.max(0, pos.top), maxY) + 'px';
      panel.style.right = 'auto';
    }
  }

  function log(msg, level = 'info') {
    if (!els.log) return;
    const now = new Date();
    const time = [now.getHours(), now.getMinutes(), now.getSeconds()]
      .map(n => String(n).padStart(2, '0')).join(':');
    const line = document.createElement('div');
    line.className = 'cqs-log-line cqs-log-' + level;
    const t = document.createElement('span');
    t.className = 'cqs-log-time';
    t.textContent = time;
    const body = document.createElement('span');
    body.textContent = msg;
    line.append(t, body);
    els.log.appendChild(line);
    while (els.log.children.length > 120) els.log.removeChild(els.log.firstChild);
    els.log.scrollTop = els.log.scrollHeight;
  }

  function updateStatus() {
    if (!els.statusBox) return;
    let state = 'running';
    let label = '运行中';
    if (rt.done) {
      state = 'done';
      label = '已完成';
    } else if (!rt.running) {
      state = 'paused';
      label = '已暂停';
    } else if (rt.captcha.layer) {
      state = 'captcha';
      if (rt.captcha.kind === 'click') {
        label = '点击验证码 · 请手动完成';
      } else {
        const isAuto = rt.captcha.handling ? rt.captcha.handling === 'auto' : settings.mode === 'auto';
        label = isAuto ? '等待验证码 · AI 识别' : '等待验证码 · 手动输入';
      }
    }
    els.statusBox.dataset.state = state;
    els.panel.dataset.state = state;
    els.status.textContent = label;
    els.toggleBtn.textContent = rt.done ? '已完成' : (rt.running ? '暂停' : '继续');

    const items = rt.nav || [];
    let progress = '未识别到课程目录';
    if (items.length) {
      const cur = items[rt.current];
      const title = cur ? String(cur.title || cur.textContent || '').trim().replace(/\s+/g, ' ') : '';
      progress = `第 ${Math.min(rt.current + 1, items.length)} / ${items.length} 节` + (title ? ' · ' + title : '');
    }
    els.progress.textContent = progress;
    els.progress.title = progress;
  }

  function renderModeUI() {
    els.modeBtns.forEach(btn => {
      const active = btn.dataset.mode === settings.mode;
      btn.classList.toggle('is-active', active);
      btn.setAttribute('aria-pressed', active ? 'true' : 'false');
    });
    els.apiBox.hidden = settings.mode !== 'auto';
    els.modeHint.textContent = settings.mode === 'auto'
      ? '弹窗出现后自动截图、调用视觉模型识别并填入，随机等待 5–15 秒后点击确认；未配置接口或连续失败时回退为手动输入；点击选择类验证码需手动完成。'
      : '弹窗出现时自动暂停并提示，手动输入验证码并点击弹窗按钮后自动继续播放。';
    updateStatus();
  }

  function renderSettings() {
    els.preset.value = PRESETS[settings.preset] ? settings.preset : 'custom';
    els.endpoint.value = settings.endpoint || '';
    els.model.value = settings.model || '';
    els.apiKey.value = settings.apiKey || '';
    els.apiHint.textContent = (PRESETS[settings.preset] || PRESETS.custom).hint;
  }

  function renderApiOpen(open) {
    els.apiBody.hidden = !open;
    els.toggleApiBtn.textContent = open ? '收起' : '展开';
  }

  function saveApiSettings(silent) {
    const prevMissing = getMissingConfig();
    settings.preset = PRESETS[els.preset.value] ? els.preset.value : 'custom';
    settings.endpoint = els.endpoint.value.trim();
    settings.model = els.model.value.trim();
    settings.apiKey = els.apiKey.value.trim();
    store.set(STORE_KEY, settings);
    if (silent) return;
    const missing = getMissingConfig();
    if (missing) log('配置已保存，但仍缺少：' + missing, 'warn');
    else log('AI 接口配置已保存' + (prevMissing ? '，可以自动识别验证码了' : ''), 'ok');
  }

  function bindEvents() {
    // 拖动
    els.head.addEventListener('pointerdown', event => {
      if (event.button !== 0 || event.target.closest('button')) return;
      const rect = els.panel.getBoundingClientRect();
      const offX = event.clientX - rect.left;
      const offY = event.clientY - rect.top;
      els.panel.style.right = 'auto';
      els.panel.style.left = rect.left + 'px';
      els.panel.style.top = rect.top + 'px';
      const onMove = ev => {
        const maxX = Math.max(0, window.innerWidth - els.panel.offsetWidth);
        const maxY = Math.max(0, window.innerHeight - els.panel.offsetHeight);
        els.panel.style.left = Math.min(Math.max(0, ev.clientX - offX), maxX) + 'px';
        els.panel.style.top = Math.min(Math.max(0, ev.clientY - offY), maxY) + 'px';
      };
      const onUp = () => {
        document.removeEventListener('pointermove', onMove);
        document.removeEventListener('pointerup', onUp);
        const r = els.panel.getBoundingClientRect();
        settings.pos = { left: Math.round(r.left), top: Math.round(r.top) };
        store.set(STORE_KEY, settings);
      };
      document.addEventListener('pointermove', onMove);
      document.addEventListener('pointerup', onUp);
      event.preventDefault();
    });

    // 收起 / 展开
    els.collapseBtn.addEventListener('click', () => {
      settings.collapsed = !els.panel.classList.contains('cqs-collapsed');
      els.panel.classList.toggle('cqs-collapsed', settings.collapsed);
      els.collapseBtn.textContent = settings.collapsed ? '+' : '–';
      store.set(STORE_KEY, settings);
    });
    els.collapseBtn.textContent = settings.collapsed ? '+' : '–';

    // 模式切换
    els.modeBtns.forEach(btn => {
      btn.addEventListener('click', () => {
        if (btn.dataset.mode === settings.mode) return;
        setMode(btn.dataset.mode);
      });
    });

    // 接口配置
    els.preset.addEventListener('change', () => {
      const preset = PRESETS[els.preset.value] || PRESETS.custom;
      els.endpoint.value = preset.endpoint;
      els.model.value = preset.model;
      els.apiHint.textContent = preset.hint;
      saveApiSettings(true);
    });
    [els.endpoint, els.model, els.apiKey].forEach(input => {
      input.addEventListener('change', () => saveApiSettings(true));
    });
    els.saveApiBtn.addEventListener('click', () => saveApiSettings(false));
    els.toggleApiBtn.addEventListener('click', () => renderApiOpen(els.apiBody.hidden));

    // 控制按钮
    els.toggleBtn.addEventListener('click', toggleRunning);
    els.nextBtn.addEventListener('click', () => {
      if (rt.done) { log('本轮已看完，需要重刷请刷新页面'); return; }
      if (!rt.running) { log('当前已暂停，请先点击「继续」', 'warn'); return; }
      if (rt.captcha.layer) { log('验证码弹窗未处理，暂不能切换', 'warn'); return; }
      playNext(true);
    });
  }

  function setMode(mode) {
    settings.mode = mode === 'auto' ? 'auto' : 'manual';
    store.set(STORE_KEY, settings);
    renderModeUI();
    if (rt.captcha.layer && rt.captcha.kind === 'click') {
      if (settings.mode === 'auto') log('点击选择验证码需手动完成，请按提示依次点击图中字符', 'warn');
    } else if (rt.captcha.layer) {
      if (settings.mode === 'manual' && rt.captcha.handling === 'auto') {
        rt.captcha.autoToken += 1;
        if (rt.captcha.stopCountdown) {
          rt.captcha.stopCountdown();
          rt.captcha.stopCountdown = null;
        }
        els.countdown.hidden = true;
        rt.captcha.handling = 'manual';
        log('已切换为手动模式，请完成本次验证码输入', 'warn');
      } else if (settings.mode === 'auto' && rt.captcha.handling === 'manual') {
        rt.captcha.handling = null;
        log('已切换为 AI 识别模式，本次弹窗将自动识别');
      }
    }
    updateStatus();
  }

  function toggleRunning() {
    if (rt.done) {
      log('本轮已看完，需要重刷请刷新页面');
      return;
    }
    rt.running = !rt.running;
    if (!rt.running) {
      if (rt.video && !rt.video.paused) rt.video.pause();
      if (rt.captcha.layer) {
        rt.captcha.autoToken += 1;
        if (rt.captcha.stopCountdown) {
          rt.captcha.stopCountdown();
          rt.captcha.stopCountdown = null;
        }
        els.countdown.hidden = true;
        rt.captcha.handling = null;
      }
      log('已暂停');
    } else {
      log('已继续');
      if (rt.video && rt.video.paused && !rt.captcha.layer) {
        const p = rt.video.play();
        if (p && typeof p.catch === 'function') p.catch(() => {});
      }
    }
    updateStatus();
  }

  /* ---------------- captcha detection ---------------- */

  function getCaptchaRoot(layer) {
    const content = layer.querySelector('.layui-layer-content');
    if (!content) return layer;
    const iframe = content.querySelector('iframe');
    if (iframe) {
      try {
        const doc = iframe.contentDocument;
        if (doc && doc.body) return doc;
      } catch (e) { /* cross-origin iframe */ }
    }
    return content;
  }

  function findCaptchaInput(root) {
    const inputs = Array.from(root.querySelectorAll('input'));
    return inputs.find(el => {
      if (!isVisible(el)) return false;
      const type = (el.getAttribute('type') || 'text').toLowerCase();
      if (!['text', 'tel', 'number', 'search', ''].includes(type)) return false;
      return !el.disabled && !el.readOnly;
    }) || null;
  }

  function popupLooksLikeCaptcha(layer, root) {
    const text = String(layer.textContent || '') + ' ' + String(root.textContent || '');
    const hasInput = !!findCaptchaInput(root);
    const hasImage = Array.from(root.querySelectorAll('img, canvas')).some(el => isVisible(el));
    const hint = [layer.className, layer.id, root.className || ''].join(' ');
    if (/captcha|verify|yzm/i.test(hint)) return true;
    if (hasInput && hasImage) return true;
    // 纯文字提示（如「验证码错误」toast）不算弹窗，必须有可交互元素
    if (/验证码|captcha|校验码/i.test(text) && (hasInput || hasImage)) return true;
    return false;
  }

  function findCaptchaPopup() {
    const layers = Array.from(document.querySelectorAll('.layui-layer')).filter(isVisible);
    for (const layer of layers) {
      if (!layer.querySelector('.layui-layer-content')) continue;
      const root = getCaptchaRoot(layer);
      if (popupLooksLikeCaptcha(layer, root)) return { layer, root };
    }
    return null;
  }

  // 站点 need_code == 2 时 captcha.min.js 追加到 body 的点选弹层 .xcaptcha（通过/关闭后自行 remove）
  // 表单里遗留的隐藏 input[name="captcha"] 不算进行中
  function findClickCaptcha() {
    const widget = document.querySelector('.xcaptcha');
    if (widget && isVisible(widget)) return widget;
    const box = document.getElementById('video-captcha');
    if (!box) return null;
    const form = box.querySelector('form.bform, .bform');
    if (!form) return null;
    const hasWidget = !!form.querySelector('.xcaptcha, .xcaptcha_span, canvas, img, button') ||
      Array.from(form.querySelectorAll('input')).some(isVisible);
    return hasWidget ? box : null;
  }

  function findCaptchaImg(root) {
    const candidates = Array.from(root.querySelectorAll('img, canvas')).filter(el => isVisible(el));
    const keyword = /captcha|verify|vcode|yzm|checkcode|rand|code/i;
    const marked = candidates.find(el => {
      const hint = [el.getAttribute('src'), el.id, el.className, el.getAttribute('alt')].join(' ');
      return keyword.test(hint);
    });
    return marked || candidates[0] || null;
  }

  function findConfirmButton(root, layer) {
    const nodes = [];
    const push = el => { if (el && !nodes.includes(el)) nodes.push(el); };
    if (layer && layer.querySelectorAll) {
      layer.querySelectorAll('.layui-layer-btn0, .layui-layer-btn a, button, input[type="button"], input[type="submit"], a.btn, .btn').forEach(push);
    }
    if (root && root !== layer && root.querySelectorAll) {
      root.querySelectorAll('.layui-layer-btn0, button, input[type="button"], input[type="submit"], a.btn, .btn').forEach(push);
    }
    const visible = nodes.filter(isVisible);
    const exactTexts = /^(确定|确认|提交|验证|继续|开始播放|确定提交|确认提交)$/;
    const byText = visible.find(el => exactTexts.test(String(el.textContent || el.value || '').trim()));
    if (byText) return byText;
    const byClass = visible.find(el => el.classList.contains('layui-layer-btn0'));
    if (byClass) return byClass;
    const byType = visible.find(el => (el.getAttribute('type') || '').toLowerCase() === 'submit');
    if (byType) return byType;
    return visible.find(el => /确定|确认|提交|开始播放/.test(String(el.textContent || el.value || '').trim())) || null;
  }

  function setInputValue(input, value) {
    try { input.focus({ preventScroll: true }); } catch (e) { /* ignore */ }
    try { input.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true })); } catch (e) { /* ignore */ }
    const proto = input.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    const desc = Object.getOwnPropertyDescriptor(proto, 'value');
    if (desc && desc.set) desc.set.call(input, value);
    else input.value = value;
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.dispatchEvent(new Event('change', { bubbles: true }));
    try {
      input.dispatchEvent(new KeyboardEvent('keyup', { bubbles: true, key: 'Unidentified' }));
    } catch (e) { /* ignore */ }
  }

  /* ---------------- image & AI ---------------- */

  function blobToDataUrl(blob) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result || ''));
      reader.onerror = () => reject(new Error('图片读取失败'));
      reader.readAsDataURL(blob);
    });
  }

  function gmRequest(opts) {
    const { timeout = 60000, ...rest } = opts;
    return new Promise((resolve, reject) => {
      if (typeof GM_xmlhttpRequest === 'function') {
        GM_xmlhttpRequest({
          timeout,
          ...rest,
          onload: resolve,
          onerror: () => reject(new Error('网络请求失败')),
          ontimeout: () => reject(new Error('请求超时'))
        });
      } else {
        fetch(rest.url, {
          method: rest.method || 'GET',
          headers: rest.headers || {},
          body: rest.data
        }).then(async res => {
          resolve({ status: res.status, responseText: await res.text() });
        }).catch(() => reject(new Error('网络请求失败')));
      }
    });
  }

  async function fetchImageAsDataUrl(url) {
    if (typeof GM_xmlhttpRequest === 'function') {
      const res = await gmRequest({ method: 'GET', url, responseType: 'blob', timeout: 20000 });
      if (res.status >= 200 && res.status < 300 && res.response) {
        const blob = res.response instanceof Blob ? res.response : new Blob([res.response]);
        return await blobToDataUrl(blob);
      }
      throw new Error('图片下载失败 ' + res.status);
    }
    const resp = await fetch(url, { credentials: 'include' });
    if (!resp.ok) throw new Error('图片下载失败 ' + resp.status);
    return await blobToDataUrl(await resp.blob());
  }

  async function imageToDataUrl(el) {
    const src = el.currentSrc || el.src || '';
    if (/^data:image\//i.test(src)) return src;
    if (el.tagName === 'CANVAS') {
      try {
        return el.toDataURL('image/png');
      } catch (e) {
        throw new Error('无法读取画布验证码');
      }
    }
    const w = el.naturalWidth || el.width;
    const h = el.naturalHeight || el.height;
    if (w && h) {
      try {
        const canvas = document.createElement('canvas');
        canvas.width = w;
        canvas.height = h;
        canvas.getContext('2d').drawImage(el, 0, 0, w, h);
        return canvas.toDataURL('image/png');
      } catch (e) { /* 跨域图片会污染画布，改用原始字节 */ }
    }
    if (!src) throw new Error('验证码图片没有可读取的地址');
    const dataUrl = await fetchImageAsDataUrl(src);
    if (!/^data:image\//i.test(dataUrl)) throw new Error('下载内容不是图片');
    return dataUrl;
  }

  function cleanCaptchaText(raw, maxLen) {
    let text = String(raw == null ? '' : raw).trim();
    if (!text) return '';
    text = text.replace(/```[a-z]*|```/gi, ' ').trim();
    text = text.replace(/^[^\n]{0,16}?(验证码|识别结果|答案)\s*[:：是为]?\s*/i, '').trim();
    text = text.replace(/^[^\n]{0,16}?(?:answer|captcha|code)\s*[:：=]\s*/i, '').trim();
    const tokens = text.match(/[A-Za-z0-9]+/g) || [];
    if (!tokens.length) {
      return text.replace(/[\s"'`“”‘’「」『』【】\[\]()（）<>《》,，。.:：!！?？、;；\-]/g, '').slice(0, maxLen || 16);
    }
    if (maxLen) {
      const exact = tokens.find(t => t.length === maxLen);
      if (exact) return exact;
      const joined = tokens.join('');
      if (joined.length === maxLen) return joined;
    }
    const four = tokens.find(t => t.length === 4);
    if (four) return four;
    return tokens[tokens.length - 1];
  }

  async function recognizeCaptcha(dataUrl) {
    const endpoint = String(settings.endpoint || '').trim();
    const model = String(settings.model || '').trim();
    const apiKey = String(settings.apiKey || '').trim();
    const payload = {
      model,
      temperature: 0,
      max_tokens: 64,
      messages: [
        { role: 'system', content: '你是验证码识别工具。只输出验证码字符本身，不解释、不换行、不加标点或空格。' },
        {
          role: 'user',
          content: [
            { type: 'text', text: '识别图片中的验证码，按图片中的顺序输出字符（通常为 4 位字母或数字），只输出识别结果本身。' },
            { type: 'image_url', image_url: { url: dataUrl } }
          ]
        }
      ]
    };
    const res = await gmRequest({
      method: 'POST',
      url: endpoint,
      headers: {
        'Content-Type': 'application/json',
        'Authorization': 'Bearer ' + apiKey
      },
      data: JSON.stringify(payload),
      timeout: 60000
    });
    if (res.status < 200 || res.status >= 300) {
      let detail = '';
      try {
        const errJson = JSON.parse(res.responseText);
        detail = (errJson && errJson.error && errJson.error.message) || '';
      } catch (e) { /* ignore */ }
      throw new Error('接口错误 ' + res.status + (detail ? '：' + String(detail).slice(0, 80) : ''));
    }
    let json;
    try {
      json = JSON.parse(res.responseText);
    } catch (e) {
      throw new Error('接口返回不是合法 JSON');
    }
    const choice = json && json.choices && json.choices[0];
    const content = choice && choice.message ? choice.message.content : '';
    const text = Array.isArray(content)
      ? content.map(part => (part && part.text) || '').join('')
      : String(content || '');
    if (!text.trim()) throw new Error('接口未返回识别结果');
    return text;
  }

  /* ---------------- captcha flow ---------------- */

  function showCountdown(totalSeconds) {
    let left = totalSeconds;
    els.countdown.hidden = false;
    els.countdownNum.textContent = String(left);
    const timer = setInterval(() => {
      left -= 1;
      els.countdownNum.textContent = String(Math.max(0, left));
      if (left <= 0) clearInterval(timer);
    }, 1000);
    return () => {
      clearInterval(timer);
      els.countdown.hidden = true;
    };
  }

  function resetCaptchaState() {
    rt.captcha.autoToken += 1;
    if (rt.captcha.stopCountdown) {
      rt.captcha.stopCountdown();
      rt.captcha.stopCountdown = null;
    }
    rt.captcha.layer = null;
    rt.captcha.kind = null;
    rt.captcha.handling = null;
    rt.captcha.verifyingUntil = 0;
    rt.captcha.failCount = 0;
    if (els.countdown) els.countdown.hidden = true;
    updateStatus();
  }

  async function waitPopupClosed(layer, timeoutMs) {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      await sleep(300);
      if (!layer.isConnected || !isVisible(layer)) return true;
    }
    return false;
  }

  function debugPopup(layer) {
    try {
      const html = String(layer.innerHTML || '').replace(/\s+/g, ' ').trim().slice(0, 260);
      if (html) log('弹窗结构片段：' + html, 'warn');
    } catch (e) { /* ignore */ }
  }

  async function handleAutoCaptcha(popup) {
    const { layer, root } = popup;
    const token = ++rt.captcha.autoToken;
    const alive = () => token === rt.captcha.autoToken && rt.captcha.layer === layer && layer.isConnected && isVisible(layer);
    const fallbackManual = () => {
      log(MANUAL_HINT, 'warn');
      rt.captcha.handling = 'manual';
      updateStatus();
    };

    rt.captcha.handling = 'auto';
    updateStatus();

    const missing = getMissingConfig();
    if (missing) {
      log('AI 识别未配置（缺少 ' + missing + '），本次改为手动输入', 'warn');
      fallbackManual();
      return;
    }

    // 站点答错后会关闭旧弹窗并重新弹出新的验证码弹窗，失败次数跨弹窗累计
    if (rt.captcha.failCount >= MAX_AUTO_ATTEMPTS) {
      log(`AI 已尝试 ${MAX_AUTO_ATTEMPTS} 次仍未通过，改为手动输入`, 'err');
      fallbackManual();
      return;
    }

    while (rt.captcha.failCount < MAX_AUTO_ATTEMPTS) {
      if (!alive()) return;
      const attempt = rt.captcha.failCount + 1;
      log(`检测到验证码弹窗，AI 识别中…（第 ${attempt}/${MAX_AUTO_ATTEMPTS} 次）`);
      updateStatus();

      try {
        const img = findCaptchaImg(root);
        if (!img) {
          debugPopup(layer);
          throw new Error('弹窗内未找到验证码图片');
        }
        const dataUrl = await imageToDataUrl(img);
        if (!alive()) return;

        const raw = await recognizeCaptcha(dataUrl);
        if (!alive()) return;

        const input = findCaptchaInput(root);
        if (!input) {
          debugPopup(layer);
          throw new Error('弹窗内未找到验证码输入框');
        }
        const maxLen = parseInt(input.getAttribute('maxlength') || '', 10) || 0;
        const code = cleanCaptchaText(raw, maxLen);
        if (!code) throw new Error('识别结果为空（模型返回：' + String(raw).slice(0, 40) + '）');

        setInputValue(input, code);
        log('识别结果：' + code + '，已填入输入框', 'ok');

        const wait = randomWaitSeconds();
        log(`随机等待 ${wait} 秒后点击确认…`);
        const stopCountdown = showCountdown(wait);
        rt.captcha.stopCountdown = stopCountdown;
        await sleep(wait * 1000);
        if (rt.captcha.stopCountdown === stopCountdown) rt.captcha.stopCountdown = null;
        stopCountdown();
        if (!alive()) return;

        const btn = findConfirmButton(root, layer);
        const btnLabel = btn ? String(btn.textContent || btn.value || '').trim() || '确定' : '';
        rt.captcha.verifyingUntil = Date.now() + POPUP_CLOSE_WAIT_MS + VERIFY_RESULT_GRACE_MS;
        if (btn) {
          btn.click();
          log(`已点击「${btnLabel}」，等待验证结果…`);
        } else {
          input.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, key: 'Enter', code: 'Enter', keyCode: 13, which: 13 }));
          log('未找到确认按钮，已按回车提交', 'warn');
        }

        const closed = await waitPopupClosed(layer, POPUP_CLOSE_WAIT_MS);
        rt.captcha.failCount += 1;

        if (!closed) {
          rt.captcha.verifyingUntil = 0;
          if (!alive()) return;
          const popupText = String(layer.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 80);
          if (/错误|不正确|失败|过期|无效|重新/.test(popupText)) log('验证码未通过：' + popupText, 'warn');
          else log('弹窗仍未关闭，准备重试…', 'warn');
        } else {
          // 弹窗关闭不代表通过：答错时站点会立即重新弹出验证码弹窗，留出宽限期观察
          const graceEnd = Date.now() + VERIFY_RESULT_GRACE_MS;
          rt.captcha.verifyingUntil = graceEnd;
          let reopened = false;
          while (Date.now() < graceEnd) {
            await sleep(300);
            if (token !== rt.captcha.autoToken) return; // 已被新弹窗接管，或模式/运行状态变化
            const p = findCaptchaPopup();
            if (p && p.layer !== layer) { reopened = true; break; }
          }
          if (token !== rt.captcha.autoToken) return;
          if (reopened) {
            rt.captcha.verifyingUntil = 0;
            log('验证码未通过，准备重新识别…', 'warn');
            return; // 新弹窗由 tick 接管，失败次数已累计
          }
          rt.captcha.verifyingUntil = 0;
          log('验证码已通过，继续播放', 'ok');
          resetCaptchaState();
          return;
        }
      } catch (err) {
        rt.captcha.verifyingUntil = 0;
        if (!alive()) return;
        log('AI 识别失败：' + (err && err.message ? err.message : err), 'err');
        rt.captcha.failCount += 1;
      }

      if (!alive()) return;
      await sleep(1200);
    }

    if (alive()) {
      log(`AI 已尝试 ${MAX_AUTO_ATTEMPTS} 次仍未通过，改为手动输入`, 'err');
      fallbackManual();
    }
  }

  /* ---------------- course playback ---------------- */

  function syncNav() {
    const items = Array.from(document.querySelectorAll('a[target="_self"]'));
    rt.nav = items;
    let index = -1;
    items.forEach((item, i) => {
      if (item.classList.contains('on')) index = i;
    });
    if (index >= 0) rt.current = index;
    return items;
  }

  function finish(msg) {
    rt.done = true;
    rt.running = false;
    log(msg, 'ok');
    updateStatus();
  }

  function ensureVideo() {
    let video = rt.video;
    if (video && !video.isConnected) video = null;
    if (!video) {
      video = document.querySelector('video');
      if (!video) return null;
      rt.video = video;
      rt.playLogged = false;
      rt.playErrLogged = false;
      log('已绑定视频元素');
    }
    if (video.muted !== true) video.muted = true;
    if (video.volume !== 0) video.volume = 0;
    if (video.playbackRate !== 1.0) video.playbackRate = 1.0;
    return video;
  }

  async function playNext(manual = false) {
    if (rt.busyNext) return;
    rt.busyNext = true;
    try {
      const items = syncNav();
      if (!items.length) {
        log('未找到课程目录，无法切换', 'warn');
        return;
      }
      if (rt.current >= items.length - 1) {
        finish('已看完！');
        return;
      }
      if (!manual) {
        log(`本节播放结束，${NEXT_DELAY_S} 秒后播放下一个视频`);
        await sleep(NEXT_DELAY_S * 1000);
        if (!rt.running) return;
      }
      const fresh = syncNav();
      const next = fresh[rt.current + 1];
      if (!next) {
        finish('已看完！');
        return;
      }
      const nextTitle = String(next.title || next.textContent || '').trim();
      if (nextTitle === '考试') {
        finish('课已看完！下一项是考试');
        return;
      }
      log('切换到下一集' + (nextTitle ? '：' + nextTitle.slice(0, 28) : ''));
      next.click();
      rt.video = null;
      rt.switchCooldownUntil = Date.now() + SWITCH_COOLDOWN_MS;
    } finally {
      rt.busyNext = false;
    }
  }

  function tickVideo() {
    const items = syncNav();
    if (items.length) {
      const cur = items[rt.current];
      const title = cur ? String(cur.title || cur.textContent || '').trim() : '';
      if (title === '考试') {
        finish('课已看完！');
        return;
      }
    }

    if (Date.now() < rt.switchCooldownUntil) {
      updateStatus();
      return;
    }

    const video = ensureVideo();
    if (!video) {
      if (!rt.noVideoLogged) {
        rt.noVideoLogged = true;
        log('未找到视频元素，等待页面加载…');
      }
      updateStatus();
      return;
    }
    rt.noVideoLogged = false;

    if (video.ended) {
      playNext();
      return;
    }

    if (video.paused && !rt.busyNext) {
      const p = video.play();
      if (p && typeof p.catch === 'function') {
        p.catch(err => {
          if (!rt.playErrLogged) {
            rt.playErrLogged = true;
            log('自动播放被拦截：' + (err && err.message ? err.message : err) + '，请保持页面前台运行', 'warn');
          }
        });
      }
      if (!rt.playLogged) {
        rt.playLogged = true;
        log(video.readyState === 4 ? '加载完成，开始播放' : '开始播放');
      }
    }
    updateStatus();
  }

  function tick() {
    if (rt.done || !rt.running) return;

    const popup = findCaptchaPopup();
    if (popup) {
      if (rt.captcha.layer !== popup.layer) {
        if (rt.captcha.layer) {
          // 旧弹窗被新弹窗替换：作废进行中的识别任务
          rt.captcha.autoToken += 1;
          if (rt.captcha.stopCountdown) {
            rt.captcha.stopCountdown();
            rt.captcha.stopCountdown = null;
          }
          els.countdown.hidden = true;
          log('验证码弹窗已刷新');
        }
        rt.captcha.layer = popup.layer;
        rt.captcha.kind = 'input';
        rt.captcha.handling = null;
        rt.captcha.verifyingUntil = 0;
      }
      if (!rt.captcha.handling) {
        if (settings.mode === 'auto') {
          handleAutoCaptcha(popup);
        } else {
          rt.captcha.handling = 'manual';
          log('检测到验证码弹窗，请手动输入验证码并点击弹窗按钮，完成后会自动继续', 'warn');
        }
      }
      updateStatus();
      return;
    }

    const clickBox = findClickCaptcha();
    if (clickBox) {
      if (rt.captcha.layer !== clickBox) {
        if (rt.captcha.layer) {
          rt.captcha.autoToken += 1;
          if (rt.captcha.stopCountdown) {
            rt.captcha.stopCountdown();
            rt.captcha.stopCountdown = null;
          }
          els.countdown.hidden = true;
          log('验证码弹窗已刷新');
        }
        rt.captcha.layer = clickBox;
        rt.captcha.kind = 'click';
        rt.captcha.handling = null;
        rt.captcha.verifyingUntil = 0;
        rt.captcha.failCount = 0;
      }
      if (!rt.captcha.handling) {
        rt.captcha.handling = 'manual';
        if (rt.video && !rt.video.paused) rt.video.pause();
        log('检测到点击选择验证码，请按提示依次点击图中字符，完成后会自动继续', 'warn');
      }
      updateStatus();
      return;
    }

    if (rt.captcha.layer) {
      if (Date.now() < rt.captcha.verifyingUntil) {
        updateStatus();
        return;
      }
      resetCaptchaState();
      log('验证码已处理，继续播放', 'ok');
    }

    tickVideo();
  }

  /* ---------------- boot ---------------- */

  function boot() {
    if (document.getElementById('mkkj-panel')) return;
    injectStyle();
    buildPanel();
    renderSettings();
    bindEvents();
    renderModeUI();
    renderApiOpen(!!getMissingConfig());
    syncNav();
    updateStatus();

    log('脚本已启动 · ' + (settings.mode === 'auto' ? 'AI 识别模式' : '手动验证码模式'));
    log('提示：请保持页面前台运行');
    if (settings.mode === 'auto') {
      const missing = getMissingConfig();
      if (missing) log('AI 识别未配置（缺少 ' + missing + '），弹窗出现时会先回退为手动输入', 'warn');
    }

    rt.timer = setInterval(tick, TICK_MS);
    tick();
    console.log('[某某科技自动刷课 v3.0] 已启动，面板在页面右上角；当前模式：' + (settings.mode === 'auto' ? 'AI 识别' : '手动验证码'));
  }

  function safeBoot() {
    try {
      boot();
    } catch (err) {
      console.error('[某某科技自动刷课 v3.0] 启动失败：', err);
    }
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', safeBoot, { once: true });
  } else {
    safeBoot();
  }
})();
