// Source of public/js/editor.bundle.js (build with `npm run build:editor`).
// Exposes window.EagleEditor.create(textarea, { readOnly }) which replaces a <textarea> with a CodeMirror 6 editor
// and keeps the textarea's value in sync, so ordinary form submission keeps working.
import { EditorState } from '@codemirror/state';
import { EditorView, keymap, lineNumbers, highlightActiveLine, highlightActiveLineGutter, drawSelection } from '@codemirror/view';
import { defaultKeymap, history, historyKeymap, indentWithTab } from '@codemirror/commands';
import { indentOnInput, bracketMatching, syntaxHighlighting, HighlightStyle, indentUnit } from '@codemirror/language';
import { python } from '@codemirror/lang-python';
import { tags as t } from '@lezer/highlight';

const theme = EditorView.theme({
  '&': { color: '#e6e9ef', backgroundColor: '#0b0d11', fontSize: '14px', height: '100%' },
  '.cm-content': { fontFamily: '"Geist Mono", ui-monospace, SFMono-Regular, Menlo, monospace', caretColor: '#8fa2ff', padding: '12px 0' },
  '.cm-scroller': { fontFamily: '"Geist Mono", ui-monospace, SFMono-Regular, Menlo, monospace', lineHeight: '1.6' },
  '.cm-gutters': { backgroundColor: '#0b0d11', color: '#5d6575', border: 'none', borderRight: '1px solid rgba(255,255,255,.07)' },
  '.cm-activeLine': { backgroundColor: 'rgba(61,92,255,.07)' },
  '.cm-activeLineGutter': { backgroundColor: 'rgba(61,92,255,.10)', color: '#b6bcc8' },
  '&.cm-focused': { outline: 'none' },
  '&.cm-focused .cm-cursor': { borderLeftColor: '#8fa2ff', borderLeftWidth: '2px' },
  '.cm-selectionBackground, &.cm-focused .cm-selectionBackground, ::selection': { backgroundColor: 'rgba(61,92,255,.35) !important' },
  '.cm-matchingBracket': { backgroundColor: 'rgba(95,212,244,.15)', outline: '1px solid rgba(95,212,244,.4)' },
}, { dark: true });

const highlight = HighlightStyle.define([
  { tag: [t.keyword, t.controlKeyword, t.definitionKeyword, t.moduleKeyword], color: '#8fa2ff' },
  { tag: [t.string, t.special(t.string)], color: '#7fd8a8' },
  { tag: [t.number, t.bool, t.null], color: '#f3b74f' },
  { tag: [t.comment, t.lineComment], color: '#6b7385', fontStyle: 'italic' },
  { tag: [t.function(t.variableName), t.function(t.propertyName)], color: '#5fd4f4' },
  { tag: [t.definition(t.variableName), t.className], color: '#f3f5f8', fontWeight: '600' },
  { tag: [t.operator, t.punctuation], color: '#b6bcc8' },
  { tag: t.self, color: '#ff9fb2' },
]);

function create(textarea, { readOnly = false } = {}) {
  const host = document.createElement('div');
  host.className = 'code-editor';
  textarea.after(host);
  textarea.hidden = true;
  const view = new EditorView({
    parent: host,
    state: EditorState.create({
      doc: textarea.value,
      extensions: [
        lineNumbers(), highlightActiveLineGutter(), highlightActiveLine(), drawSelection(), history(),
        indentOnInput(), bracketMatching(), indentUnit.of('    '), python(),
        syntaxHighlighting(highlight), theme,
        keymap.of([...defaultKeymap, ...historyKeymap, indentWithTab]),
        EditorView.cspNonce.of((document.querySelector('meta[name="csp-nonce"]') || {}).content || ''),
        EditorState.readOnly.of(readOnly), EditorView.editable.of(!readOnly),
        EditorView.contentAttributes.of({ 'aria-label': textarea.getAttribute('aria-label') || 'Code editor', spellcheck: 'false', autocapitalize: 'off', autocorrect: 'off' }),
        EditorView.updateListener.of(u => { if (u.docChanged) textarea.value = u.state.doc.toString(); }),
      ],
    }),
  });
  const api = {
    view,
    getValue: () => view.state.doc.toString(),
    setValue: value => view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: value } }),
    focus: () => view.focus(),
  };
  textarea.eagleEditor = api; // lets page scripts (and browser tests) reach the editor behind a textarea
  return api;
}

window.EagleEditor = { create };
