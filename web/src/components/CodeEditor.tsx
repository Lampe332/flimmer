import { useEffect, useRef } from 'react'
import { EditorState, StateEffect, StateField } from '@codemirror/state'
import { Decoration, EditorView, drawSelection, highlightActiveLine, highlightActiveLineGutter, keymap, lineNumbers, type DecorationSet } from '@codemirror/view'
import { defaultKeymap, history, historyKeymap, indentWithTab } from '@codemirror/commands'
import { HighlightStyle, bracketMatching, indentOnInput, syntaxHighlighting } from '@codemirror/language'
import { javascript } from '@codemirror/lang-javascript'
import { json } from '@codemirror/lang-json'
import { tags } from '@lezer/highlight'

/**
 * CodeMirror 6 for the extension builder. Only ever loaded through a dynamic import, so the editor stays out of the
 * main bundle. `errorLine` (1-based) tints that line and scrolls it into view.
 */

const setError = StateEffect.define<number | null>()

const errorField = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update(deco, tr) {
    for (const e of tr.effects) {
      if (!e.is(setError)) continue
      if (e.value == null || e.value < 1 || e.value > tr.state.doc.lines) return Decoration.none
      return Decoration.set([Decoration.line({ class: 'cm-error-line' }).range(tr.state.doc.line(e.value).from)])
    }
    return deco.map(tr.changes)
  },
  provide: (f) => EditorView.decorations.from(f),
})

const theme = EditorView.theme(
  {
    '&': { color: 'var(--leinwand)', backgroundColor: 'var(--nacht)', fontSize: '0.86rem', height: '100%' },
    '&.cm-focused': { outline: 'none' },
    '.cm-scroller': { fontFamily: "ui-monospace, 'Cascadia Code', 'JetBrains Mono', Consolas, monospace", lineHeight: '1.6' },
    '.cm-content': { caretColor: 'var(--lampe)', padding: '10px 0' },
    '.cm-cursor, .cm-dropCursor': { borderLeftColor: 'var(--lampe)', borderLeftWidth: '2px' },
    '&.cm-focused > .cm-scroller > .cm-selectionLayer .cm-selectionBackground, .cm-selectionBackground, .cm-content ::selection': {
      backgroundColor: 'rgb(var(--lampe-rgb) / 0.24)',
    },
    '.cm-activeLine': { backgroundColor: 'rgb(255 255 255 / 0.03)' },
    '.cm-gutters': { backgroundColor: 'transparent', color: 'var(--dunst)', border: 'none', paddingLeft: '4px' },
    '.cm-activeLineGutter': { backgroundColor: 'transparent', color: 'var(--staub)' },
    '.cm-lineNumbers .cm-gutterElement': { minWidth: '2.6ch', padding: '0 10px 0 6px' },
    '.cm-matchingBracket': { backgroundColor: 'rgb(var(--lampe-rgb) / 0.18)', outline: 'none' },
    '.cm-error-line': { backgroundColor: 'rgb(255 122 107 / 0.16)', boxShadow: 'inset 2px 0 0 var(--rot)' },
  },
  { dark: true },
)

const colors = HighlightStyle.define([
  { tag: [tags.keyword, tags.operatorKeyword, tags.controlKeyword, tags.definitionKeyword, tags.moduleKeyword], color: 'var(--lampe)' },
  { tag: [tags.string, tags.special(tags.string), tags.regexp], color: 'var(--gruen)' },
  { tag: [tags.number, tags.bool, tags.null, tags.atom], color: 'var(--kuehl)' },
  { tag: [tags.comment, tags.lineComment, tags.blockComment], color: 'var(--dunst)', fontStyle: 'italic' },
  { tag: [tags.propertyName, tags.definition(tags.propertyName)], color: 'var(--lampe-hell)' },
  { tag: [tags.className, tags.typeName], color: 'var(--leinwand)', fontWeight: '600' },
  { tag: [tags.function(tags.variableName), tags.function(tags.propertyName)], color: 'var(--leinwand)' },
  { tag: [tags.punctuation, tags.bracket, tags.operator], color: 'var(--staub)' },
  { tag: tags.invalid, color: 'var(--rot)' },
])

export default function CodeEditor({
  value,
  onChange,
  lang,
  errorLine,
  label,
}: {
  value: string
  onChange: (v: string) => void
  lang: 'js' | 'json'
  errorLine: number | null
  label: string
}) {
  const host = useRef<HTMLDivElement>(null)
  const view = useRef<EditorView | null>(null)
  const change = useRef(onChange)
  change.current = onChange

  useEffect(() => {
    const v = new EditorView({
      parent: host.current!,
      state: EditorState.create({
        doc: value,
        extensions: [
          lineNumbers(),
          highlightActiveLineGutter(),
          history(),
          drawSelection(),
          indentOnInput(),
          bracketMatching(),
          highlightActiveLine(),
          keymap.of([indentWithTab, ...defaultKeymap, ...historyKeymap]),
          lang === 'js' ? javascript() : json(),
          syntaxHighlighting(colors),
          theme,
          errorField,
          EditorState.tabSize.of(2),
          EditorView.contentAttributes.of({ 'aria-label': label, spellcheck: 'false', autocapitalize: 'off', autocorrect: 'off' }),
          EditorView.updateListener.of((u) => {
            if (u.docChanged) change.current(u.state.doc.toString())
          }),
        ],
      }),
    })
    view.current = v
    return () => {
      v.destroy()
      view.current = null
    }
    // the editor is built once per language; value changes from outside are synced below
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [lang, label])

  // "load template" and restored drafts replace the text from outside
  useEffect(() => {
    const v = view.current
    if (v && v.state.doc.toString() !== value) v.dispatch({ changes: { from: 0, to: v.state.doc.length, insert: value } })
  }, [value])

  useEffect(() => {
    const v = view.current
    if (!v) return
    const valid = errorLine != null && errorLine >= 1 && errorLine <= v.state.doc.lines
    v.dispatch({
      effects: [setError.of(errorLine), ...(valid ? [EditorView.scrollIntoView(v.state.doc.line(errorLine).from, { y: 'center' })] : [])],
    })
  }, [errorLine])

  return <div className="bld-editor" ref={host} />
}
