import { Box, Text } from "ink";
import { useActionInput as useInput } from "../hooks/useActionInput";
import { Select } from "./Select";
import { ICON } from "../theme";
import { usePalette } from "../palette";
import { TextField } from "./TextField";

// The field handles navigation and input. Only the focused page owns Escape.
function useFieldCancel(focused: boolean, onCancel: () => void) {
  useInput((_input, key) => {
    if (key.escape) onCancel();
  }, { isActive: focused });
}

export interface SelectFieldProps {
  /** Pass an empty title when the outer frame already provides one. */
  title: string;
  options: { label: string; value: string }[];
  onSelect: (value: string) => void;
  onCancel: () => void;
  focused: boolean;
}

export function SelectField({
  title,
  options,
  onSelect,
  onCancel,
  focused,
}: SelectFieldProps) {
  const COLOR = usePalette();
  useFieldCancel(focused, onCancel);
  return (
    <Box flexDirection="column">
      {title ? (
        <Box>
          <Text bold color={COLOR.text}>
            {title}
          </Text>
        </Box>
      ) : null}
      <Select
        isDisabled={!focused}
        options={options}
        onChange={onSelect}
      />
    </Box>
  );
}

export interface TextInputFieldProps {
  title: string;
  hint?: string;
  placeholder?: string;
  /** Initial value on mount. */
  defaultValue?: string;
  /** Called with the trimmed value when the user presses Enter. */
  onSubmit: (value: string) => void;
  onCancel: () => void;
  focused: boolean;
}

export function TextInputField({
  title,
  hint,
  placeholder,
  defaultValue,
  onSubmit,
  onCancel,
  focused,
}: TextInputFieldProps) {
  const COLOR = usePalette();
  useFieldCancel(focused, onCancel);
  return (
    <Box flexDirection="column">
      <Box>
        <Text bold color={COLOR.text}>
          {title}
        </Text>
      </Box>
      {hint !== undefined ? (
        <Box>
          <Text dimColor>{hint}</Text>
        </Box>
      ) : null}
      <Box marginTop={1}>
        <Text color={COLOR.accent}>{`${ICON.pointer} `}</Text>
        <TextField
          isDisabled={!focused}
          defaultValue={defaultValue ?? ""}
          placeholder={placeholder}
          onSubmit={(v) => onSubmit(v.trim() || "")}
        />
      </Box>
    </Box>
  );
}

/**
 * A boolean on/off toggle driven by arrow keys (up/down or left/right). Like
 * `SettingRow` it renders a label with optional active styling, then shows
 * the current state as "on" / "off" — coloring on with the success/mint tone
 * and off with the dim text — so the toggle reads the same as other set /
 * not-set details across the app.
 *
 * The keys echo ink's up/down for "taller" nav lists and left/right for
 * horizontally-flavored pages, both common TUI conventions. Pressing either
 * direction calls `onToggle`; the parent is responsible for flipping the
 * boolean (controlled pattern — the field never holds state).
 */
export interface ToggleFieldProps {
  /** Label shown for the toggle row. */
  label: string;
  /** Current boolean value (controlled by the parent). */
  value: boolean;
  /** Called when the user presses any of ↑/↓/←/→. The parent should flip its
   *  `value` boolean in response — if you want toggle-cycling only on one
   *  direction, wrap this on the caller side. */
  onToggle: () => void;
  /** Whether the toggle currently owns the keyboard (renders accent pointer
   *  and bold label, same as SettingRow's `active`). */
  active: boolean;
}

export function ToggleField({
  label,
  value,
  onToggle,
  active,
}: ToggleFieldProps) {
  const COLOR = usePalette();
  useInput(
    (_input, key) => {
      if (key.upArrow || key.downArrow || key.leftArrow || key.rightArrow) {
        onToggle();
      }
    },
    { isActive: active },
  );
  return (
    <Box>
      <Text color={COLOR.accent}>{active ? `${ICON.pointer} ` : "  "}</Text>
      <Text
        color={active ? COLOR.accent : undefined}
        bold={active}
        dimColor={!active}
      >
        {label}
      </Text>
      <Text color={value ? COLOR.good : undefined} dimColor={!value}>
        {`   ${value ? "on" : "off"}`}
      </Text>
    </Box>
  );
}
