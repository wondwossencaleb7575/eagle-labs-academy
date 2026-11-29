// Coding workspace: code editor + Python runner + console + self-check tests.
// Markup contract (see views/partials/code-workspace.ejs):
//   [data-workspace]               root
//     textarea[data-code]          the code (submitted with the form, if any)
//     textarea[data-stdin]         optional input lines for input()
//     [data-run] [data-reset] [data-check]   buttons
//     [data-output]                console output
//     [data-status]                runtime status line
//     script[type="application/json"][data-tests]   visible tests [{name, stdin, expected, mode}]
//     [data-test-list]             where test results are shown
//     input[data-client-results]   hidden field that receives the self-check results (shown to teachers, never trusted)
(function () {
  'use strict';
  var TIME_LIMIT_MS = 8000;
  var worker = null, ready = null, pending = {}, seq = 0, listeners = [];

  function setStatus(state, text) { listeners.forEach(function (fn) { fn(state, text); }); }

  function start() {
    if (ready) return ready;
    setStatus('loading', document.documentElement.lang === 'am' ? 'ፓይተን በመጫን ላይ…' : 'Loading Python…');
    ready = new Promise(function (resolve, reject) {
      try { worker = new Worker('/js/py-worker.mjs', { type: 'module' }); } catch (e) { reject(e); return; }
      worker.onmessage = function (ev) {
        var m = ev.data || {};
        if (m.type === 'ready') { setStatus('ready', 'Python ' + m.version); resolve(); }
        else if (m.type === 'fatal') { setStatus('error', m.message); reject(new Error(m.message)); }
        else if (m.type === 'result' && pending[m.id]) { var p = pending[m.id]; delete pending[m.id]; clearTimeout(p.timer); p.resolve(m); }
      };
      worker.onerror = function (e) { setStatus('error', e.message || 'Python could not start.'); reject(e); };
    });
    return ready;
  }

  // Kills the worker (e.g. an infinite loop) and starts a fresh one.
  function restart() {
    if (worker) worker.terminate();
    worker = null; ready = null;
    Object.keys(pending).forEach(function (id) { pending[id].resolve({ timeout: true }); delete pending[id]; });
    return start();
  }

  function run(code, stdin) {
    return start().then(function () {
      return new Promise(function (resolve) {
        var id = ++seq;
        var timer = setTimeout(function () { delete pending[id]; resolve({ timeout: true }); restart(); }, TIME_LIMIT_MS);
        pending[id] = { resolve: resolve, timer: timer };
        worker.postMessage({ type: 'run', id: id, code: code, stdin: stdin || '' });
      });
    });
  }

  var normalize = function (s) { return String(s == null ? '' : s).replace(/\r\n?/g, '\n').split('\n').map(function (l) { return l.replace(/\s+$/, ''); }).join('\n').replace(/\n+$/, ''); };
  function matches(actual, expected, mode) { var a = normalize(actual), e = normalize(expected); return mode === 'contains' ? a.indexOf(e) !== -1 : a === e; }

  function bind(root) {
    var textarea = root.querySelector('[data-code]');
    var stdinBox = root.querySelector('[data-stdin]');
    var out = root.querySelector('[data-output]');
    var status = root.querySelector('[data-status]');
    var testsEl = root.querySelector('script[data-tests]');
    var list = root.querySelector('[data-test-list]');
    var clientField = root.querySelector('[data-client-results]');
    var starter = textarea.value;
    var tests = [];
    try { tests = testsEl ? JSON.parse(testsEl.textContent) : []; } catch (e) { tests = []; }
    var t = function (k) { return root.getAttribute('data-t-' + k) || k; };

    var editor = null;
    if (window.EagleEditor && !textarea.hasAttribute('data-plain')) {
      try { editor = window.EagleEditor.create(textarea, { readOnly: textarea.readOnly }); } catch (e) { editor = null; }
    }
    var getCode = function () { return editor ? editor.getValue() : textarea.value; };

    listeners.push(function (state, text) { if (status) { status.setAttribute('data-state', state); status.querySelector('[data-status-text]').textContent = text; } });

    function print(result, header) {
      out.textContent = '';
      if (header) { var h = document.createElement('span'); h.className = 'muted-line'; h.textContent = header + '\n'; out.appendChild(h); }
      if (result.timeout) { var tm = document.createElement('span'); tm.className = 'err'; tm.textContent = t('timeout'); out.appendChild(tm); return; }
      out.appendChild(document.createTextNode(result.stdout || ''));
      if (result.error) { var e = document.createElement('span'); e.className = 'err'; e.textContent = (result.stdout ? '\n' : '') + result.error.text + (result.error.line ? ' (' + t('line') + ' ' + result.error.line + ')' : ''); out.appendChild(e); }
      if (!result.stdout && !result.error) { var n = document.createElement('span'); n.className = 'muted-line'; n.textContent = t('no_output'); out.appendChild(n); }
    }

    var runBtn = root.querySelector('[data-run]');
    if (runBtn) runBtn.addEventListener('click', function () {
      runBtn.disabled = true;
      setStatus('running', t('running'));
      run(getCode(), stdinBox ? stdinBox.value : '').then(function (r) {
        print(r, r.ms != null ? '▶ ' + r.ms + ' ms' : '');
        setStatus('ready', t('ready'));
      }).catch(function (e) { out.textContent = String(e && e.message || e); }).then(function () { runBtn.disabled = false; });
    });

    var resetBtn = root.querySelector('[data-reset]');
    if (resetBtn) resetBtn.addEventListener('click', function () {
      if (!window.confirm(t('reset_confirm'))) return;
      if (editor) editor.setValue(starter); else textarea.value = starter;
    });

    var checkBtn = root.querySelector('[data-check]');
    if (checkBtn && tests.length) checkBtn.addEventListener('click', function () {
      checkBtn.disabled = true;
      setStatus('running', t('checking'));
      var results = [], code = getCode(), i = 0;
      var rows = list ? list.querySelectorAll('[data-test]') : [];
      (function next() {
        if (i >= tests.length) {
          var passed = results.filter(function (r) { return r.passed; }).length;
          out.textContent = t('summary').replace('{passed}', passed).replace('{total}', tests.length);
          if (clientField) clientField.value = JSON.stringify(results);
          setStatus('ready', t('ready'));
          checkBtn.disabled = false;
          return;
        }
        var test = tests[i];
        run(code, test.stdin).then(function (r) {
          var ok = !r.timeout && !r.error && matches(r.stdout, test.expected, test.mode);
          results.push({ name: test.name, passed: ok });
          var row = rows[i];
          if (row) {
            row.setAttribute('data-state', ok ? 'pass' : 'fail');
            var detail = row.querySelector('[data-detail]');
            if (detail) detail.textContent = ok ? '' : (r.timeout ? t('timeout') : r.error ? r.error.text : t('got') + '\n' + (r.stdout || '∅'));
          }
          i++; next();
        });
      })();
    });

    // Warm up Python as soon as the workspace is visible, so the first run is quick.
    if ('requestIdleCallback' in window) window.requestIdleCallback(function () { start().catch(function () {}); }); else setTimeout(function () { start().catch(function () {}); }, 400);
  }

  document.querySelectorAll('[data-workspace]').forEach(bind);
})();
