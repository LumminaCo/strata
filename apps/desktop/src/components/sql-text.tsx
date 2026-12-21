import { MSSQL, PLSQL, PostgreSQL } from "@codemirror/lang-sql";
import { classHighlighter, highlightCode } from "@lezer/highlight";
import { cn } from "cn";
import { useMemo, type ReactNode } from "react";

import type { Connection } from "@/ipc/bindings/protocol";

const dialects = { postgres: PostgreSQL, sqlserver: MSSQL, oracle: PLSQL };
// Reading a very long script in a preview is not worth parsing it on the main thread.
const MAX_HIGHLIGHTED_LENGTH = 20_000;

/** Read-only SQL with the editor's syntax colors, for places that do not need an editor. */
export function SqlText({
  sql,
  kind = "postgres",
  className,
}: {
  sql: string;
  kind?: Connection["kind"];
  className?: string;
}) {
  const content = useMemo(() => {
    if (sql.length > MAX_HIGHLIGHTED_LENGTH) return sql;
    const parts: ReactNode[] = [];
    highlightCode(
      sql,
      dialects[kind].language.parser.parse(sql),
      classHighlighter,
      (text, classes) => {
        parts.push(
          classes ? (
            <span key={parts.length} className={classes}>
              {text}
            </span>
          ) : (
            text
          ),
        );
      },
      () => parts.push("\n"),
    );
    return parts;
  }, [kind, sql]);
  return <code className={cn("sql-text", className)}>{content}</code>;
}
