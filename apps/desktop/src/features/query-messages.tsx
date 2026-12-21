import { memo, useState } from "react";

import { Button } from "@/components/ui/button";

export interface QueryMessage {
  level: string;
  text: string;
}

export const MESSAGE_PAGE_SIZE = 500;

const MessageRow = memo(function MessageRow({ level, text }: QueryMessage) {
  return (
    <div className="query-message" data-level={level}>
      <span>{level}</span>
      <span>{text}</span>
    </div>
  );
});

/** Shows the latest messages first, because a script can produce thousands of them. */
export function QueryMessages({ messages }: { messages: readonly QueryMessage[] }) {
  const [limit, setLimit] = useState(MESSAGE_PAGE_SIZE);
  const hidden = Math.max(0, messages.length - limit);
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
      {messages.slice(hidden).map((message, index) => (
        <MessageRow key={hidden + index} level={message.level} text={message.text} />
      ))}
    </div>
  );
}
