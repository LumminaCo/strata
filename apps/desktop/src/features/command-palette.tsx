import { CornerDownLeft, Copy, FileCode2, Pin, Search, type LucideIcon } from "lucide-react";
import { useEffect, useId, useMemo, useRef, useState, type ReactNode } from "react";

import { DatabaseIcon } from "@/components/database-icon";
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog";
import { buildSelectQuery, isRelationObject, objectIcon } from "@/features/catalog-context-menu";
import type { CatalogEntry } from "@/features/catalog-explorer";
import type { SavedQueryItem } from "@/ipc/bindings/protocol";
import { dispatch } from "@/ipc/client";

const MAX_OBJECTS = 24;
const MAX_PER_GROUP = 6;

export interface PaletteTab {
  id: string;
  label: string;
  detail: string;
}

export interface PaletteCommand {
  id: string;
  label: string;
  icon: LucideIcon;
  shortcut?: string;
  keywords?: string;
  disabled?: boolean;
  run: () => void;
}

interface PaletteItem {
  id: string;
  group: string;
  label: string;
  icon: LucideIcon;
  detail?: ReactNode;
  run: () => void;
  pin?: () => void;
}

/** Lower is better, and negative means no match. */
export function fuzzyScore(value: string, query: string): number {
  const haystack = value.toLocaleLowerCase();
  const needle = query.trim().toLocaleLowerCase();
  const substring = haystack.indexOf(needle);
  if (substring >= 0) return substring;
  let end = 0;
  for (const char of needle) {
    end = haystack.indexOf(char, end) + 1;
    if (!end) return -1;
  }
  return haystack.length + end;
}

/** Best matches first. Objects match on schema, name and connection. */
export function matchEntries(entries: readonly CatalogEntry[], query: string): CatalogEntry[] {
  return entries
    .map((entry) => {
      const { schema, name } = entry.object;
      const needle = query.trim().toLowerCase();
      // A hit on the object's own name outranks one on its schema or connection.
      const named = needle ? name.toLowerCase().indexOf(needle) : -1;
      if (named >= 0) return { entry, score: named };
      const broad = fuzzyScore(`${schema}.${name}`, query);
      if (broad >= 0) return { entry, score: 1_000 + broad };
      // "ventas film" narrows by connection. Letters scattered across both names do not.
      return {
        entry,
        score: contains(query, schema, name, entry.connection.name) ? 10_000 : -1,
      };
    })
    .filter(({ score }) => score >= 0)
    .sort((a, b) => a.score - b.score || a.entry.object.name.length - b.entry.object.name.length)
    .slice(0, MAX_OBJECTS)
    .map(({ entry }) => entry);
}

function contains(query: string, ...fields: Array<string | undefined>) {
  const haystack = fields.filter(Boolean).join(" ").toLowerCase();
  return query
    .trim()
    .toLowerCase()
    .split(/\s+/)
    .every((token) => haystack.includes(token));
}

function Match({ text, query }: { text: string; query: string }) {
  const needle = query.trim();
  const at = needle ? text.toLowerCase().indexOf(needle.toLowerCase()) : -1;
  if (at < 0) return text;
  return (
    <>
      {text.slice(0, at)}
      <mark>{text.slice(at, at + needle.length)}</mark>
      {text.slice(at + needle.length)}
    </>
  );
}

export function CommandPalette({
  entries,
  tabs,
  commands,
  canPin,
  canInsert,
  onClose,
  onOpenObject,
  onPinObject,
  onOpenTab,
  onOpenQuery,
  onGenerateSelect,
  onCopyDdl,
  onInsertName,
}: {
  entries: CatalogEntry[];
  tabs: PaletteTab[];
  commands: PaletteCommand[];
  canPin: boolean;
  canInsert: boolean;
  onClose: () => void;
  onOpenObject: (entry: CatalogEntry) => void;
  onPinObject: (entry: CatalogEntry) => void;
  onOpenTab: (id: string) => void;
  onOpenQuery: (query: SavedQueryItem) => void;
  onGenerateSelect: (entry: CatalogEntry, sql: string) => void;
  onCopyDdl: (entry: CatalogEntry) => void;
  onInsertName: (entry: CatalogEntry) => void;
}) {
  const [query, setQuery] = useState("");
  const [active, setActive] = useState(0);
  const [pinned, setPinned] = useState<SavedQueryItem[]>([]);
  const list = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const listId = useId();

  useEffect(() => {
    let current = true;
    void dispatch("saved_query_list", {}).then(
      (items) => {
        if (current) setPinned(items);
      },
      () => {},
    );
    return () => {
      current = false;
    };
  }, []);

  const objects = useMemo(() => matchEntries(entries, query), [entries, query]);
  const searching = query.trim().length > 0;
  const items: PaletteItem[] = [];
  for (const entry of objects) {
    items.push({
      id: `object:${JSON.stringify([entry.connection.id, entry.database, entry.object.schema, entry.object.oid, entry.object.name])}`,
      group: "Tables and views",
      label: `${entry.object.schema}.${entry.object.name}`,
      icon: objectIcon(entry.object.kind),
      detail: (
        <>
          <DatabaseIcon kind={entry.connection.kind} />
          {entry.connection.name} / {entry.database}
        </>
      ),
      run: () => onOpenObject(entry),
      pin: canPin ? () => onPinObject(entry) : undefined,
    });
  }
  for (const tab of tabs
    .filter((tab) => contains(query, tab.label, tab.detail))
    .slice(0, MAX_PER_GROUP))
    items.push({
      id: `tab:${tab.id}`,
      group: "Open tabs",
      label: tab.label,
      icon: FileCode2,
      detail: tab.detail,
      run: () => onOpenTab(tab.id),
    });
  for (const item of pinned.filter((item) => contains(query, item.title)).slice(0, MAX_PER_GROUP))
    items.push({
      id: `pinned:${item.id}`,
      group: "Pinned queries",
      label: item.title,
      icon: Pin,
      run: () => onOpenQuery(item),
    });
  const target = searching ? objects[0] : undefined;
  if (target) {
    const group = `Actions for ${target.object.schema}.${target.object.name}`;
    if (isRelationObject(target.object.kind))
      items.push({
        id: "action:select",
        group,
        label: "Generate SELECT",
        icon: FileCode2,
        run: () => onGenerateSelect(target, buildSelectQuery(target)),
      });
    items.push({
      id: "action:ddl",
      group,
      label: "Copy DDL",
      icon: Copy,
      run: () => onCopyDdl(target),
    });
    if (canInsert)
      items.push({
        id: "action:insert",
        group,
        label: "Insert name in editor",
        icon: CornerDownLeft,
        run: () => onInsertName(target),
      });
  }
  for (const command of commands)
    if (!command.disabled && contains(query, command.label, command.keywords))
      items.push({
        id: `command:${command.id}`,
        group: "Commands",
        label: command.label,
        icon: command.icon,
        detail: command.shortcut,
        run: command.run,
      });

  const current = Math.min(active, Math.max(0, items.length - 1));
  useEffect(() => {
    list.current?.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: "nearest" });
  }, [current, query]);

  function choose(item: PaletteItem | undefined, pin: boolean) {
    const action = pin ? item?.pin : item?.run;
    if (!action) return;
    onClose();
    action();
  }

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DialogContent className="palette" showCloseButton={false} initialFocus={input}>
        <DialogTitle className="sr-only">Search or run a command</DialogTitle>
        <div className="palette-query">
          <Search aria-hidden="true" />
          <input
            ref={input}
            role="combobox"
            aria-label="Search or run a command"
            aria-expanded="true"
            aria-controls={listId}
            aria-activedescendant={items.length ? `${listId}-${current}` : undefined}
            spellCheck={false}
            autoComplete="off"
            placeholder="Search tables, tabs and commands"
            value={query}
            onChange={(event) => {
              setQuery(event.target.value);
              setActive(0);
            }}
            onKeyDown={(event) => {
              if (event.key === "ArrowDown" || event.key === "ArrowUp") {
                event.preventDefault();
                const step = event.key === "ArrowDown" ? 1 : -1;
                if (items.length) setActive((current + step + items.length) % items.length);
              } else if (event.key === "Enter" && !event.nativeEvent.isComposing) {
                event.preventDefault();
                choose(items[current], event.shiftKey);
              }
            }}
          />
        </div>
        <div ref={list} id={listId} className="palette-list" role="listbox" aria-label="Results">
          {!items.length && (
            <p className="palette-empty">
              Nothing matches. Tables appear here once their schema has been expanded in the
              explorer.
            </p>
          )}
          {items.map((item, index) => {
            const Icon = item.icon;
            return (
              <div key={item.id} role="presentation">
                {items[index - 1]?.group !== item.group && (
                  <div className="palette-group" role="presentation">
                    {item.group}
                  </div>
                )}
                <div
                  id={`${listId}-${index}`}
                  role="option"
                  aria-selected={index === current}
                  className="palette-item"
                  onPointerMove={() => {
                    if (index !== current) setActive(index);
                  }}
                  onClick={(event) => choose(item, event.shiftKey)}
                >
                  <Icon aria-hidden="true" />
                  <span>
                    <Match text={item.label} query={query} />
                  </span>
                  {item.detail && <small>{item.detail}</small>}
                </div>
              </div>
            );
          })}
        </div>
        <footer className="palette-footer">
          <span>
            <b>Enter</b> open
          </span>
          {canPin && (
            <span>
              <b>Shift Enter</b> pin below the editor
            </span>
          )}
          <span>
            <b>Esc</b> close
          </span>
        </footer>
      </DialogContent>
    </Dialog>
  );
}
