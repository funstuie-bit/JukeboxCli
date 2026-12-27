import { execa } from "execa";

export async function cpu(pid: number): Promise<number> {
  const { stdout } = await execa("ps", ["-p", String(pid), "-o", "time="]);
  const parts = stdout.trim().split(":").map(Number);
  return parts.reduce((total, n) => total * 60 + n, 0);
}
