import {
  GridCellKind,
  getMiddleCenterBias,
  type CustomCell,
  type CustomRenderer,
  type GridCell,
} from "@glideapps/glide-data-grid";

import type { ForeignKeyRef } from "@/ipc/bindings/protocol";

export interface FkCellData {
  readonly kind: "foreign-key";
  readonly displayData: string;
  readonly target: ForeignKeyRef;
  readonly align: "left" | "right";
}

export type FkCell = CustomCell<FkCellData>;

export interface ButtonRect {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

const BUTTON_SIZE = 18;
const BUTTON_MARGIN = 4;
const BUTTON_GAP = 6;
const MIN_CELL_WIDTH = BUTTON_SIZE + BUTTON_MARGIN * 2;

export function isFkCell(cell: GridCell): cell is FkCell {
  if (cell.kind !== GridCellKind.Custom) return false;
  const data = cell.data as Partial<FkCellData> | undefined;
  return data?.kind === "foreign-key";
}

/** The button sits opposite the text, so values line up with the other columns. */
export function fkButtonRect(
  cellWidth: number,
  cellHeight: number,
  align: FkCellData["align"],
): ButtonRect | null {
  if (cellWidth < MIN_CELL_WIDTH || cellHeight < BUTTON_SIZE) return null;
  return {
    x: align === "right" ? BUTTON_MARGIN : cellWidth - BUTTON_MARGIN - BUTTON_SIZE,
    y: Math.round((cellHeight - BUTTON_SIZE) / 2),
    width: BUTTON_SIZE,
    height: BUTTON_SIZE,
  };
}

export function isPointInFkButton(
  localX: number,
  localY: number,
  cellWidth: number,
  cellHeight: number,
  align: FkCellData["align"],
): boolean {
  const button = fkButtonRect(cellWidth, cellHeight, align);
  if (!button) return false;
  return (
    localX >= button.x &&
    localX <= button.x + button.width &&
    localY >= button.y &&
    localY <= button.y + button.height
  );
}

function truncateText(ctx: CanvasRenderingContext2D, text: string, maxWidth: number): string {
  if (maxWidth <= 0) return "";
  if (ctx.measureText(text).width <= maxWidth) return text;
  const ellipsis = "…";
  const ellipsisWidth = ctx.measureText(ellipsis).width;
  if (ellipsisWidth > maxWidth) return "";
  let low = 0;
  let high = text.length;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (ctx.measureText(text.slice(0, mid)).width + ellipsisWidth <= maxWidth) {
      low = mid;
    } else {
      high = mid - 1;
    }
  }
  return low > 0 ? `${text.slice(0, low)}${ellipsis}` : ellipsis;
}

function drawArrowUpRightIcon(
  ctx: CanvasRenderingContext2D,
  centerX: number,
  centerY: number,
  color: string,
) {
  const half = 3.5;
  ctx.save();
  ctx.strokeStyle = color;
  ctx.lineWidth = 1.4;
  ctx.lineCap = "round";
  ctx.lineJoin = "round";
  ctx.beginPath();
  // Diagonal shaft from bottom-left to top-right
  ctx.moveTo(centerX - half, centerY + half);
  ctx.lineTo(centerX + half, centerY - half);
  // Arrowhead at top-right
  ctx.moveTo(centerX - 0.5, centerY - half);
  ctx.lineTo(centerX + half, centerY - half);
  ctx.lineTo(centerX + half, centerY + 0.5);
  ctx.stroke();
  ctx.restore();
}

export const fkCellRenderer: CustomRenderer<FkCell> = {
  kind: GridCellKind.Custom,
  isMatch: isFkCell,
  needsHover: true,
  needsHoverPosition: true,
  draw(args, cell) {
    const { ctx, theme, rect, hoverAmount, hoverX, hoverY, overrideCursor } = args;
    const { displayData, align } = cell.data;
    const button = fkButtonRect(rect.width, rect.height, align);
    const pad = theme.cellHorizontalPadding;
    const reserved = button ? BUTTON_MARGIN + BUTTON_SIZE + BUTTON_GAP : pad;
    const textLeft = rect.x + (align === "right" ? reserved : pad);
    const textRight = rect.x + rect.width - (align === "right" ? pad : reserved);
    const maxTextWidth = Math.max(0, textRight - textLeft);

    if (maxTextWidth > 0 && displayData) {
      ctx.save();
      ctx.fillStyle = theme.textDark;
      ctx.font = theme.baseFontFull;
      ctx.textBaseline = "middle";
      const rendered = truncateText(ctx, displayData, maxTextWidth);
      if (rendered) {
        const textY = rect.y + rect.height / 2 + getMiddleCenterBias(ctx, theme);
        const textWidth = ctx.measureText(rendered).width;
        const underlineX = align === "right" ? textRight - textWidth : textLeft;
        ctx.strokeStyle = theme.linkColor;
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.moveTo(underlineX, Math.round(rect.y + rect.height / 2) + 7.5);
        ctx.lineTo(underlineX + textWidth, Math.round(rect.y + rect.height / 2) + 7.5);
        ctx.stroke();
        if (align === "right") {
          ctx.textAlign = "right";
          ctx.fillText(rendered, textRight, textY);
        } else {
          ctx.textAlign = "left";
          ctx.fillText(rendered, textLeft, textY);
        }
      }
      ctx.restore();
    }

    if (!button) return;

    const buttonHovered =
      hoverX !== undefined &&
      hoverY !== undefined &&
      isPointInFkButton(hoverX, hoverY, rect.width, rect.height, align);
    if (buttonHovered) {
      overrideCursor?.("pointer");
    }

    // At rest the underline marks the link. The button shows up with the pointer.
    if (hoverAmount <= 0 && !buttonHovered) return;
    const bx = rect.x + button.x;
    const by = rect.y + button.y;
    ctx.save();
    ctx.globalAlpha = buttonHovered ? 1 : hoverAmount;
    ctx.fillStyle = buttonHovered ? theme.linkColor : theme.bgHeader;
    ctx.fillRect(bx, by, button.width, button.height);
    drawArrowUpRightIcon(
      ctx,
      bx + button.width / 2,
      by + button.height / 2,
      buttonHovered ? theme.accentFg : theme.textDark,
    );
    ctx.restore();
  },
  measure(ctx, cell, theme) {
    return (
      ctx.measureText(cell.data.displayData).width +
      theme.cellHorizontalPadding * 2 +
      BUTTON_SIZE +
      BUTTON_GAP
    );
  },
};
