import { autocompletion } from "@codemirror/autocomplete";
import { history } from "@codemirror/commands";
import { MSSQL, PLSQL, PostgreSQL, sql, type SQLNamespace } from "@codemirror/lang-sql";
import { bracketMatching, foldGutter, syntaxTree } from "@codemirror/language";
import { setDiagnostics } from "@codemirror/lint";
import {
  Compartment,
  EditorState,
  RangeSet,
  StateEffect,
  StateField,
  type Text,
} from "@codemirror/state";
import {
  Decoration,
  EditorView,
  GutterMarker,
  drawSelection,
  gutterLineClass,
  highlightActiveLine,
  highlightActiveLineGutter,
  lineNumbers,
  tooltips,
  type DecorationSet,
} from "@codemirror/view";
import { useEffect, useImperativeHandle, useLayoutEffect, useRef, type Ref } from "react";

import { editorKeys } from "@/features/keymap";
import { sqlRegionFolding } from "@/features/sql-region-folding";
import type { Connection, ErrorDto, Target } from "@/ipc/bindings/protocol";
import { dispatch } from "@/ipc/client";
import { editorTheme } from "@/theme/codemirror";

const listener = new Compartment();
const language = new Compartment();
const themeMode = new Compartment();
const dialects = { postgres: PostgreSQL, sqlserver: MSSQL, oracle: PLSQL };
const setNavigation = StateEffect.define<[number, number] | undefined>();
const navigationMarks = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update(marks, transaction) {
    for (const effect of transaction.effects) {
      if (effect.is(setNavigation)) {
        return effect.value
          ? Decoration.set(Decoration.mark({ class: "cm-navigation" }).range(...effect.value))
          : Decoration.none;
      }
    }
    return transaction.docChanged ? Decoration.none : marks;
  },
  provide: (field) => EditorView.decorations.from(field),
});
export const setStatement = StateEffect.define<[number, number] | undefined>();

interface StatementMarks {
  range?: [number, number];
  decorations: DecorationSet;
  gutter: RangeSet<GutterMarker>;
}

const noStatement = { decorations: Decoration.none, gutter: RangeSet.empty };
const statementLine = Decoration.line({ class: "cm-statement" });
const statementGutter = new (class extends GutterMarker {
  override elementClass = "cm-statement";
})();

/** Marks whole lines, so the bracket in the gutter and the tint span the same block. */
function markStatement(range: [number, number] | undefined, doc: Text) {
  if (!range) return noStatement;
  const [from, to] = range;
  if (from < 0 || from >= to || to > doc.length) return noStatement;
  const lines: number[] = [];
  const last = doc.lineAt(to).number;
  for (let line = doc.lineAt(from).number; line <= last; line++) lines.push(doc.line(line).from);
  return {
    decorations: Decoration.set(lines.map((line) => statementLine.range(line))),
    gutter: RangeSet.of(lines.map((line) => statementGutter.range(line))),
  };
}

export const statementMarks = StateField.define<StatementMarks>({
  create: () => noStatement,
  update(value, transaction) {
    let range = transaction.docChanged ? undefined : value.range;
    for (const effect of transaction.effects) {
      if (effect.is(setStatement)) {
        range = effect.value;
      }
    }
    const hasSelection = transaction.state.selection.ranges.some((selection) => !selection.empty);
    if (!range || hasSelection) {
      return value.range === range && value.decorations === Decoration.none
        ? value
        : { range, ...noStatement };
    }
    if (value.range === range && value.decorations !== Decoration.none) {
      return value;
    }
    return { range, ...markStatement(range, transaction.state.doc) };
  },
  provide: (field) => [
    EditorView.decorations.from(field, (value) => value.decorations),
    gutterLineClass.from(field, (value) => value.gutter),
  ],
});

export function navigationClickFull(
  event: Pick<MouseEvent, "button" | "altKey" | "ctrlKey" | "metaKey" | "shiftKey">,
): boolean | null {
  if (event.button !== 0 || event.altKey || !(event.ctrlKey || event.metaKey)) return null;
  return !event.shiftKey;
}

export interface EditorHandle {
  target: () => Target;
  text: () => string;
  goTo: (offset: number) => void;
  focus: () => void;
  insert: (value: string) => void;
  replace: (value: string, range?: [number, number]) => void;
}

export interface EditorDiagnostic {
  error: ErrorDto;
  span: [number, number];
  text: string;
}

/** Where in the document an error points. Drivers report a position or a line in the statement. */
export function diagnosticOffset({ error, span: [start, end], text }: EditorDiagnostic): number {
  const offset =
    error.position ??
    (error.line && error.line > 1
      ? text
          .slice(start, end)
          .split("\n")
          .slice(0, error.line - 1)
          .join("\n").length + 1
      : 0);
  return Math.min(end, start + offset);
}

interface SqlEditorProps {
  ref?: Ref<EditorHandle>;
  text: string;
  dark?: boolean;
  diagnostic?: EditorDiagnostic;
  schema?: SQLNamespace;
  defaultSchema?: string;
  kind?: Connection["kind"];
  onNavigate?: (offset: number, full: boolean) => void;
  onChange: (text: string) => void;
  savedState: { current: EditorState | null };
}

export function SqlEditor({
  ref,
  text,
  dark = false,
  diagnostic,
  schema,
  defaultSchema,
  kind = "postgres",
  onNavigate,
  onChange,
  savedState,
}: SqlEditorProps) {
  const host = useRef<HTMLDivElement>(null);
  const view = useRef<EditorView | null>(null);
  const latest = useRef({ text, dark, schema, defaultSchema, onChange, onNavigate, kind });
  useLayoutEffect(() => {
    latest.current = { text, dark, schema, defaultSchema, onChange, onNavigate, kind };
  }, [text, dark, schema, defaultSchema, onChange, onNavigate, kind]);

  useImperativeHandle(
    ref,
    () => ({
      target() {
        const selection = view.current?.state.selection.main;
        if (!selection || selection.empty) return { cursor: selection?.head ?? 0 };
        return { selection: [selection.from, selection.to] };
      },
      focus: () => view.current?.focus(),
      goTo(offset) {
        const editor = view.current;
        if (!editor) return;
        const anchor = Math.max(0, Math.min(offset, editor.state.doc.length));
        editor.dispatch({
          selection: { anchor },
          effects: EditorView.scrollIntoView(anchor, { y: "center" }),
        });
        editor.focus();
      },
      insert(value) {
        const editor = view.current;
        if (!editor) return;
        editor.dispatch(editor.state.replaceSelection(value));
        editor.focus();
      },
      replace(value, range) {
        const editor = view.current;
        if (editor)
          editor.dispatch({
            changes: {
              from: range?.[0] ?? 0,
              to: range?.[1] ?? editor.state.doc.length,
              insert: value,
            },
          });
      },
      text: () => view.current?.state.doc.toString() ?? latest.current.text,
    }),
    [],
  );

  useLayoutEffect(() => {
    if (!host.current) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let revision = 0;
    const highlight = () => {
      clearTimeout(timer);
      const currentRevision = ++revision;
      if (view.current?.state.selection.ranges.some((selection) => !selection.empty)) return;
      timer = setTimeout(() => {
        const editor = view.current;
        if (!editor || editor.state.selection.ranges.some((selection) => !selection.empty)) return;
        void dispatch("plan_query", {
          text: editor.state.doc.toString(),
          target: { cursor: editor.state.selection.main.head },
          mode: "statement",
          production: false,
          kind: latest.current.kind,
        })
          .then((plan) => {
            if (currentRevision === revision && editor === view.current) {
              editor.dispatch({ effects: setStatement.of(plan.statements[0]) });
            }
          })
          .catch(() => {});
      }, 150);
    };
    let hovered: [number, number] | undefined;
    let point: [number, number] | undefined;
    function mark(editor: EditorView, modifier: boolean) {
      const offset = modifier && point ? editor.posAtCoords({ x: point[0], y: point[1] }) : null;
      let range: [number, number] | undefined;
      if (offset !== null) {
        const identifier = syntaxTree(editor.state).resolveInner(offset, 1);
        if (identifier.name.endsWith("Identifier")) range = [identifier.from, identifier.to];
      }
      if (range?.[0] === hovered?.[0] && range?.[1] === hovered?.[1]) return;
      hovered = range;
      editor.dispatch({ effects: setNavigation.of(range) });
    }
    const updates = [
      EditorView.updateListener.of((update) => {
        if (update.docChanged) latest.current.onChange(update.state.doc.toString());
        if (update.docChanged || update.selectionSet) highlight();
      }),
      EditorView.domEventHandlers({
        mousemove(event, editor) {
          point = [event.clientX, event.clientY];
          mark(editor, event.ctrlKey || event.metaKey);
        },
        mouseleave(_event, editor) {
          point = undefined;
          mark(editor, false);
        },
        keydown(event, editor) {
          if (event.key === "Control" || event.key === "Meta") mark(editor, true);
        },
        keyup(event, editor) {
          if (event.key === "Control" || event.key === "Meta") mark(editor, false);
        },
        mousedown(event, editor) {
          const full = navigationClickFull(event);
          if (full === null) return false;
          const offset = editor.posAtCoords({ x: event.clientX, y: event.clientY });
          if (offset === null) return false;
          event.preventDefault();
          latest.current.onNavigate?.(offset, full);
          return true;
        },
      }),
    ];
    const initialLanguage = sql({
      dialect: dialects[latest.current.kind],
      schema: latest.current.schema,
      defaultSchema: latest.current.defaultSchema,
    });
    const initialThemeMode = EditorView.darkTheme.of(latest.current.dark);
    const state =
      savedState.current?.update({
        effects: [
          listener.reconfigure(updates),
          language.reconfigure(initialLanguage),
          themeMode.reconfigure(initialThemeMode),
        ],
      }).state ??
      EditorState.create({
        doc: latest.current.text,
        extensions: [
          language.of(initialLanguage),
          autocompletion(),
          // Portal tooltips to body so overflow-clipped split panes and WebKit
          // container-query fallback never clip them behind the results panel.
          tooltips({ parent: host.current.ownerDocument.body }),
          history(),
          lineNumbers(),
          foldGutter(),
          sqlRegionFolding,
          bracketMatching(),
          highlightActiveLine(),
          highlightActiveLineGutter(),
          drawSelection(),
          editorKeys,
          EditorState.allowMultipleSelections.of(true),
          EditorView.clickAddsSelectionRange.of((event) => event.altKey),
          EditorView.contentAttributes.of({ "aria-label": "SQL editor", spellcheck: "false" }),
          statementMarks,
          navigationMarks,
          themeMode.of(initialThemeMode),
          editorTheme,
          listener.of(updates),
        ],
      });
    const editor = new EditorView({ state, parent: host.current });
    view.current = editor;
    highlight();
    return () => {
      clearTimeout(timer);
      revision++;
      savedState.current = editor.state;
      editor.destroy();
      view.current = null;
    };
  }, [savedState]);

  useLayoutEffect(() => {
    view.current?.dispatch({
      effects: language.reconfigure(sql({ dialect: dialects[kind], schema, defaultSchema })),
    });
  }, [schema, defaultSchema, kind]);

  useLayoutEffect(() => {
    view.current?.dispatch({
      effects: themeMode.reconfigure(EditorView.darkTheme.of(dark)),
    });
  }, [dark]);

  useEffect(() => {
    const editor = view.current;
    if (!editor) return;
    if (!diagnostic || diagnostic.text !== editor.state.doc.toString()) {
      editor.dispatch(setDiagnostics(editor.state, []));
      return;
    }
    const { error } = diagnostic;
    const [, end] = diagnostic.span;
    const from = diagnosticOffset(diagnostic);
    editor.dispatch(
      setDiagnostics(editor.state, [
        { from, to: Math.min(end, from + 1), severity: "error", message: error.message },
      ]),
    );
  }, [diagnostic]);

  return <div ref={host} className="sql-editor" />;
}
