import { Box, Text } from "ink";
import { LOGO_LINES } from "../logo";
import { ACCENT_RAMP, lerpHex } from "../theme";

/** The block wordmark, shaded with a per-character deep-ember gradient. */
export function Logo() {
  return (
    <Box flexDirection="column">
      {LOGO_LINES.map((line, row) => {
        const [to, from] = ACCENT_RAMP;
        const chars = [...line];
        const last = Math.max(1, chars.length - 1);
        return (
          <Box key={row}>
            {chars.map((ch, i) => (
              <Text key={i} bold color={lerpHex(from, to, i / last)}>
                {ch}
              </Text>
            ))}
          </Box>
        );
      })}
    </Box>
  );
}
