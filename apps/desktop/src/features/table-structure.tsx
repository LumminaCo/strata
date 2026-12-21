import { useEffect, useRef, useState } from "react";

import { KeyGlyph } from "@/components/brand";
import { Button } from "@/components/ui/button";
import type {
  Definition,
  Object as CatalogObject,
  ObjectReference,
  TableDetail,
} from "@/ipc/bindings/protocol";

const NODE_HEIGHT = 44;
const NODE_GAP = 8;
const MAX_NODES = 6;

function unquote(name: string): string {
  const trimmed = name.trim();
  if (/^".*"$/.test(trimmed)) return trimmed.slice(1, -1).replaceAll('""', '"');
  if (/^\[.*\]$/.test(trimmed)) return trimmed.slice(1, -1).replaceAll("]]", "]");
  return trimmed;
}

/** The column names in the first parenthesized list after `keyword`. */
export function keyColumns(sql: string, keyword: string): string[] {
  const start = sql.toUpperCase().indexOf(keyword);
  if (start < 0) return [];
  const list = /\(([^()]*)\)/.exec(sql.slice(start))?.[1];
  return list ? list.split(",").map(unquote) : [];
}

export function primaryKeyColumns(detail: TableDetail): Set<string> {
  // SQL Server describes the primary key as an index.
  return new Set(
    [...detail.constraints, ...detail.indexes].flatMap(({ sql }) => keyColumns(sql, "PRIMARY KEY")),
  );
}

/** What an index is, without repeating the table and index names around it. */
export function describeIndex(sql: string): string {
  const method = /\bUSING (\w+)/i.exec(sql)?.[1]?.toLowerCase();
  const after = method ? sql.search(/\bUSING \w+/i) : Math.max(0, sql.search(/\bON\b/i));
  const open = sql.indexOf("(", after);
  if (open < 0) return sql;
  const parts: string[] = [];
  if (/^PRIMARY KEY/i.test(sql)) parts.push("primary key");
  else if (/^(CREATE )?UNIQUE/i.test(sql)) parts.push("unique");
  if (method && method !== "btree") parts.push(method);
  const inner = sql.slice(open + 1, sql.lastIndexOf(")"));
  parts.push(inner.replace(/"([^"]+)"|\[([^\]]+)\]/g, "$1$2"));
  return parts.join(", ");
}

interface Relation {
  key: string;
  constraint: string;
  table: ObjectReference;
  columns: string;
}

function relations(rows: readonly Definition[]): Relation[] {
  return rows.flatMap((row, index) =>
    row.related
      ? [
          {
            key: `${row.name}-${index}`,
            constraint: row.name,
            table: row.related,
            columns: keyColumns(row.sql, "FOREIGN KEY").join(", "),
          },
        ]
      : [],
  );
}

function stackHeight(count: number) {
  return count ? count * NODE_HEIGHT + (count - 1) * NODE_GAP : 0;
}

function Wires({ count, height, side }: { count: number; height: number; side: "in" | "out" }) {
  const top = (height - stackHeight(count)) / 2;
  const ends = Array.from(
    { length: count },
    (_, index) => top + index * (NODE_HEIGHT + NODE_GAP) + NODE_HEIGHT / 2,
  );
  return (
    <div className="relation-wires" data-side={side} aria-hidden="true">
      <svg viewBox={`0 0 100 ${height}`} preserveAspectRatio="none" height={height}>
        {ends.map((y) => (
          <path
            key={y}
            vectorEffect="non-scaling-stroke"
            d={side === "in" ? `M0 ${y}H50V${height / 2}H100` : `M0 ${height / 2}H50V${y}H100`}
          />
        ))}
      </svg>
      {/* A hollow frame points at a key, a solid block is the key. */}
      {(side === "in" ? ends : [height / 2]).map((y) => (
        <i key={y} data-end="foreign" style={{ top: y }} />
      ))}
      {(side === "in" ? [height / 2] : ends).map((y) => (
        <i key={y} data-end="key" style={{ top: y }} />
      ))}
    </div>
  );
}

function Nodes({
  title,
  items,
  schema,
  onFollow,
}: {
  title: string;
  items: Relation[];
  schema: string;
  onFollow: (table: ObjectReference) => void;
}) {
  return (
    <div className="relation-nodes" role="group" aria-label={title}>
      {items.map(({ key, constraint, table, columns }) => (
        <button
          key={key}
          type="button"
          title={`Open ${table.schema}.${table.name} (${constraint})`}
          onClick={() => onFollow(table)}
        >
          <strong>{table.schema === schema ? table.name : `${table.schema}.${table.name}`}</strong>
          {columns && <small>{columns}</small>}
        </button>
      ))}
    </div>
  );
}

function RelationDiagram({
  object,
  incoming,
  outgoing,
  onFollow,
}: {
  object: CatalogObject;
  incoming: Relation[];
  outgoing: Relation[];
  onFollow: (table: ObjectReference) => void;
}) {
  const [all, setAll] = useState(false);
  const left = all ? incoming : incoming.slice(0, MAX_NODES);
  const right = all ? outgoing : outgoing.slice(0, MAX_NODES);
  const hidden = incoming.length + outgoing.length - left.length - right.length;
  const height = Math.max(stackHeight(left.length), stackHeight(right.length), 56);
  return (
    <section className="relations" aria-label="Relations">
      <div className="relations-labels" aria-hidden="true">
        <span>{left.length > 0 && "Referenced by"}</span>
        <span>{right.length > 0 && "References"}</span>
      </div>
      <div
        className="relations-diagram"
        data-in={left.length > 0}
        data-out={right.length > 0}
        style={{ height }}
      >
        {left.length > 0 && (
          <>
            <Nodes title="Referenced by" items={left} schema={object.schema} onFollow={onFollow} />
            <Wires count={left.length} height={height} side="in" />
          </>
        )}
        <strong className="relation-self">{object.name}</strong>
        {right.length > 0 && (
          <>
            <Wires count={right.length} height={height} side="out" />
            <Nodes title="References" items={right} schema={object.schema} onFollow={onFollow} />
          </>
        )}
      </div>
      {(hidden > 0 || all) && (
        <Button variant="link" size="text" onClick={() => setAll(!all)}>
          {all ? "Show fewer" : `Show ${hidden} more`}
        </Button>
      )}
    </section>
  );
}

/** Relations, columns, indexes and constraints of one table on a single page. */
export function TableStructure({
  object,
  detail,
  column,
  onFollow,
}: {
  object: CatalogObject;
  detail: TableDetail;
  /** Column to bring into view, when it was resolved from the editor. */
  column?: string;
  onFollow: (table: ObjectReference) => void;
}) {
  const target = useRef<HTMLTableRowElement>(null);
  useEffect(() => {
    target.current?.scrollIntoView({ block: "nearest" });
  }, [column, detail]);

  const primary = primaryKeyColumns(detail);
  const foreign = detail.constraints.filter((row) => row.related);
  const outgoing = relations(foreign);
  const incoming = relations(detail.referenced_by);
  // Keys are already on their columns.
  const rules = detail.constraints.filter(
    (row) => !row.related && !/^PRIMARY KEY/i.test(row.sql) && !/^NOT NULL/i.test(row.sql),
  );
  const commented = detail.columns.some((item) => item.comment);

  return (
    <div className="table-structure">
      {(incoming.length > 0 || outgoing.length > 0) && (
        <RelationDiagram
          key={`${object.schema}.${object.name}`}
          object={object}
          incoming={incoming}
          outgoing={outgoing}
          onFollow={onFollow}
        />
      )}
      <div className="table-structure-lists">
        <table className="ruled-table">
          <thead>
            <tr>
              <th>Column</th>
              <th>Type</th>
              <th>Nullable</th>
              <th>Default</th>
              <th>Key</th>
              {commented && <th>Comment</th>}
            </tr>
          </thead>
          <tbody>
            {detail.columns.map((item) => {
              const links = foreign.filter((row) =>
                keyColumns(row.sql, "FOREIGN KEY").includes(item.name),
              );
              return (
                <tr
                  key={item.name}
                  data-active={column === item.name || undefined}
                  ref={column === item.name ? target : undefined}
                >
                  <th scope="row">{item.name}</th>
                  <td className="mono">{item.db_type}</td>
                  <td>{item.nullable ? "Yes" : "No"}</td>
                  <td className="mono muted" title={item.default ?? undefined}>
                    {item.default ?? (item.identity ? "identity" : item.generated && "generated")}
                  </td>
                  <td>
                    <span className="column-keys">
                      {primary.has(item.name) && (
                        <span>
                          <KeyGlyph kind="primary" /> Primary
                        </span>
                      )}
                      {links.map(
                        (row) =>
                          row.related && (
                            <button
                              key={row.name}
                              type="button"
                              title={`Open ${row.related.schema}.${row.related.name}`}
                              onClick={() => {
                                if (row.related) onFollow(row.related);
                              }}
                            >
                              <KeyGlyph kind="foreign" /> {row.related.name}
                            </button>
                          ),
                      )}
                    </span>
                  </td>
                  {commented && <td className="muted">{item.comment}</td>}
                </tr>
              );
            })}
          </tbody>
        </table>
        {(detail.indexes.length > 0 || rules.length > 0) && (
          <div className="table-structure-side">
            {detail.indexes.length > 0 && <Rules title="Index" rows={detail.indexes} describe />}
            {rules.length > 0 && <Rules title="Constraint" rows={rules} />}
          </div>
        )}
      </div>
    </div>
  );
}

function Rules({
  title,
  rows,
  describe,
}: {
  title: string;
  rows: Definition[];
  describe?: boolean;
}) {
  return (
    <table className="ruled-table rule-list">
      <thead>
        <tr>
          <th>{title}</th>
        </tr>
      </thead>
      <tbody>
        {rows.map((row) => (
          <tr key={row.name}>
            <td title={row.sql}>
              <strong>{row.name}</strong>
              <span>{describe ? describeIndex(row.sql) : row.sql}</span>
            </td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}
