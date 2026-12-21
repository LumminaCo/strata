import type { DrawHeaderCallback } from "@glideapps/glide-data-grid";

import type { SortRule } from "@/features/result-query";
import type { Cell, ColumnMeta } from "@/ipc/bindings/protocol";

const NAME_FONT = "600 12.5px";
const TYPE_FONT = "400 12px";
const PADDING = 10;
const GAP = 6;
const GLYPH = 13;
const ARROW = 9;
const SAMPLE_ROWS = 40;
const MIN_WIDTH = 72;
const MAX_WIDTH = 360;
/** JetBrains Mono at the grid size, rounded up to the whole pixel some engines use. */
const CELL_CHARACTER = 8;

/** Column types whose values align right. */
export const numericKinds: ReadonlySet<string> = new Set(["int", "float", "decimal"]);

/** A starting width that fits the header and the first rows without measuring the canvas. */
export function columnWidth(column: ColumnMeta, values: readonly Cell[], linked: boolean) {
  const header =
    column.name.length * 7.6 + column.db_type.length * 6.4 + GAP + (linked ? GLYPH + GAP : 0) + 14;
  let longest = 0;
  for (const value of values.slice(0, SAMPLE_ROWS))
    longest = Math.max(longest, value === null ? 4 : String(value).length);
  const cells = longest * CELL_CHARACTER + (linked ? 24 : 0);
  return Math.round(Math.min(MAX_WIDTH, Math.max(MIN_WIDTH, header, cells) + PADDING * 2));
}

function fit(ctx: CanvasRenderingContext2D, text: string, width: number): string {
  if (ctx.measureText(text).width <= width) return text;
  let end = text.length;
  while (end > 0 && ctx.measureText(`${text.slice(0, end)}…`).width > width) end--;
  return end > 0 ? `${text.slice(0, end)}…` : "";
}

/** Column name, type, key glyph and sort arrow, in the interface font. */
export function headerPainter({
  columns,
  sorts,
  linked,
  font,
}: {
  columns: readonly ColumnMeta[];
  sorts: readonly SortRule[];
  linked: boolean;
  font: string;
}): DrawHeaderCallback {
  return ({ ctx, column, theme, rect, isSelected }, drawContent) => {
    const index = Number(column.id);
    const meta = columns[index];
    // Row markers go through the same callback and keep Glide's own drawing.
    if (!column.id || !meta) {
      drawContent();
      return;
    }
    const priority = sorts.findIndex((rule) => rule.column === index);
    const rule = sorts[priority];
    const foreign = linked && !!meta.foreign_key;
    const middle = rect.y + rect.height / 2;
    ctx.save();
    ctx.beginPath();
    ctx.rect(rect.x, rect.y, rect.width, rect.height);
    ctx.clip();
    if (isSelected) {
      // Glide fills it with the accent, which leaves the type unreadable.
      ctx.fillStyle = theme.bgHeaderHasFocus;
      ctx.fillRect(rect.x, rect.y, rect.width, rect.height);
    }
    ctx.textBaseline = "middle";
    ctx.textAlign = "left";

    const order = rule && sorts.length > 1 ? String(priority + 1) : "";
    ctx.font = `${TYPE_FONT} ${font}`;
    const orderWidth = order ? ctx.measureText(order).width + 2 : 0;
    const sortWidth = rule ? ARROW + orderWidth + GAP : 0;
    const glyphWidth = foreign ? GLYPH + GAP : 0;
    let room = rect.width - PADDING * 2 - sortWidth - glyphWidth;
    ctx.font = `${NAME_FONT} ${font}`;
    const name = fit(ctx, meta.name, room);
    const nameWidth = ctx.measureText(name).width;
    room -= nameWidth + GAP;
    ctx.font = `${TYPE_FONT} ${font}`;
    const type = room > 16 ? fit(ctx, meta.db_type, room) : "";
    const typeWidth = type ? ctx.measureText(type).width + GAP : 0;

    const used = glyphWidth + nameWidth + typeWidth + sortWidth;
    let x = numericKinds.has(meta.kind) ? rect.x + rect.width - PADDING - used : rect.x + PADDING;
    x = Math.max(rect.x + PADDING, x);
    if (foreign) {
      ctx.lineWidth = 2;
      ctx.strokeStyle = theme.linkColor;
      ctx.strokeRect(x + 1, middle - 4, 7, 7);
      ctx.strokeStyle = theme.bgIconHeader;
      ctx.beginPath();
      ctx.moveTo(x + 9, middle - 0.5);
      ctx.lineTo(x + GLYPH, middle - 0.5);
      ctx.stroke();
      x += glyphWidth;
    }
    ctx.fillStyle = theme.textHeader;
    ctx.font = `${NAME_FONT} ${font}`;
    ctx.fillText(name, x, middle);
    x += nameWidth;
    if (type) {
      ctx.fillStyle = theme.textMedium;
      ctx.font = `${TYPE_FONT} ${font}`;
      ctx.fillText(type, x + GAP, middle);
      x += typeWidth;
    }
    if (rule) {
      const center = x + GAP + ARROW / 2;
      const tip = rule.descending ? 1 : -1;
      ctx.strokeStyle = theme.linkColor;
      ctx.lineWidth = 1.6;
      ctx.beginPath();
      ctx.moveTo(center, middle - 5);
      ctx.lineTo(center, middle + 5);
      ctx.moveTo(center - 4, middle + tip);
      ctx.lineTo(center, middle + tip * 5);
      ctx.lineTo(center + 4, middle + tip);
      ctx.stroke();
      if (order) {
        ctx.fillStyle = theme.textMedium;
        ctx.font = `${TYPE_FONT} ${font}`;
        ctx.fillText(order, x + GAP + ARROW + 2, middle);
      }
    }
    ctx.restore();
  };
}
