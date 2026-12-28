import { Box, Text } from "ink";
import { useActionInput } from "../hooks/useActionInput";
import { ICON } from "../theme";
import { TextField } from "./TextField";

export function SearchRow({ editing, query, placeholder, hint, onChange, onClose }: {
  editing: boolean;
  query: string;
  placeholder: string;
  hint: string;
  onChange: (query: string) => void;
  onClose: () => void;
}) {
  useActionInput((_, key) => {
    if (key.escape) onClose();
  }, { isActive: editing });

  return (
    <>
      <Text dimColor>{`${ICON.pointer} `}</Text>
      {editing ? (
        <TextField defaultValue={query} placeholder={placeholder}
          onChange={onChange} onSubmit={onClose} />
      ) : (
        <Box flexGrow={1} minWidth={0}>
          <Text dimColor wrap="truncate-end">{query || hint}</Text>
        </Box>
      )}
    </>
  );
}
