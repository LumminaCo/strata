import { renderToStaticMarkup } from "react-dom/server";
import { expect, test } from "vite-plus/test";

import { MESSAGE_PAGE_SIZE, QueryMessages } from "./query-messages";

function messages(count: number) {
  return Array.from({ length: count }, (_, index) => ({ level: "info", text: `message ${index}` }));
}

test("renders every message of a small script", () => {
  const markup = renderToStaticMarkup(<QueryMessages messages={messages(3)} />);
  expect(markup.match(/class="query-message"/g)).toHaveLength(3);
  expect(markup).not.toContain("Show earlier messages");
});

test("renders only the latest messages of a large script", () => {
  const markup = renderToStaticMarkup(
    <QueryMessages messages={messages(MESSAGE_PAGE_SIZE + 1_200)} />,
  );
  expect(markup.match(/class="query-message"/g)).toHaveLength(MESSAGE_PAGE_SIZE);
  expect(markup).toContain("Show earlier messages (1,200 hidden)");
  expect(markup).not.toContain(">message 1199<");
  expect(markup).toContain(">message 1200<");
  expect(markup).toContain(`>message ${MESSAGE_PAGE_SIZE + 1_199}<`);
});
