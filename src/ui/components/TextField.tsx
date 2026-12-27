import stringWidth from "string-width";
import { useState } from "react";
import { Text, useInput, usePaste } from "ink";

export interface TextFieldProps {
  isDisabled?: boolean;
  mask?: boolean;
  defaultValue?: string;
  placeholder?: string;
  /** Viewport width in cells: the value scrolls horizontally to keep the
   *  cursor visible instead of wrapping. Unset means no clamping. */
  width?: number;
  onChange?: (value: string) => void;
  onSubmit?: (value: string) => void;
}

interface Edit {
  value: string;
  cursor: number;
}

// Cursor positions remain string offsets for slicing. Movement and deletion
// use whole grapheme clusters, including joined emoji and combining marks.
const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });
function previous(value: string, cursor: number): number {
  return graphemes.segment(value).containing(cursor - 1)?.index ?? 0;
}
function next(value: string, cursor: number): number {
  const glyph = graphemes.segment(value).containing(cursor);
  return glyph ? glyph.index + glyph.segment.length : value.length;
}

/** Delete the character before the cursor (Backspace). */
export function deleteBefore(value: string, cursor: number): Edit {
  const start = previous(value, cursor);
  return { value: value.slice(0, start) + value.slice(cursor), cursor: start };
}

/** Delete the character under the cursor (Delete). */
export function deleteAt(value: string, cursor: number): Edit {
  if (cursor === value.length) return { value, cursor };
  return {
    value: value.slice(0, cursor) + value.slice(next(value, cursor)),
    cursor,
  };
}

/** Delete the whitespace-delimited word before the cursor (Ctrl+W). */
export function deleteWordBefore(value: string, cursor: number): Edit {
  const i = wordLeft(value, cursor);
  return { value: value.slice(0, i) + value.slice(cursor), cursor: i };
}

/** Cursor position at the start of the word before the cursor (Ctrl+←). */
export function wordLeft(value: string, cursor: number): number {
  let i = cursor;
  while (i > 0 && value[i - 1] === " ") i--;
  while (i > 0 && value[i - 1] !== " ") i--;
  return i;
}

/** Cursor position past the end of the word after the cursor (Ctrl+→). */
export function wordRight(value: string, cursor: number): number {
  let i = cursor;
  while (i < value.length && value[i] === " ") i++;
  while (i < value.length && value[i] !== " ") i++;
  return i;
}

/** Delete the word after the cursor (Ctrl+Delete / Alt+D). */
export function deleteWordAfter(value: string, cursor: number): Edit {
  return {
    value: value.slice(0, cursor) + value.slice(wordRight(value, cursor)),
    cursor,
  };
}

/** Delete from the cursor to the end of the line (Ctrl+K). */
export function killToEnd(value: string, cursor: number): Edit {
  return { value: value.slice(0, cursor), cursor };
}

/** Insert text at the cursor. */
export function insertAt(value: string, cursor: number, text: string): Edit {
  return {
    value: value.slice(0, cursor) + text + value.slice(cursor),
    cursor: cursor + text.length,
  };
}

const CURSOR = " ";

/**
 * A controlled text input that owns its keymap, so terminal-style editing keys
 * work the way people expect from a shell prompt:
 *   Ctrl+U clear line · Ctrl+W delete word · Ctrl+K kill to end ·
 *   Ctrl+A/Home start · Ctrl+E/End end · ←/→ move · Ctrl+←/→ word jump ·
 *   Backspace delete · Delete forward · Ctrl+Backspace/Delete word · Enter submit
 * (@inkjs/ui's TextInput inserts the letter on Ctrl+combos, so this replaces it.)
 * Always single-line: newlines never enter the value, pastes collapse to one row.
 */
export function TextField({
  isDisabled = false,
  mask = false,
  defaultValue = "",
  placeholder = "",
  width,
  onChange,
  onSubmit,
}: TextFieldProps) {
  const [value, setValue] = useState(defaultValue);
  const [cursor, setCursor] = useState(defaultValue.length);

  function apply(next: Edit): void {
    setValue(next.value);
    // Inserting a joiner or deleting a separator can combine adjacent glyphs.
    const glyph = graphemes.segment(next.value).containing(next.cursor);
    setCursor(glyph && glyph.index < next.cursor ? glyph.index + glyph.segment.length : next.cursor);
    if (next.value !== value) onChange?.(next.value);
  }

  const pasteText = (input: string): string => input.replace(/[\r\n]+/g, "");

  usePaste(
    (input) => {
      const text = pasteText(input);
      if (text) apply(insertAt(value, cursor, text));
    },
    { isActive: !isDisabled },
  );

  useInput(
    (input, key) => {
      // Leave navigation / app chords to their handlers.
      if (key.upArrow || key.downArrow || key.tab || (key.ctrl && input === "c"))
        return;

      if (key.return) {
        onSubmit?.(value);
        return;
      }

      // Home/End arrive with an empty `input`, so they must be handled
      // before the empty-input ignore below.
      if (key.home) {
        setCursor(0);
        return;
      }
      if (key.end) {
        setCursor(value.length);
        return;
      }

      // Modifier+named-key combos must be handled before the ctrl switch:
      // named keys arrive with an empty input, so they'd hit its default arm
      // and vanish.
      if (key.leftArrow) {
        if (key.ctrl || key.meta) {
          setCursor(wordLeft(value, cursor));
          return;
        }
        setCursor(previous(value, cursor));
        return;
      }
      if (key.rightArrow) {
        if (key.ctrl || key.meta) {
          setCursor(wordRight(value, cursor));
          return;
        }
        setCursor(next(value, cursor));
        return;
      }
      if (key.delete) {
        apply(
          key.ctrl || key.meta
            ? deleteWordAfter(value, cursor)
            : deleteAt(value, cursor),
        );
        return;
      }
      if (key.backspace) {
        apply(
          key.ctrl || key.meta
            ? deleteWordBefore(value, cursor)
            : deleteBefore(value, cursor),
        );
        return;
      }

      if (key.ctrl) {
        switch (input) {
          case "u": // clear the whole line
            apply({ value: "", cursor: 0 });
            return;
          case "w": // delete word before cursor
            apply(deleteWordBefore(value, cursor));
            return;
          case "k": // kill to end of line
            apply(killToEnd(value, cursor));
            return;
          case "a": // jump to start
            setCursor(0);
            return;
          case "e": // jump to end
            setCursor(value.length);
            return;
          default:
            return; // swallow other Ctrl combos (never insert the letter)
        }
      }

      if (key.meta) {
        if (input === "d") {
          apply(deleteWordAfter(value, cursor));
        }
        return;
      }
      // The app turns on mouse tracking (for wheel scroll), so the terminal
      // emits SGR sequences like "[<0;62;7M" on every click. Ink hands those
      // to us as input. Retain the fallback cleanup for terminals without
      // bracketed-paste support; anything left is real typing.
      const text = input
        .replace(/\x1b?\[<\d+;\d+;\d+[Mm]/g, "") // SGR mouse
        .replace(/\x1b\[20[01]~/g, "") // bracketed-paste markers
        .replace(/[\r\n]+/g, ""); // newlines: always single-line
      if (!text) return;
      apply(insertAt(value, cursor, text));
    },
    { isActive: !isDisabled },
  );

  const source = value || placeholder;
  const glyphs = graphemes.segment(source);
  const display = (text: string) => mask && value ? "•" : text;
  const viewWidth = width && width > 0 ? width : Infinity;
  const at = isDisabled ? 0 : cursor;
  const current = glyphs.containing(at)?.segment;
  let highlighted = current ? display(current) : CURSOR;
  if (stringWidth(highlighted) > viewWidth) highlighted = CURSOR;
  let remaining = viewWidth - (isDisabled ? 0 : stringWidth(highlighted));
  let before = "", after = "";
  for (let i = at; i > 0;) {
    const glyph = glyphs.containing(i - 1)!;
    const shown = display(glyph.segment);
    const size = stringWidth(shown);
    if (size > remaining) break;
    remaining -= size;
    before = shown + before;
    i = glyph.index;
  }
  for (let i = isDisabled ? 0 : at + (current?.length ?? 0); i < source.length;) {
    const glyph = glyphs.containing(i)!;
    const shown = display(glyph.segment);
    remaining -= stringWidth(shown);
    if (remaining < 0) break;
    after += shown;
    i += glyph.segment.length;
  }
  if (isDisabled) return <Text dimColor={!value}>{after}</Text>;
  return (
    <Text>
      {before}
      <Text inverse>{highlighted}</Text>
      <Text dimColor={!value}>{after}</Text>
    </Text>
  );
}
