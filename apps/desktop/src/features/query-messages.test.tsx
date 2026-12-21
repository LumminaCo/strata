import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vite-plus/test";

import { MESSAGE_PAGE_SIZE, QueryMessages, describeError } from "@/features/query-messages";
import type { QueryMessage } from "@/features/use-workspace";

const failure: QueryMessage = {
  level: "error",
  text: 'column "raiting" does not exist',
  at: 0,
  error: { code: "42703", message: 'column "raiting" does not exist' } as QueryMessage["error"],
};

describe("query messages", () => {
  it("names the line and the server's code", () => {
    expect(describeError(failure, "postgres", 3)).toBe("Line 3. PostgreSQL error 42703.");
    expect(describeError({ ...failure, error: undefined }, "postgres")).toBe("");
  });

  it("offers the line only on the latest error", () => {
    const markup = renderToStaticMarkup(
      <QueryMessages
        messages={[failure, { level: "info", text: "Retrying", at: 1 }, failure]}
        kind="postgres"
        errorLine={3}
        onGoToError={() => {}}
        onCopy={() => {}}
      />,
    );
    expect(markup.match(/Go to line 3/g)).toHaveLength(1);
    expect(markup.match(/Copy message/g)).toHaveLength(2);
  });

  it("renders only the latest messages of a large script", () => {
    const messages = Array.from({ length: MESSAGE_PAGE_SIZE + 1_200 }, (_, index) => ({
      level: "info",
      text: `message ${index}`,
      at: 0,
    }));
    const render = (items: QueryMessage[]) =>
      renderToStaticMarkup(
        <QueryMessages messages={items} onGoToError={() => {}} onCopy={() => {}} />,
      );
    expect(render(messages.slice(0, 3))).not.toContain("Show earlier messages");
    const markup = render(messages);
    expect(markup.match(/class="query-message"/g)).toHaveLength(MESSAGE_PAGE_SIZE);
    expect(markup).toContain("Show earlier messages (1,200 hidden)");
    expect(markup).not.toContain(">message 1199<");
    expect(markup).toContain(">message 1200<");
    expect(markup).toContain(`>message ${MESSAGE_PAGE_SIZE + 1_199}<`);
  });
});
