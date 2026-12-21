import { HighlightStyle, syntaxHighlighting } from "@codemirror/language";
import { tags } from "@lezer/highlight";
import { EditorView } from "@codemirror/view";

export const editorThemeSpec = {
  "&": { height: "100%", color: "var(--foreground)", background: "var(--background)" },
  "&.cm-focused": { outline: "none" },
  ".cm-scroller": {
    fontFamily: "var(--editor-font)",
    fontSize: "var(--editor-font-size, var(--font-size-ui))",
    fontVariantLigatures: "none",
    lineHeight: "var(--leading-editor)",
  },
  ".cm-content": { paddingBlock: "10px", caretColor: "var(--editor-caret)" },
  ".cm-cursor, .cm-dropCursor": {
    borderLeft: "2px solid var(--editor-caret)",
    marginLeft: "-1px",
  },
  ".cm-line": { paddingInline: "10px" },
  ".cm-gutters": {
    background: "var(--background)",
    color: "color-mix(in srgb, var(--muted-foreground) 80%, transparent)",
    border: "0",
  },
  ".cm-lineNumbers .cm-gutterElement": { paddingInline: "12px 6px", fontSize: "0.9em" },
  ".cm-activeLine": { backgroundColor: "var(--editor-active-line)" },
  ".cm-activeLineGutter": {
    backgroundColor: "var(--editor-active-line)",
    color: "var(--foreground)",
    fontWeight: "600",
  },
  ".cm-statement": { backgroundColor: "var(--editor-statement)" },
  // The bracket beside the statement that Run will execute.
  ".cm-lineNumbers .cm-statement": {
    boxShadow: "inset 3px 0 var(--editor-statement-edge)",
  },
  "& .cm-selectionBackground": {
    backgroundColor: "var(--editor-selection-inactive)",
  },
  "&.cm-focused > .cm-scroller > .cm-selectionLayer .cm-selectionBackground": {
    backgroundColor: "var(--editor-selection)",
  },
  ".cm-content ::selection": {
    backgroundColor: "var(--editor-selection)",
  },
  ".cm-panels": {
    background: "var(--surface)",
    color: "var(--foreground)",
    borderColor: "var(--border)",
  },
  ".cm-panel input, .cm-panel button": {
    color: "var(--foreground)",
    background: "var(--background)",
    borderColor: "var(--border)",
  },
  ".cm-diagnostic-error": { borderColor: "var(--marker)" },
  ".cm-lintRange-error": {
    backgroundImage: "none",
    textDecoration: "underline wavy var(--marker) 1.5px",
    textUnderlineOffset: "4px",
  },
  "&.cm-editor .cm-tooltip": {
    backgroundColor: "var(--float)",
    color: "var(--popover-foreground)",
    border: "1px solid var(--float-line)",
  },
  "&.cm-editor .cm-tooltip-section:not(:first-child)": {
    borderTop: "1px solid var(--border)",
  },
  "&.cm-editor .cm-tooltip .cm-tooltip-arrow:before": {
    borderTopColor: "var(--float-line)",
    borderBottomColor: "var(--float-line)",
  },
  "&.cm-editor .cm-tooltip .cm-tooltip-arrow:after": {
    borderTopColor: "var(--float)",
    borderBottomColor: "var(--float)",
  },
  "&.cm-editor .cm-tooltip.cm-tooltip-autocomplete > ul": {
    fontFamily: "var(--editor-font)",
    fontSize: "var(--font-size-label)",
    padding: "4px 0",
    maxHeight: "14em",
  },
  "&.cm-editor .cm-tooltip.cm-tooltip-autocomplete > ul > li": {
    padding: "4px 10px",
    color: "var(--popover-foreground)",
    lineHeight: "1.45",
  },
  "&.cm-editor .cm-tooltip.cm-tooltip-autocomplete > ul > li[aria-selected]": {
    background: "var(--accent)",
    color: "var(--accent-foreground)",
  },
  "&.cm-editor .cm-tooltip.cm-tooltip-autocomplete-disabled > ul > li[aria-selected]": {
    background: "var(--muted)",
    color: "var(--muted-foreground)",
  },
  "&.cm-editor .cm-tooltip.cm-tooltip-autocomplete > ul > completion-section": {
    color: "var(--muted-foreground)",
    borderBottom: "1px solid var(--border)",
    padding: "3px 8px",
  },
  "&.cm-editor .cm-completionMatchedText": {
    textDecoration: "none",
    fontWeight: "700",
    backgroundColor: "var(--highlight)",
  },
  "&.cm-editor .cm-tooltip.cm-tooltip-autocomplete > ul > li[aria-selected] .cm-completionMatchedText":
    {
      color: "var(--accent-foreground)",
    },
  "&.cm-editor .cm-completionDetail": {
    color: "var(--muted-foreground)",
    fontStyle: "normal",
    marginLeft: "0.75em",
  },
  "&.cm-editor .cm-completionIcon": {
    color: "var(--muted-foreground)",
    opacity: "0.85",
  },
  "&.cm-editor .cm-tooltip.cm-tooltip-autocomplete > ul > li[aria-selected] .cm-completionDetail, &.cm-editor .cm-tooltip.cm-tooltip-autocomplete > ul > li[aria-selected] .cm-completionIcon":
    {
      color: "var(--accent-foreground)",
      opacity: "0.85",
    },
  "&.cm-editor .cm-tooltip.cm-completionInfo": {
    backgroundColor: "var(--float)",
    color: "var(--popover-foreground)",
    border: "1px solid var(--float-line)",
  },
} as const;

export const editorTheme = [
  EditorView.theme(editorThemeSpec),
  syntaxHighlighting(
    HighlightStyle.define([
      {
        tag: [tags.keyword, tags.operatorKeyword, tags.typeName],
        color: "var(--syntax-keyword)",
        fontWeight: "700",
      },
      { tag: tags.string, color: "var(--syntax-string)" },
      { tag: [tags.number, tags.bool, tags.null], color: "var(--syntax-number)" },
      { tag: tags.comment, color: "var(--syntax-comment)", fontStyle: "italic" },
      { tag: tags.name, color: "var(--syntax-identifier)" },
      { tag: tags.function(tags.variableName), color: "var(--syntax-function)" },
    ]),
  ),
];
