// Python runtime for the coding playground. Runs in a dedicated Web Worker (its own thread, no access to the page).
//
// Isolation:
//  * Student code runs in the student's own browser, never on the Eagle Labs server.
//  * This worker is served with its own Content-Security-Policy: it may only load scripts from this site and
//    compile WebAssembly; it cannot run eval()-style JavaScript.
//  * After Python has loaded, every network API of the worker (fetch, XMLHttpRequest, WebSocket, importScripts...)
//    is removed, so code typed by a student cannot make web requests, not even to this site.
//  * The page kills the whole worker if a run exceeds its time limit (infinite loops), and output is capped.
import { loadPyodide } from '/pyodide/pyodide.mjs';

const OUTPUT_LIMIT = 100000;
let py = null;

function lockDown() {
  const names = ['fetch', 'XMLHttpRequest', 'WebSocket', 'EventSource', 'importScripts', 'Request', 'BroadcastChannel', 'WebTransport', 'indexedDB', 'caches'];
  for (let scope = self; scope && scope !== Object.prototype; scope = Object.getPrototypeOf(scope)) {
    for (const name of names) {
      if (Object.prototype.hasOwnProperty.call(scope, name)) {
        try { Object.defineProperty(scope, name, { value: undefined, configurable: false, writable: false }); } catch { /* not configurable: ignore */ }
      }
    }
  }
}

const RUNNER = `
import sys, io, builtins, traceback

class _Capped(io.StringIO):
    def write(self, s):
        if self.tell() > ${OUTPUT_LIMIT}:
            raise RuntimeError("Output limit reached (100,000 characters).")
        return super().write(s)

def __eagle_run(code, stdin_text):
    out = _Capped()
    lines = iter(stdin_text.split("\\n")) if stdin_text else iter(())
    def _input(prompt=""):
        out.write(str(prompt))
        try:
            return next(lines)
        except StopIteration:
            raise EOFError("The program asked for input, but no more input lines were given.")
    old = (sys.stdout, sys.stderr, builtins.input)
    sys.stdout = sys.stderr = out
    builtins.input = _input
    error = None
    try:
        exec(compile(code, "main.py", "exec"), {"__name__": "__main__", "__builtins__": builtins})
    except SystemExit:
        pass
    except BaseException as e:
        tb = traceback.extract_tb(e.__traceback__)
        frames = [f for f in tb if f.filename == "main.py"]
        where = f"line {frames[-1].lineno}" if frames else ""
        error = {"type": type(e).__name__, "message": str(e), "line": frames[-1].lineno if frames else None,
                 "text": "".join(traceback.format_exception_only(type(e), e)).strip(), "where": where}
    finally:
        sys.stdout, sys.stderr, builtins.input = old
    return {"stdout": out.getvalue()[:${OUTPUT_LIMIT}], "error": error}
`;

async function init() {
  py = await loadPyodide({ indexURL: '/pyodide/', stdout: () => {}, stderr: () => {} });
  py.runPython(RUNNER);
  lockDown();
  postMessage({ type: 'ready', version: py.version });
}

const ready = init().catch(err => postMessage({ type: 'fatal', message: String(err && err.message || err) }));

onmessage = async ({ data }) => {
  if (!data || data.type !== 'run') return;
  await ready;
  if (!py) return;
  const started = performance.now();
  try {
    const run = py.globals.get('__eagle_run');
    const result = run(String(data.code || ''), String(data.stdin || '')).toJs({ dict_converter: Object.fromEntries });
    run.destroy();
    postMessage({ type: 'result', id: data.id, stdout: result.stdout, error: result.error || null, ms: Math.round(performance.now() - started) });
  } catch (err) {
    postMessage({ type: 'result', id: data.id, stdout: '', error: { type: 'Error', text: String(err && err.message || err) }, ms: Math.round(performance.now() - started) });
  }
};
