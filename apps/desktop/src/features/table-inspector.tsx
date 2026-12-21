import { ArrowLeft, ArrowRight, ArrowUpRight, Check, Copy } from "lucide-react";
import { useEffect, useRef, useState } from "react";

import { DatabaseIcon } from "@/components/database-icon";
import { SqlText } from "@/components/sql-text";
import { Button } from "@/components/ui/button";
import type {
  CatalogScope,
  Cell,
  Connection,
  ForeignKeyRef,
  ObjectDetails,
  ObjectKind,
  ObjectReference,
} from "@/ipc/bindings/protocol";
import { dispatch, errorMessage } from "@/ipc/client";

import { buildSelectQuery, isRelationObject } from "./catalog-context-menu";
import type { CatalogEntry } from "./catalog-explorer";
import { EnvironmentNote } from "./query-bar";
import { QueryCacheBadge } from "./query-cache-badge";
import { TableData } from "./table-data";
import { TableStructure } from "./table-structure";

export type InspectionSection = "Data" | "Structure" | "DDL";

export interface Inspection extends CatalogEntry {
  column?: string;
  section?: InspectionSection;
  /** Initial WHERE expression for the Data section, set when following a foreign key. */
  filter?: string;
  requestId?: number;
}

const sections: InspectionSection[] = ["Data", "Structure", "DDL"];

const kindLabels: Record<ObjectKind, string> = {
  table: "Table",
  view: "View",
  materialized_view: "Materialized view",
  foreign_table: "Foreign table",
  function: "Function",
  procedure: "Procedure",
  sequence: "Sequence",
  synonym: "Synonym",
};

export function resolveInspectionSection(subject: Inspection): InspectionSection {
  // Only relations have rows and columns. Everything else is its definition.
  if (!isRelationObject(subject.object.kind)) return "DDL";
  return subject.section ?? (subject.column ? "Structure" : "Data");
}

export function shouldDeferObjectDetails(subject: Inspection, section: InspectionSection): boolean {
  // Oracle exposes no table size estimate in the header, so avoid holding an
  // extra metadata session or queuing 7 catalog queries while loading Data.
  return (
    section === "Data" &&
    isRelationObject(subject.object.kind) &&
    subject.connection.kind === "oracle"
  );
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} bytes`;
  const units = ["kB", "MB", "GB", "TB"];
  let value = bytes / 1024;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit++;
  }
  return `${value.toLocaleString("en-US", { maximumFractionDigits: value < 10 ? 1 : 0 })} ${units[unit]}`;
}

export function resolveNavigationTarget(kind: ObjectKind, full: boolean): "tab" | "pinned" {
  if (full || kind === "function" || kind === "procedure") return "tab";
  return "pinned";
}

interface Props {
  subject: Inspection;
  theme: string;
  full?: boolean;
  credentials: (entry: CatalogEntry) => Promise<CatalogScope>;
  promote?: (entry: Inspection) => void;
  onCopyDdl?: (entry: CatalogEntry) => void;
  onNewQuery?: (entry: CatalogEntry, sql: string) => void;
  onValue: (name: string, value: Cell, kind?: string) => void;
  onFollowForeignKey?: (options: {
    entry: CatalogEntry;
    target: ForeignKeyRef;
    value: Cell;
    columnKind?: string;
  }) => void;
}

export function TableInspector({
  subject,
  theme,
  full,
  credentials,
  promote,
  onCopyDdl,
  onNewQuery,
  onValue,
  onFollowForeignKey,
}: Props) {
  const [path, setPath] = useState({ items: [subject], index: 0 });
  const current = path.items[path.index] ?? subject;
  const table = isRelationObject(current.object.kind);
  const [section, setSection] = useState<InspectionSection>(() =>
    resolveInspectionSection(subject),
  );
  const appliedRequest = useRef(subject.requestId);
  const [details, setDetails] = useState<ObjectDetails>();
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const latestLoad = useRef(0);
  const detailsFor = useRef<Inspection | undefined>(undefined);
  const controls = useRef(credentials);
  controls.current = credentials;

  useEffect(() => {
    if (subject.requestId === appliedRequest.current) return;
    appliedRequest.current = subject.requestId;
    setPath({ items: [subject], index: 0 });
    setSection(resolveInspectionSection(subject));
  }, [subject]);

  useEffect(() => {
    detailsFor.current = undefined;
    setDetails(undefined);
    setError("");
    return () => {
      latestLoad.current++;
    };
  }, [current]);

  useEffect(() => {
    if (shouldDeferObjectDetails(current, section)) return;
    if (detailsFor.current === current) return;
    void loadDetails(current, false);
  }, [current, section]);

  async function loadDetails(entry: Inspection, refresh: boolean) {
    const load = ++latestLoad.current;
    detailsFor.current = entry;
    setLoading(true);
    setError("");
    try {
      const scope = await controls.current(entry);
      const value = await dispatch("object_details", { scope, object: entry.object, refresh });
      if (load === latestLoad.current) setDetails(value);
    } catch (error) {
      if (load !== latestLoad.current) return;
      detailsFor.current = undefined;
      setError(errorMessage(error));
    } finally {
      if (load === latestLoad.current) setLoading(false);
    }
  }

  function move(amount: number) {
    setPath((path) => ({
      ...path,
      index: Math.max(0, Math.min(path.items.length - 1, path.index + amount)),
    }));
  }

  async function follow(reference: ObjectReference) {
    try {
      const scope = await controls.current(current);
      const object = await dispatch("resolve_object", { scope, reference });
      if (!object) throw new Error(`Could not find ${reference.schema}.${reference.name}.`);
      setPath((path) => ({
        items: [
          ...path.items.slice(0, path.index + 1),
          { ...current, object, column: undefined, filter: undefined },
        ],
        index: path.index + 1,
      }));
    } catch (error) {
      setError(errorMessage(error));
    }
  }

  const name = `${current.object.schema}.${current.object.name}`;
  const info = details?.detail;
  const content = (() => {
    if (section === "Data" && table)
      return (
        <TableData
          key={`${current.database}:${current.object.oid}:${current.requestId}`}
          entry={current}
          initialFilter={current.filter}
          theme={theme}
          credentials={() => controls.current(current)}
          onValue={onValue}
          onFollowForeignKey={onFollowForeignKey}
        />
      );
    if (error)
      return (
        <p className="table-error" role="alert">
          {error}
        </p>
      );
    if (!details) return <div className="results-empty">Loading object details…</div>;
    if (section === "Structure" && info)
      return (
        <TableStructure
          object={current.object}
          detail={info}
          column={current.column}
          onFollow={(reference) => void follow(reference)}
        />
      );
    return (
      <ObjectDdlView
        ddl={details.ddl}
        kind={current.connection.kind}
        // A whole tab already has the button in its bar.
        copyable={!full}
        onError={setError}
      />
    );
  })();
  const history = (
    <>
      <Button
        size="icon-sm"
        variant="ghost"
        aria-label="Previous table"
        title="Back (Alt+Left)"
        disabled={path.index === 0}
        onClick={() => move(-1)}
      >
        <ArrowLeft />
      </Button>
      <Button
        size="icon-sm"
        variant="ghost"
        aria-label="Next table"
        title="Forward (Alt+Right)"
        disabled={path.index + 1 >= path.items.length}
        onClick={() => move(1)}
      >
        <ArrowRight />
      </Button>
    </>
  );
  const tabs = (
    <div className="underline-tabs" role="tablist" aria-label="Table sections">
      {(table ? sections : (["DDL"] as const)).map((item) => (
        <button
          key={item}
          type="button"
          role="tab"
          aria-selected={section === item}
          onClick={() => setSection(item)}
        >
          {item}
        </button>
      ))}
    </div>
  );

  return (
    <div
      className="table-inspector"
      data-full={!!full}
      onKeyDown={(event) => {
        if (event.altKey && (event.key === "ArrowLeft" || event.key === "ArrowRight")) {
          event.stopPropagation();
          event.preventDefault();
          move(event.key === "ArrowLeft" ? -1 : 1);
        }
      }}
    >
      {full ? (
        <>
          <div className="context-bar" role="toolbar" aria-label="Table">
            {history}
            <div className="bar-target">
              <DatabaseIcon kind={current.connection.kind} />
              <strong title={current.connection.name}>{current.connection.name}</strong>
              {[current.database, current.object.schema, current.object.name].map((part, index) => (
                <span key={index} className="bar-crumb">
                  <span className="bar-slash">/</span>
                  {part}
                </span>
              ))}
            </div>
            <EnvironmentNote profile={current.connection} />
            <div className="bar-end">
              <Button variant="ghost" className="bar-wide" onClick={() => onCopyDdl?.(current)}>
                Copy DDL
              </Button>
              {table && (
                <Button
                  className="bar-commit"
                  onClick={() => onNewQuery?.(current, buildSelectQuery(current))}
                >
                  New query
                </Button>
              )}
            </div>
          </div>
          <header className="table-title">
            <h1>
              <small>{current.object.schema}.</small>
              {current.object.name}
            </h1>
            <p>
              <span>{kindLabels[current.object.kind]}</span>
              {current.object.rows !== null && current.object.rows >= 0 && (
                <span>{current.object.rows.toLocaleString("en-US")} rows (est.)</span>
              )}
              {info && info.size_bytes > 0 && <span>{formatBytes(info.size_bytes)}</span>}
            </p>
          </header>
          {current.object.comment && <p className="table-comment">{current.object.comment}</p>}
          {tabs}
        </>
      ) : (
        <header className="table-inspector-header">
          {path.items.length > 1 && history}
          <strong>{name}</strong>
          {tabs}
          {promote && (
            <Button size="text" variant="link" onClick={() => promote(current)}>
              <ArrowUpRight /> Open as tab
            </Button>
          )}
        </header>
      )}
      <div className="table-inspector-content">{content}</div>
      {/* The Data section shows the state of its own rows. */}
      {details?.cache && !(section === "Data" && table) && (
        <div className="table-data-status">
          <QueryCacheBadge
            cachedAt={details.cache.cachedAt}
            expiresAt={details.cache.expiresAt}
            disabled={loading}
            onRefresh={() => void loadDetails(current, true)}
          />
        </div>
      )}
    </div>
  );
}

export function ObjectDdlView({
  ddl,
  kind,
  copyable = true,
  onError,
}: {
  ddl: string;
  kind?: Connection["kind"];
  copyable?: boolean;
  onError: (message: string) => void;
}) {
  const [copied, setCopied] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);

  useEffect(() => {
    setCopied(false);
    clearTimeout(timer.current);
    return () => clearTimeout(timer.current);
  }, [ddl]);

  function copy() {
    void navigator.clipboard.writeText(ddl).then(
      () => {
        setCopied(true);
        clearTimeout(timer.current);
        timer.current = setTimeout(() => setCopied(false), 2000);
      },
      (error: unknown) => onError(errorMessage(error)),
    );
  }

  return (
    <div className="object-details object-ddl">
      {copyable && (
        <div className="object-ddl-actions">
          <Button
            type="button"
            variant="outline"
            size="xs"
            className="object-ddl-copy"
            onClick={copy}
          >
            {copied ? <Check aria-hidden="true" /> : <Copy aria-hidden="true" />}
            {copied ? "Copied" : "Copy DDL"}
          </Button>
        </div>
      )}
      <pre tabIndex={0}>
        <SqlText sql={ddl} kind={kind} />
      </pre>
    </div>
  );
}
