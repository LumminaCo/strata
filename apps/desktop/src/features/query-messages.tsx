import { memo, useState } from "react";

import { Button } from "@/components/ui/button";
import type { QueryMessage } from "@/features/use-workspace";
import type { Connection } from "@/ipc/bindings/protocol";

const products: Record<Connection["kind"], string> = {
  postgres: "PostgreSQL",
  sqlserver: "SQL Server",
  oracle: "Oracle",
};

export function formatMessageTime(at: number): string {
  return new Date(at).toLocaleTimeString(undefined, {
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  });
}

/** One line of context under an error: where it is and what the server calls it. */
export function describeError(
  message: QueryMessage,
  kind: Connection["kind"] | undefined,
  line?: number,
): string {
  const parts: string[] = [];
  if (line !== undefined) parts.push(`Line ${line}.`);
  if (message.error?.code && kind) parts.push(`${products[kind]} error ${message.error.code}.`);
  return parts.join(" ");
}

export const MESSAGE_PAGE_SIZE = 500;

function MessageTime({ at }: { at: number }) {
  return <time dateTime={new Date(at).toISOString()}>{formatMessageTime(at)}</time>;
}

const MessageRow = memo(function MessageRow({
  level,
  text,
  at,
}: Pick<QueryMessage, "level" | "text" | "at">) {
  return (
    <div className="query-message" data-level={level}>
      <MessageTime at={at} />
      <p>
        {level !== "info" && <strong>{level}: </strong>}
        {text}
      </p>
    </div>
  );
});

/** Shows the latest messages first, because a script can produce thousands of them. */
export function QueryMessages({
  messages,
  kind,
  errorLine,
  onGoToError,
  onCopy,
}: {
  messages: readonly QueryMessage[];
  kind?: Connection["kind"];
  /** Editor line of the latest error, while the text that caused it is unchanged. */
  errorLine?: number;
  onGoToError: () => void;
  onCopy: (text: string) => void;
}) {
  const [limit, setLimit] = useState(MESSAGE_PAGE_SIZE);
  const hidden = Math.max(0, messages.length - limit);
  const located = messages.map((message) => message.level).lastIndexOf("error");
  return (
    <div className="query-messages" role="log" aria-label="Query messages">
      {hidden > 0 && (
        <Button
          type="button"
          variant="outline"
          size="xs"
          onClick={() => setLimit((current) => current + MESSAGE_PAGE_SIZE)}
        >
          Show earlier messages ({hidden.toLocaleString()} hidden)
        </Button>
      )}
      {messages.slice(hidden).map((message, offset) => {
        const index = hidden + offset;
        if (message.level !== "error") {
          return (
            <MessageRow key={index} level={message.level} text={message.text} at={message.at} />
          );
        }
        const line = index === located ? errorLine : undefined;
        const context = describeError(message, kind, line);
        return (
          <div key={index} className="query-message" data-level="error">
            <MessageTime at={message.at} />
            <div>
              <h4>{message.text}</h4>
              {context && <p className="query-message-context">{context}</p>}
              <div className="query-message-actions">
                {line !== undefined && (
                  <Button variant="link" size="text" onClick={onGoToError}>
                    Go to line {line}
                  </Button>
                )}
                <Button variant="link" size="text" onClick={() => onCopy(message.text)}>
                  Copy message
                </Button>
              </div>
            </div>
          </div>
        );
      })}
    </div>
  );
}
