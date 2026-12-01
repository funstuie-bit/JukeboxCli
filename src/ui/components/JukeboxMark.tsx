import { Box, Text } from "ink";
import { useEffect, useState } from "react";
import { COLOR, type PlayerPalette } from "../theme";
import { usePalette } from "../palette";

/** Original terminal-native mark: no font, image protocol or startup delay. */
export const JUKEBOX_MARK = [
  "       ╭━━━━━━━━━╮       ",
  "    ╭━━┫ JUKEBOX ┣━━╮    ",
  "   ╭╯ ╭┻━━━━━━━━━┻╮ ╰╮   ",
  "  ╭╯ ╭╯  ♫  ◉  ♬  ╰╮ ╰╮  ",
  "  ┃░ ┃ ═══════════ ┃ ░┃  ",
  "  ┃▒ ╰┳━━━━━━━━━━━┳╯ ▒┃  ",
  "  ┃▓  ┃ [ C L I ] ┃  ▓┃  ",
  "  ┃▒  ┃ ╠═░▒▓▒░═╣ ┃  ▒┃  ",
  "  ┃░  ┃ ░▒▓▓█▓▓▒░ ┃  ░┃  ",
  "  ╰━━━┻━━━━━━━━━━━┻━━━╯  ",
].join("\n");

export const ASCII_JUKEBOX = [
  "       .---------.       ",
  "    .--| JUKEBOX |--.    ",
  "   /  .+---------+\\  \\   ",
  "  /  /   *  o  *   \\  \\  ",
  "  |: | =========== | :|  ",
  "  |: '+-----------+' :|  ",
  "  |#  | [ C L I ] |  #|  ",
  "  |:  | |=::#::=| |  :|  ",
  "  |.  | ::::::::: |  .|  ",
  "  '---+-----------+---'  ",
].join("\n");

export const COMPACT_JUKEBOX = [
  "   ╭━━━━━━━━━╮   ",
  " ╭━┫ JUKEBOX ┣━╮ ",
  "╭╯ ┃ ♫  ◉  ♬ ┃ ╰╮",
  "┃░ ┃ [C·L·I] ┃ ░┃",
  "┃▒ ┃ ▅▇█▆█▅▄ ┃ ▒┃",
  "╰━━┻━━━━━━━━━┻━━╯",
].join("\n");

export const ASCII_COMPACT_JUKEBOX = [
  "   .---------.   ",
  " .-| JUKEBOX |-. ",
  "/  | *  o  * |  \\",
  "|: | [C L I] | :|",
  "|# | :##:##: | #|",
  "'--+---------+--'",
].join("\n");

const DISC_FRAMES = ["◐", "◓", "◑", "◒"] as const;
const TUBE_FRAMES = ["░", "▒", "▓", "▒"] as const;
const FULL_TOP_GRILLE = ["╠═░▒▓▒░═╣", "╠═▒▓█▓▒═╣", "╠═▓███▓═╣", "╠═▒▓█▓▒═╣"] as const;
const FULL_BOT_GRILLE = ["░▒▓▓█▓▓▒░", "▒▓▓███▓▓▒", "▓▓█████▓▓", "▒▓▓███▓▓▒"] as const;
const COMPACT_EQ_FRAMES = [
  [4, 6, 7, 5, 7, 4, 3],
  [5, 4, 6, 7, 5, 6, 4],
  [3, 5, 7, 6, 4, 7, 5],
  [6, 5, 4, 7, 6, 5, 3],
] as const;
const EQ_BARS = ["▁", "▂", "▃", "▄", "▅", "▆", "▇", "█"] as const;

export function JukeboxMark({
  animate = false,
  color,
  compact = false,
  palette,
}: {
  animate?: boolean;
  color?: string;
  compact?: boolean;
  palette?: PlayerPalette;
}) {
  const ctxPalette = usePalette();
  const C = palette ?? ctxPalette ?? COLOR;
  const [phase, setPhase] = useState(0);
  useEffect(() => {
    if (!animate) return;
    const timer = setInterval(() => setPhase(p => (p + 1) % 4), 900);
    return () => clearInterval(timer);
  }, [animate]);

  const ascii = process.env.JUKEBOXCLI_LOGO === "ascii";
  if (ascii) {
    let mark = compact ? ASCII_COMPACT_JUKEBOX : ASCII_JUKEBOX;
    if (animate) {
      if (compact) {
        mark = mark.replace(":##:##:", [":##:##:", "#:#:#:#", "##:#:##", ":#:#:#:"][phase]!);
      } else {
        mark = mark.replace(":::::::::", [":::::::::", "::..:..::", ":..:::..:", "...:::..."][phase]!);
      }
    }
    return <Text color={color ?? C.alt}>{mark}</Text>;
  }

  const neon = animate ? (phase % 2 === 0 ? C.accent : C.amber) : C.accent;
  const neonAlt = animate ? (phase % 2 === 0 ? C.amber : C.accent) : C.alt;
  const trim = C.text;
  const dome = color ?? C.alt;
  const disc = animate ? DISC_FRAMES[phase]! : "◉";
  const noteLColor = animate && phase % 2 === 1 ? C.alt : C.amber;
  const noteRColor = animate && phase % 2 === 1 ? C.amber : C.alt;
  const tube = (offset: number) => {
    const ch = animate ? TUBE_FRAMES[(phase + offset) % 4]! : TUBE_FRAMES[offset % 4]!;
    const col = ((animate ? phase : 0) + offset) % 2 === 0 ? C.amber : C.accent;
    return <Text color={col}>{ch}</Text>;
  };

  if (compact) {
    const levels = animate ? COMPACT_EQ_FRAMES[phase]! : COMPACT_EQ_FRAMES[0];
    return (
      <Box flexDirection="column">
        <Text>{"   "}<Text color={neon}>╭━━━━━━━━━╮</Text>{"   "}</Text>
        <Text>{" "}<Text color={neon}>╭━┫</Text><Text bold color={C.amber}>{" JUKEBOX "}</Text><Text color={neon}>┣━╮</Text>{" "}</Text>
        <Text><Text color={neonAlt}>╭╯</Text>{" "}<Text color={trim}>┃</Text>{" "}<Text color={noteLColor}>♫</Text>{"  "}<Text bold={animate} color={C.good}>{disc}</Text>{"  "}<Text color={noteRColor}>♬</Text>{" "}<Text color={trim}>┃</Text>{" "}<Text color={neonAlt}>╰╮</Text></Text>
        <Text><Text color={neon}>┃</Text>{tube(0)}{" "}<Text color={trim}>┃</Text>{" "}<Text color={C.amber}>[</Text><Text bold color={C.text}>C·L·I</Text><Text color={C.amber}>]</Text>{" "}<Text color={trim}>┃</Text>{" "}{tube(0)}<Text color={neon}>┃</Text></Text>
        <Text><Text color={neonAlt}>┃</Text>{tube(1)}{" "}<Text color={trim}>┃</Text>{" "}{levels.map((v, i) => <Text key={i} color={v >= 6 ? C.amber : i % 2 ? C.accent : C.alt}>{EQ_BARS[v]}</Text>)}{" "}<Text color={trim}>┃</Text>{" "}{tube(1)}<Text color={neonAlt}>┃</Text></Text>
        <Text color={trim}>╰━━┻━━━━━━━━━┻━━╯</Text>
      </Box>
    );
  }

  const topGrille = animate ? FULL_TOP_GRILLE[phase]! : FULL_TOP_GRILLE[0];
  const botGrille = animate ? FULL_BOT_GRILLE[phase]! : FULL_BOT_GRILLE[0];

  return (
    <Box flexDirection="column">
      <Text>{"       "}<Text color={neon}>╭━━━━━━━━━╮</Text>{"       "}</Text>
      <Text>{"    "}<Text color={neon}>╭━━┫</Text><Text bold color={C.amber}>{" JUKEBOX "}</Text><Text color={neon}>┣━━╮</Text>{"    "}</Text>
      <Text>{"   "}<Text color={neonAlt}>╭╯</Text>{" "}<Text color={trim}>╭┻━━━━━━━━━┻╮</Text>{" "}<Text color={neonAlt}>╰╮</Text>{"   "}</Text>
      <Text>{"  "}<Text color={neon}>╭╯</Text>{" "}<Text color={dome}>╭╯</Text>{"  "}<Text color={noteLColor}>♫</Text>{"  "}<Text bold={animate} color={C.good}>{disc}</Text>{"  "}<Text color={noteRColor}>♬</Text>{"  "}<Text color={dome}>╰╮</Text>{" "}<Text color={neon}>╰╮</Text>{"  "}</Text>
      <Text>{"  "}<Text color={neonAlt}>┃</Text>{tube(0)}{" "}<Text color={dome}>┃</Text>{" "}<Text color={trim}>═══════════</Text>{" "}<Text color={dome}>┃</Text>{" "}{tube(0)}<Text color={neonAlt}>┃</Text>{"  "}</Text>
      <Text>{"  "}<Text color={neon}>┃</Text>{tube(1)}{" "}<Text color={trim}>╰┳━━━━━━━━━━━┳╯</Text>{" "}{tube(1)}<Text color={neon}>┃</Text>{"  "}</Text>
      <Text>{"  "}<Text color={neonAlt}>┃</Text>{tube(2)}{"  "}<Text color={trim}>┃</Text>{" "}<Text color={C.amber}>[</Text><Text bold color={C.text}>{" C L I "}</Text><Text color={C.amber}>]</Text>{" "}<Text color={trim}>┃</Text>{"  "}{tube(2)}<Text color={neonAlt}>┃</Text>{"  "}</Text>
      <Text>{"  "}<Text color={neon}>┃</Text>{tube(1)}{"  "}<Text color={trim}>┃</Text>{" "}<Text color={C.amber}>{topGrille}</Text>{" "}<Text color={trim}>┃</Text>{"  "}{tube(1)}<Text color={neon}>┃</Text>{"  "}</Text>
      <Text>{"  "}<Text color={neonAlt}>┃</Text>{tube(0)}{"  "}<Text color={trim}>┃</Text>{" "}<Text color={C.warn}>{botGrille}</Text>{" "}<Text color={trim}>┃</Text>{"  "}{tube(0)}<Text color={neonAlt}>┃</Text>{"  "}</Text>
      <Text>{"  "}<Text color={trim}>╰━━━┻━━━━━━━━━━━┻━━━╯</Text>{"  "}</Text>
    </Box>
  );
}
