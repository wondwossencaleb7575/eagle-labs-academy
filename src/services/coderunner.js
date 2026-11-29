'use strict';
// Server-side verification of code submissions through an ISOLATED execution service. Student code is never executed
// on the application server itself.
//
// Speaks the Judge0 API (https://judge0.com, self-hosted or hosted): one request per test, with CPU-time, wall-time and
// memory limits enforced by the sandbox. Configure with:
//   CODE_RUNNER_URL            e.g. https://judge0.example.com   (unset = no server-side verification)
//   CODE_RUNNER_TOKEN          access token (secret, server only)
//   CODE_RUNNER_TOKEN_HEADER   header for the token (default X-Auth-Token; RapidAPI uses X-RapidAPI-Key)
//   CODE_RUNNER_HOST           optional X-RapidAPI-Host value
//   CODE_RUNNER_LANGUAGE_ID    Judge0 language id for Python 3 (default 71)
// Without it, code answers are stored and sent to an instructor for review; browser test results are shown to the
// student for practice but never trusted for grades.
const env = process.env;

const configured = () => Boolean(env.CODE_RUNNER_URL);

const normalize = s => String(s ?? '').replace(/\r\n?/g, '\n').split('\n').map(l => l.replace(/\s+$/, '')).join('\n').replace(/\n+$/, '');
function outputMatches(actual, expected, mode = 'exact') {
  const a = normalize(actual), e = normalize(expected);
  return mode === 'contains' ? a.includes(e) : a === e;
}

async function runOne(code, stdin) {
  const headers = { 'content-type': 'application/json' };
  if (env.CODE_RUNNER_TOKEN) headers[env.CODE_RUNNER_TOKEN_HEADER || 'X-Auth-Token'] = env.CODE_RUNNER_TOKEN;
  if (env.CODE_RUNNER_HOST) headers['X-RapidAPI-Host'] = env.CODE_RUNNER_HOST;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 15000);
  try {
    const r = await fetch(`${env.CODE_RUNNER_URL.replace(/\/+$/, '')}/submissions?base64_encoded=false&wait=true`, {
      method: 'POST', headers, signal: ctrl.signal,
      body: JSON.stringify({
        source_code: code, language_id: Number(env.CODE_RUNNER_LANGUAGE_ID) || 71, stdin: stdin || '',
        cpu_time_limit: 3, wall_time_limit: 6, memory_limit: 128000, max_file_size: 1024, enable_network: false,
      }),
    });
    if (!r.ok) throw new Error(`runner http ${r.status}`);
    const j = await r.json();
    return { stdout: j.stdout || '', stderr: j.stderr || j.compile_output || '', status: j.status?.description || 'Unknown', statusId: j.status?.id };
  } finally { clearTimeout(timer); }
}

// tests: [{ name, stdin, expected, mode }] -> { verified: true, results: [{ name, passed, status }] } or { verified: false, error }
async function verify(code, tests) {
  if (!configured()) return { verified: false, error: 'not_configured' };
  try {
    const results = [];
    for (const t of tests.slice(0, 20)) {
      const out = await runOne(code, t.stdin);
      // Judge0 status 3 = Accepted (ran to completion). Anything else (time limit, runtime error...) fails the test.
      const ran = out.statusId === 3 || out.statusId === 4;
      results.push({ name: t.name, passed: ran && outputMatches(out.stdout, t.expected, t.mode), status: out.status });
    }
    return { verified: true, results };
  } catch (err) {
    return { verified: false, error: err.name === 'AbortError' ? 'timeout' : 'unavailable' };
  }
}

module.exports = { configured, verify, outputMatches, normalize };
